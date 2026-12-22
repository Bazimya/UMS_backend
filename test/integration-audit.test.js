'use strict';
// Regression tests for the problems found by the frontend/backend integration audit (Isibo and Family modules, sessions).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { resetDb, startApp, query } = require('./helpers');

let app; let fx;
before(async () => { fx = await resetDb(); app = await startApp(); });
after(async () => { await app.close(); });

const login = async (u) => { const a = app.agent(); await a.login(u); return a; };
const page = (a, p) => a.get('/api/page/' + p);

/* ------------------------------------------------------------ Isibo: register a household (legacy form) */
const FAMILY_FORM = {
  houseNummber: 'H-27', ubudehe: '2', insurance: '1', fname: 'Claude', lname: 'Newfamily', sex: 'male', birthday: '1988-04-02',
  id: '1198880012345699', tel: '0788000099', email: '', uname: 'newfamily', password: 'new-family-pw', comfirmPassword: 'new-family-pw',
  save: 'OHEREZA' };

test('Isibo legacy form registers a household in the village of its isibo, with its house number', async () => {
  const a = await login('isibo');
  const r = await a.form('/api/page/Isibo/ongeramo_umuryango', FAMILY_FORM);
  assert.match(r.json.alert, /Household registered/);
  const id = Number(r.json.redirect.split('/').pop());
  const [h] = await query(`SELECT ldr_village_code, ldr_house, ldr_category_code, usr_isibo, usr_username FROM ums_leaders
    JOIN ums_users ON usr_id = ldr_used_id WHERE ldr_leader_id = $1`, [id]);
  assert.deepEqual({ ...h, ldr_village_code: Number(h.ldr_village_code) },
    { ldr_village_code: 1, ldr_house: 'H-27', ldr_category_code: 2, usr_isibo: 1, usr_username: 'newfamily' });
  assert.equal((await query(`SELECT count(*)::int n FROM ums_members WHERE mbr_leader_id = $1 AND mbr_relationship = 'head'`, [id]))[0].n, 1);
  // the new household logs in and lands in the family pages
  assert.equal((await app.agent().form('/api/page/Login', { username: 'newfamily', password: 'new-family-pw' })).json.redirect, '/');
  // and it is listed for the isibo leader
  assert.match((await page(a, 'isibo/imiryango')).text, /Newfamily/);
});

test('Isibo legacy form: a duplicate username or NID is refused with a message and leaves no orphan account', async () => {
  const a = await login('isibo');
  const users = (await query('SELECT count(*)::int n FROM ums_users'))[0].n;
  const dupUser = await a.form('/api/page/Isibo/ongeramo_umuryango', { ...FAMILY_FORM, id: '1198880012345698' });
  assert.match(dupUser.json.alert, /username/i);
  assert.equal(dupUser.json.redirect, '/Isibo/ongeramo_umuryango');
  const dupNid = await a.form('/api/page/Isibo/ongeramo_umuryango', { ...FAMILY_FORM, uname: 'other-new', id: '1198580012345601' });
  assert.match(dupNid.json.alert, /Indangamuntu|household/);
  const badPw = await a.form('/api/page/Isibo/ongeramo_umuryango', { ...FAMILY_FORM, uname: 'other-new2', comfirmPassword: 'x' });
  assert.match(badPw.json.alert, /do not match/);
  assert.equal((await query('SELECT count(*)::int n FROM ums_users'))[0].n, users);
});

test('Umudugudu legacy add-family form points to UMS+ and writes nothing', async () => {
  const a = await login('admin');
  const n = (await query('SELECT count(*)::int n FROM ums_leaders'))[0].n;
  const r = await a.form('/api/page/Umudugudu/ongeramo_umuryango', { ...FAMILY_FORM, uname: 'via-village', save: 'save' });
  assert.equal(r.json.redirect, '/app/households/new');
  assert.equal((await query('SELECT count(*)::int n FROM ums_leaders'))[0].n, n);
});

test('Isibo legacy form adds a child without NID, phone or email (stored as no NID)', async () => {
  const a = await login('isibo');
  const r = await a.form(`/api/page/Isibo/kureba_umuryango/${fx.leaderId}`, {
    id: String(fx.leaderId), fname: 'Kevin', lname: 'Head', tel: '', nid: '', email: '', dob: '2019-01-05', isano: 'child',
    sex: 'male', ins: '1', save: 'OHEREZA' });
  assert.ok(!/not allowed/i.test(r.json.alert || ''), r.json.alert);
  const [m] = await query(`SELECT mbr_nid, mbr_phone FROM ums_members WHERE mbr_firstname = 'Kevin' AND mbr_leader_id = $1`, [fx.leaderId]);
  assert.equal(m.mbr_nid, null);
  // another isibo's household is refused
  const other = await a.form(`/api/page/Isibo/kureba_umuryango/${fx.leaderId2}`, {
    id: String(fx.leaderId2), fname: 'X', lname: 'Y', dob: '2019-01-05', isano: 'child', sex: 'male', ins: '1', save: 'OHEREZA' });
  assert.match(other.json.alert, /not allowed/i);
  assert.equal((await query(`SELECT count(*)::int n FROM ums_members WHERE mbr_leader_id = $1`, [fx.leaderId2]))[0].n, 1);
});

