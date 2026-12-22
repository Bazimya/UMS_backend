'use strict';
// Phase 2: role gating, jurisdiction, ownership, lockout, suspended accounts, secret scrubbing, hierarchy mirror, audit.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { resetDb, startApp, query } = require('./helpers');

let app; let fx;
before(async () => { fx = await resetDb(); app = await startApp(); });
after(async () => { await app.close(); });
const as = async (u) => { const a = app.agent(); const r = await a.login(u); assert.ok(r.json.session.userid, 'login ' + u); return a; };

test('sections are limited to their roles', async () => {
  const fam = await as('family');
  for (const p of ['/api/page/Akagari', '/api/page/Umudugudu/imiryango', '/api/page/Isibo/imiryango', '/api/page/Imibereho']) {
    const r = await fam.get(p);
    assert.equal(r.status, 403, p); assert.equal(r.json.redirect, '/'); assert.match(r.json.alert, /not allowed/);
  }
  const isibo = await as('isibo');
  assert.equal((await isibo.get('/api/page/Umudugudu')).status, 403);
  assert.equal((await isibo.get('/api/page/Isibo/imiryango')).status, 200);
});

test('committee sections need a login and the matching committee role', async () => {
  assert.equal((await app.agent().get('/api/page/Imibereho')).json.redirect, '/Login');
  assert.equal((await app.agent().get('/api/page/Umutekano/index')).json.redirect, '/Login');
  const imi = await as('imibereho');
  assert.equal((await imi.get('/api/page/Imibereho')).status, 200);
  assert.equal((await imi.get('/api/page/Umutekano')).status, 403);
  const admin = await as('admin');                       // the village leader oversees every committee
  assert.equal((await admin.get('/api/page/Iterambere')).status, 200);
});

test('village leader sees only households of their own village', async () => {
  const admin = await as('admin');
  const list = (await admin.get('/api/page/Umudugudu/imiryango')).json.data.data;
  assert.deepEqual(list.map((l) => l.ldr_leader_id), [fx.leaderId]);
  const other = await admin.get('/api/page/Umudugudu/kureba_umuryango/' + fx.leaderId2);
  assert.match(other.json.alert, /not allowed/); assert.equal(other.json.data, undefined);
  const admin2 = await as('admin2');
  assert.deepEqual((await admin2.get('/api/page/Umudugudu/imiryango')).json.data.data.map((l) => l.ldr_leader_id), [fx.leaderId2]);
  // abaturage used to be always empty (undefined village); now lists the village's households
  assert.equal((await admin.get('/api/page/Umudugudu/abaturage')).json.data.data.length, 1);
});

test('isibo leader sees and edits only households of their isibo', async () => {
  const isibo = await as('isibo');
  assert.deepEqual((await isibo.get('/api/page/Isibo/imiryango')).json.data.data.map((l) => l.ldr_leader_id), [fx.leaderId]);
  const guests = (await isibo.get('/api/page/Isibo/abashyitsi')).json.data.data;
  assert.ok(!guests || guests.every((g) => g.gue_ldr_id === fx.leaderId));
  const before = (await query('SELECT count(*)::int n FROM ums_members'))[0].n;
  const r = await isibo.form('/api/page/Isibo/kureba_umuryango/' + fx.leaderId, {
    save: '1', id: fx.leaderId2, fname: 'X', lname: 'Y', tel: '1', nid: '1', email: 'x', dob: '2000-01-01', isano: 'c', sex: 'male', ins: 1 });
  assert.match(r.json.alert, /not allowed/);
  assert.equal((await query('SELECT count(*)::int n FROM ums_members'))[0].n, before);
});

test('family cannot act on another household', async () => {
  const fam = await as('family');
  const r = await fam.get('/api/page/Family/dismiss/' + fx.guestId2);
  assert.match(r.json.alert, /not allowed/);
  assert.equal((await query('SELECT gue_status FROM ums_guests WHERE gue_id = $1', [fx.guestId2]))[0].gue_status, 'Active');
});

