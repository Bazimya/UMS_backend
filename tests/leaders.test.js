'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let env; let srv; let w;
before(async () => { env = await h.setupDb(); srv = await h.startServer(); w = await h.buildWorld(env, srv); });
after(async () => { await srv.close(); await env.teardown(); });

const auditCount = async (action, entityId) => (await env.db.pool.query(
  `SELECT count(*)::int AS n FROM ums_audit_logs WHERE audit_action = $1 ${entityId ? 'AND audit_entity_id = $2' : ''}`, entityId ? [action, String(entityId)] : [action])).rows[0].n;

test('create Isibo Leader and Akagali Leader accounts: jurisdiction is set server side, secrets never returned, creation audited', async () => {
  const u = h.person({ role: 'ISIBO_LEADER', isibo_code: w.geo.isiboA2, national_id: '1199880012345678', email: 'leader@example.com' });
  const r = await w.admin.client.post('/api/admin/leaders', { ...u, reason: 'Elected at the Isibo meeting' });
  assert.equal(r.status, 201, r.text);
  const d = r.body.data;
  assert.equal(d.role, 'ISIBO_LEADER');
  assert.equal(d.jurisdiction.isibo.code, w.geo.isiboA2);
  assert.equal(d.jurisdiction.akagali.code, w.geo.cellA, 'the Akagali is derived from the Isibo, not supplied by the client');
  assert.equal(d.status, 'ACTIVE');
  assert.equal(d.national_id, '************5678', 'national ID is masked');
  assert.doesNotMatch(r.text, /"password"|\$2[aby]\$|usr_password/);
  assert.equal(await auditCount('LEADER_CREATED', d.user_id), 1);
  const log = (await env.db.pool.query(`SELECT * FROM ums_audit_logs WHERE audit_action = 'LEADER_CREATED' AND audit_entity_id = $1`, [String(d.user_id)])).rows[0];
  assert.equal(log.audit_reason, 'Elected at the Isibo meeting');
  assert.equal(log.audit_actor_name, w.admin.username);
  assert.doesNotMatch(JSON.stringify(log), /Test-passw0rd|\$2[aby]\$/);

  const a = await w.admin.client.post('/api/admin/leaders', { ...h.person({ role: 'AKAGALI_LEADER', akagali_code: w.geo.cellB }), reason: 'Appointed by the sector' });
  assert.equal(a.status, 201);
  assert.equal(a.body.data.jurisdiction.akagali.code, w.geo.cellB);
  assert.equal(a.body.data.jurisdiction.isibo, undefined);
  // the new account can sign in and has the leader's (small) permission set
  const c = srv.newClient();
  const me = await c.login(u.username);
  assert.equal(me.status, 200);
  for (const p of ['household.read', 'isibo.read', 'resident.register', 'resident.read']) assert.ok(me.body.data.permissions.includes(p), p);
  for (const p of ['leader.create', 'election.create', 'audit.read', 'staff.manage', 'admin.account.manage', 'leader.suspension.request']) assert.ok(!me.body.data.permissions.includes(p), `must not hold ${p}`);
  assert.equal(me.body.data.roles[0].scope_id, w.geo.isiboA2);
});

