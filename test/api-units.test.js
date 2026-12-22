'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { resetDb, startApp, query } = require('./helpers');

let app;
before(async () => { await resetDb(); app = await startApp(); });
after(async () => { await app.close(); });
const H = { 'X-UMS-Client': '1' };
const as = async (u) => { const a = app.agent(); await a.login(u); return a; };
const unit = async (level, code) => (await query('SELECT unit_id FROM ums_admin_units WHERE level = $1 AND code = $2', [level, code]))[0].unit_id;

test('api requires login and the client header on writes', async () => {
  const anon = app.agent();
  assert.equal((await anon.get('/api/v1/me')).status, 401);
  const a = await as('admin');
  assert.equal((await a.post('/api/v1/units', { parent_id: 1 })).status, 403);   // no X-UMS-Client header
  assert.equal((await a.get('/api/v1/nope')).status, 404);
});

test('/me returns role and jurisdiction path', async () => {
  const me = (await (await as('admin')).get('/api/v1/me')).json.data;
  assert.equal(me.role, 'Admin');
  assert.deepEqual(me.unit.map((u) => u.level), ['country', 'province', 'district', 'sector', 'cell', 'village']);
  const fam = (await (await as('family')).get('/api/v1/me')).json.data;
  assert.equal(fam.unit.at(-1).level, 'isibo');
});

test('children are visible only inside the jurisdiction', async () => {
  const a = await as('admin');
  const kids = (await a.get(`/api/v1/units/${await unit('village', 1)}/children`)).json.data;
  assert.deepEqual(kids.map((k) => Number(k.code)).sort(), [1, 2]);
  assert.equal((await a.get(`/api/v1/units/${await unit('village', 2)}/children`)).status, 403);
  assert.equal((await a.get(`/api/v1/units/${await unit('cell', 1010101)}`)).status, 200);    // own ancestor: readable
  const cell = await as('akagari');
  assert.equal((await cell.get(`/api/v1/units/${await unit('village', 2)}/children`)).status, 200);
});

test('units are created inside the jurisdiction, legacy levels reach the legacy tables', async () => {
  const a = await as('admin');
  const v1 = await unit('village', 1);
  const r = await a.post('/api/v1/units', { parent_id: v1, level: 'isibo', code: 501, name: 'Isibo nshya' }, H);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal((await query('SELECT isibo_village_code FROM ums_isibo WHERE isibo_code = 501'))[0].isibo_village_code, 1);
  assert.equal((await a.post('/api/v1/units', { parent_id: await unit('village', 2), level: 'isibo', code: 502, name: 'x' }, H)).status, 403);
  assert.equal((await a.post('/api/v1/units', { parent_id: v1, level: 'isibo', code: 501, name: 'dup' }, H)).status, 409);
  assert.equal((await a.post('/api/v1/units', { parent_id: v1, level: 'cell', code: 9, name: 'up' }, H)).status, 400);
  const bad = await a.post('/api/v1/units', { parent_id: v1, level: 'isibo' }, H);
  assert.equal(bad.status, 400); assert.equal(bad.json.error.details.code, 'required');
  assert.equal((await (await as('isibo')).post('/api/v1/units', { parent_id: v1, level: 'isibo', code: 503, name: 'n' }, H)).status, 403);
});

test('the hierarchy is expandable with new levels (system admin only)', async () => {
  const a = await as('admin');
  assert.equal((await a.post('/api/v1/unit-levels', { level: 'zone', rank: 55, name_rw: 'Zone', name_en: 'Zone' }, H)).status, 403);
  await query(`INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo)
    SELECT 'root', usr_password, (SELECT roles_id FROM ums_roles WHERE roles_name = 'SystemAdmin'), 1 FROM ums_users WHERE usr_username = 'admin'`);
  const root = app.agent();
  await root.form('/api/page/Login', { username: 'root', password: 'admin-pw' });
  assert.equal((await root.post('/api/v1/unit-levels', { level: 'zone', rank: 55, name_rw: 'Zone', name_en: 'Zone' }, H)).status, 201);
  const z = await root.post('/api/v1/units', { parent_id: await unit('village', 1), level: 'zone', code: 1, name: 'Zone A' }, H);
  assert.equal(z.status, 201, JSON.stringify(z.json));
  const levels = (await root.get('/api/v1/unit-levels')).json.data.map((l) => l.level);
  assert.deepEqual(levels, ['country', 'province', 'district', 'sector', 'cell', 'village', 'zone', 'isibo']);
});