/* ------------------------------------------------------------ reports (kuranga) are scoped and carry no personal data */
test('report pages show only the reports of the viewer\'s jurisdiction, without NID, phone or email', async () => {
  await query(`INSERT INTO ums_announcement (ann_leader_id, ann_title, ann_body, ann_pic, ann_created_date) VALUES
    ($1, 'Ikibazo cya Jean', 'a', '', '1700000000'), ($2, 'Ikibazo cya Marie', 'b', '', '1700000001')`, [fx.leaderId, fx.leaderId2]);
  const cases = [['isibo', 'isibo/amatangazo'], ['admin', 'umudugudu/amatangazo'], ['family', 'family/ibyaranzwe']];
  for (const [u, p] of cases) {
    const r = await page(await login(u), p);
    assert.equal(r.status, 200, p);
    assert.match(r.text, /Ikibazo cya Jean/, p);
    assert.doesNotMatch(r.text, /Ikibazo cya Marie/, `${u} ${p} shows another village's report`);
    assert.doesNotMatch(r.text, /1198580012345601|0780000010|j@example\.org/, `${u} ${p} sends personal data`);
  }
  // village 2 sees its own report and not village 1's
  const v2 = await page(await login('admin2'), 'umudugudu/amatangazo');
  assert.match(v2.text, /Ikibazo cya Marie/);
  assert.doesNotMatch(v2.text, /Ikibazo cya Jean/);
  // the cell sees both of its villages, still without personal data
  const cell = await page(await login('akagari'), 'akagari/amatangazo');
  assert.match(cell.text, /Ikibazo cya Jean/);
  assert.match(cell.text, /Ikibazo cya Marie/);
  assert.doesNotMatch(cell.text, /1199070012345620|0780000020/);
});

test('Isibo: a missing government notice gives a message, not a server error', async () => {
  const r = await page(await login('isibo'), 'isibo/read/999999');
  assert.equal(r.status, 200);
  assert.match(r.json.alert, /not found/);
});

/* ------------------------------------------------------------ sessions */
async function rawGet(p, cookie) {
  const res = await fetch(app.url + p, { headers: { cookie }, redirect: 'manual' });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, json, text };
}

test('after logout a copy of the session cookie no longer works', async () => {
  const a = await login('family');
  const copy = a.cookie();
  assert.ok(!(await rawGet('/api/page/family/umuryango', copy)).json.redirect, 'the copy works while logged in');
  await page(a, 'logout');
  assert.equal((await rawGet('/api/page/family/umuryango', copy)).json.redirect, '/Login');
  assert.equal((await rawGet('/api/v1/me', copy)).status, 401);
  assert.equal((await rawGet('/isibo/read/1', copy)).status, 302);
  // logging in again works
  assert.equal((await (await login('family')).get('/api/v1/me')).status, 200);
});

test('a password change ends the other sessions of that account and keeps the current one', async () => {
  const phone = (await login('admin')).cookie();
  const laptop = await login('admin');
  const r = await laptop.post('/api/v1/me/password',
    { current_password: 'admin-pw', new_password: 'admin-pw-2', confirm_password: 'admin-pw-2' }, { 'X-UMS-Client': '1' });
  assert.equal(r.status, 201);
  assert.equal((await laptop.get('/api/v1/me')).status, 200);
  assert.equal((await rawGet('/api/v1/me', phone)).status, 401);

  // the legacy password page (Umudugudu/guhindura_umwirondoro) does the same
  const signIn = async () => { const a = app.agent(); await a.form('/api/page/Login', { username: 'admin', password: 'admin-pw-2' }); return a; };
  const current = await signIn();
  const other = (await signIn()).cookie();
  const legacy = await current.form('/api/page/Umudugudu/guhindura_umwirondoro', { newpassword: 'admin-pw-3', password: 'admin-pw-3', submit: 'HINDURA' });
  assert.match(legacy.json.alert, /Password changed/);
  assert.equal((await current.get('/api/v1/me')).status, 200);
  assert.equal((await rawGet('/api/v1/me', other)).status, 401);
});

test('session rules: idle for over 2 hours, or issued before the last password change, is refused', async () => {
  const { sessionUsable } = require('../src/lib/auth');
  const now = Date.now();
  assert.equal(await sessionUsable({ t: now - 60 * 1000, iat: now }), true);
  assert.equal(await sessionUsable({ t: now - 7201 * 1000, iat: now }), false);
  assert.equal(await sessionUsable({ iat: now }), false);
  assert.equal(await sessionUsable({ t: now, iat: now - 1000 }, new Date(now)), false);
  assert.equal(await sessionUsable({ t: now, iat: now }, new Date(now)), true);
});

test('the session identity and timestamps are not sent to the page', async () => {
  const r = await page(await login('isibo'), 'isibo/index');
  assert.equal(r.json.session.userid !== undefined, true);
  for (const k of ['sid', 'iat', 't']) assert.equal(k in r.json.session, false, k);
});

test('household pages show the recorded insurance and imihigo, not made-up values', async () => {
  // the password test above changed the admin's password
  await query('UPDATE ums_users SET usr_password = $1 WHERE usr_username = $2', [require('bcryptjs').hashSync('admin-pw', 4), 'admin']);
  await query(`INSERT INTO ums_imihigo (imihigo_leader_id, imihigo, imihigo_start_date, imihigo_end_date, status)
    VALUES ($1, 'Kubaka ubwiherero', '2026-01-01', '2026-12-31', 'ongoing')`, [fx.leaderId]);
  for (const [u, p] of [['isibo', 'isibo'], ['admin', 'umudugudu'], ['akagari', 'akagari']]) {
    const r = await page(await login(u), `${p}/kureba_umuryango/${fx.leaderId}`);
    assert.equal(r.json.data.profile.insurance, 'Mutuelle', p);
    assert.deepEqual(r.json.data.profile.imihigo.map((m) => m.imihigo), ['Kubaka ubwiherero'], p);
  }
  // another household's imihigo are not mixed in
  const other = await page(await login('admin2'), `umudugudu/kureba_umuryango/${fx.leaderId2}`);
  assert.deepEqual(other.json.data.profile.imihigo, []);
});