test('leader creation validates everything on the server', async () => {
  const base = { ...h.person({ role: 'ISIBO_LEADER', isibo_code: w.geo.isiboA1 }), reason: 'valid reason' };
  const bad = async (patch, field) => {
    const r = await w.admin.client.post('/api/admin/leaders', { ...base, username: h.uniq('v'), ...patch });
    assert.equal(r.status, 422, `${field}: ${r.text}`);
    assert.ok(r.body.error.details[field], `${field} should be reported`);
  };
  await bad({ role: 'SENIOR_ADMIN' }, 'role');
  await bad({ password: 'short' }, 'password');
  await bad({ password: 'nodigitshere!!' }, 'password');
  await bad({ phone: '12' }, 'phone');
  await bad({ email: 'nope' }, 'email');
  await bad({ national_id: '123' }, 'national_id');
  await bad({ username: 'a b' }, 'username');
  await bad({ reason: 'no' }, 'reason');
  await bad({ first_name: '' }, 'first_name');
  await bad({ isibo_code: undefined }, 'isibo_code');
  await bad({ isibo_code: 'abc' }, 'isibo_code');
  await bad({ role: 'AKAGALI_LEADER', isibo_code: undefined, akagali_code: undefined }, 'akagali_code');
  assert.equal((await w.admin.client.post('/api/admin/leaders', { ...base, username: h.uniq('v'), isibo_code: 999999 })).status, 404, 'unknown Isibo');
  assert.equal((await w.admin.client.post('/api/admin/leaders', { ...base, username: w.akagaliA.username })).status, 409, 'duplicate username');
  assert.equal((await w.admin.client.post('/api/admin/leaders', { ...base, username: w.akagaliA.username.toUpperCase() })).status, 409, 'usernames are case-insensitive');
  const nid = { ...base, national_id: '1199880099999999' };
  assert.equal((await w.admin.client.post('/api/admin/leaders', { ...nid, username: h.uniq('n') })).status, 201);
  assert.equal((await w.admin.client.post('/api/admin/leaders', { ...nid, username: h.uniq('n') })).status, 409, 'duplicate national ID');
  assert.equal((await w.admin.client.call('POST', '/api/admin/leaders', 'not json')).status, 400);
});

test('list: pagination, filters and search; get; unknown ids', async () => {
  const all = await w.admin.client.get('/api/admin/leaders?limit=2&page=1');
  assert.equal(all.status, 200);
  assert.equal(all.body.data.length, 2);
  assert.ok(all.body.pagination.total >= 5);
  assert.equal(all.body.pagination.limit, 2);
  const p2 = await w.admin.client.get('/api/admin/leaders?limit=2&page=2');
  assert.notEqual(p2.body.data[0].user_id, all.body.data[0].user_id);
  assert.equal((await w.admin.client.get('/api/admin/leaders?limit=1000')).status, 422, 'page size is capped');
  const onlyAk = await w.admin.client.get('/api/admin/leaders?role=AKAGALI_LEADER');
  assert.ok(onlyAk.body.data.length >= 2 && onlyAk.body.data.every((x) => x.role === 'AKAGALI_LEADER'));
  const cellA = await w.admin.client.get(`/api/admin/leaders?akagali_code=${w.geo.cellA}`);
  assert.ok(cellA.body.data.length >= 3);
  assert.ok(cellA.body.data.every((x) => x.jurisdiction.akagali.code === w.geo.cellA), 'Isibo Leaders are filtered through their Akagali');
  const one = await w.admin.client.get(`/api/admin/leaders?isibo_code=${w.geo.isiboB1}`);
  assert.deepEqual(one.body.data.map((x) => x.user_id), [w.isiboB1.id]);
  assert.equal((await w.admin.client.get(`/api/admin/leaders?q=${w.isiboB1.username}`)).body.data.length, 1);
  assert.equal((await w.admin.client.get('/api/admin/leaders?status=SUSPENDED')).body.pagination.total, 0);
  assert.equal((await w.admin.client.get('/api/admin/leaders?status=WRONG')).status, 422);
  assert.equal((await w.admin.client.get(`/api/admin/leaders/${w.isiboB1.id}`)).body.data.username, w.isiboB1.username);
  assert.equal((await w.admin.client.get('/api/admin/leaders/99999')).status, 404);
  assert.equal((await w.admin.client.get('/api/admin/leaders/abc')).status, 400);
  assert.equal((await w.admin.client.get('/api/admin/leaders/1;DROP')).status, 400);
});