test('password hashes are never sent to the browser', async () => {
  const admin = await as('admin');
  const r = await admin.get('/api/page/Umudugudu/abagize_komite');
  assert.ok(r.json.data.admin.length >= 1);
  assert.ok(!r.text.includes('"usr_password"') && !r.text.includes('$2b$'));
});

test('suspended accounts cannot log in, and an open session stops working', async () => {
  const r = await app.agent().login('suspended');
  assert.match(r.json.alert, /not active/); assert.deepEqual(r.json.session, {});
  const a = await as('admin2');
  await query(`UPDATE ums_users SET usr_status = 'suspended' WHERE usr_username = 'admin2'`);
  assert.equal((await a.get('/api/page/Umudugudu')).json.redirect, '/Login');
  await query(`UPDATE ums_users SET usr_status = 'active' WHERE usr_username = 'admin2'`);
});

test('five wrong passwords lock the account for 15 minutes', async () => {
  for (let i = 0; i < 5; i++) await app.agent().form('/api/page/Login', { username: 'isibo', password: 'wrong' });
  const r = await app.agent().login('isibo');              // correct password, but locked
  assert.match(r.json.alert, /locked/);
  await query(`UPDATE ums_users SET usr_locked_until = NULL, usr_failed_logins = 0 WHERE usr_username = 'isibo'`);
  assert.equal((await app.agent().login('isibo')).json.redirect, '/Isibo');
});

test('hierarchy mirrors legacy location tables, including isibo added from the legacy page', async () => {
  const tree = await query(`SELECT c.level, c.code, p.level AS plevel, p.code AS pcode FROM ums_admin_units c
    LEFT JOIN ums_admin_units p ON p.unit_id = c.parent_id ORDER BY c.unit_id`);
  const find = (lvl, code) => tree.find((t) => t.level === lvl && Number(t.code) === code);
  assert.equal(find('province', 1).plevel, 'country');
  assert.equal(find('village', 2).plevel, 'cell');
  assert.equal(Number(find('isibo', 3).pcode), 2);
  const admin2 = await as('admin2');
  await admin2.form('/api/page/Umudugudu/kongeramo_isibo', { send: '1', isibo_name: 'New isibo', isibo_code: '77' });
  const created = await query(`SELECT i.isibo_village_code, p.code FROM ums_isibo i
     JOIN ums_admin_units u ON u.level = 'isibo' AND u.code = 77 JOIN ums_admin_units p ON p.unit_id = u.parent_id WHERE i.isibo_code = 77`);
  assert.equal(created[0].isibo_village_code, 2);         // was hard-coded to village 1
  assert.equal(Number(created[0].code), 2);
  await query('UPDATE ums_isibo SET isibo_name = $1 WHERE isibo_code = 77', ['Renamed']);
  assert.equal((await query(`SELECT name FROM ums_admin_units WHERE level = 'isibo' AND code = 77`))[0].name, 'Renamed');
  await query('DELETE FROM ums_isibo WHERE isibo_code = 77');
  assert.equal((await query(`SELECT count(*)::int n FROM ums_admin_units WHERE level = 'isibo' AND code = 77`))[0].n, 0);
});

test('security-relevant actions are audited', async () => {
  const rows = await query('SELECT action FROM ums_audit_log');
  const actions = new Set(rows.map((r) => r.action));
  for (const a of ['login.success', 'login.failed', 'login.locked', 'login.inactive', 'isibo.create']) assert.ok(actions.has(a), a);
});

test('malformed ids are rejected cleanly across the API (never a server error)', async () => {
  const a = app.agent(); await a.login('admin');
  for (const p of ['/households/abc', '/households/1.5', '/households/99999999999', '/units/abc', '/units/1.5/children', '/leadership/abc',
    '/handovers/abc', '/villages/abc', '/villages/1.5/statistics']) {
    const r = await a.get('/api/v1' + p);
    assert.ok([400, 403, 404].includes(r.status), p + ' -> ' + r.status);
  }
});