test('update: only permitted fields, reason required, previous and new values audited; cannot be used to change jurisdiction or status', async () => {
  const id = w.isiboA2.id;
  assert.equal((await w.admin.client.patch(`/api/admin/leaders/${id}`, { first_name: 'X' })).status, 422, 'reason is mandatory');
  const r = await w.admin.client.patch(`/api/admin/leaders/${id}`, { first_name: 'Updated', phone: '0788999888', reason: 'Phone changed', status: 'SUSPENDED', isibo_code: w.geo.isiboB1, role: 'AKAGALI_LEADER' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.data.first_name, 'Updated');
  assert.equal(r.body.data.status, 'ACTIVE');
  assert.equal(r.body.data.role, 'ISIBO_LEADER');
  assert.equal(r.body.data.jurisdiction.isibo.code, w.geo.isiboA2);
  const log = (await env.db.pool.query(`SELECT * FROM ums_audit_logs WHERE audit_action = 'LEADER_UPDATED' AND audit_entity_id = $1`, [String(id)])).rows[0];
  assert.equal(log.audit_old.first_name, 'Test');
  assert.equal(log.audit_new.first_name, 'Updated');
  assert.equal(log.audit_reason, 'Phone changed');
});

test('activate / deactivate need a reason, are audited, and block login while inactive', async () => {
  const u = await w.mkLeader('ISIBO_LEADER', { isibo_code: w.geo.isiboA1 });
  assert.equal((await w.admin.client.post(`/api/admin/leaders/${u.id}/deactivate`, {})).status, 422);
  const d = await w.admin.client.post(`/api/admin/leaders/${u.id}/deactivate`, { reason: 'Moved out of the Isibo' });
  assert.equal(d.status, 200);
  assert.equal(d.body.data.status, 'INACTIVE');
  assert.equal((await w.admin.client.post(`/api/admin/leaders/${u.id}/deactivate`, { reason: 'again please' })).status, 409);
  assert.equal((await srv.newClient().login(u.username)).status, 401);
  assert.equal((await u.client.get('/api/auth/me')).status, 401);
  assert.equal((await w.admin.client.post(`/api/admin/leaders/${u.id}/activate`, { reason: 'Returned to the Isibo' })).status, 200);
  assert.equal((await srv.newClient().login(u.username)).status, 200);
  assert.equal(await auditCount('ACCOUNT_DEACTIVATED', u.id), 1);
  assert.equal(await auditCount('ACCOUNT_ACTIVATED', u.id), 1);
});

test('history shows status, audit trail and approvals; records cannot be deleted through the API', async () => {
  const hist = await w.admin.client.get(`/api/admin/leaders/${w.isiboA2.id}/history`);
  assert.equal(hist.status, 200);
  assert.equal(hist.body.data.status, 'ACTIVE');
  assert.deepEqual(hist.body.data.history.data.map((x) => x.action).sort(), ['LEADER_CREATED', 'LEADER_UPDATED', 'LOGIN_SUCCEEDED']);
  for (const m of ['DELETE', 'PUT']) assert.equal((await w.admin.client.call(m, `/api/admin/leaders/${w.isiboA2.id}`, {})).status, 404, `${m} is not offered`);
  await assert.rejects(env.db.pool.query('DELETE FROM ums_users WHERE usr_id = $1', [w.isiboA2.id]), /foreign key|violates/i, 'account rows cannot be removed while history references them');
});

test('Admin can read but cannot touch approval decisions; leaders have no admin write access', async () => {
  for (const [method, path] of [['POST', '/api/admin/leaders'], ['PATCH', `/api/admin/leaders/${w.isiboB1.id}`], ['POST', `/api/admin/leaders/${w.isiboB1.id}/deactivate`],
    ['POST', `/api/admin/leaders/${w.isiboB1.id}/suspension-requests`]]) {
    assert.equal((await w.isiboA1.client.call(method, path, { reason: 'because I can' })).status, 403, `${method} ${path}`);
    assert.equal((await w.akagaliA.client.call(method, path, { reason: 'because I can' })).status, 403, `${method} ${path} (Akagali Leader)`);
  }
});
