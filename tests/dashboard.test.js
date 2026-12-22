'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let env; let srv; let w;
before(async () => { env = await h.setupDb(); srv = await h.startServer(); w = await h.buildWorld(env, srv); });
after(async () => { await srv.close(); await env.teardown(); });

test('dashboard reports real counts only (empty areas are 0, nothing is invented)', async () => {
  const d = (await w.admin.client.get('/api/admin/dashboard')).body.data;
  assert.deepEqual(d.leaders.isibo_leaders, { total: 3, active: 3, inactive: 0, suspended: 0 });
  assert.deepEqual(d.leaders.akagali_leaders, { total: 2, active: 2, inactive: 0, suspended: 0 });
  assert.deepEqual(d.checking_team, { total: 0, active: 0, inactive: 0 });
  assert.equal(d.pending_approvals, 0);
  assert.deepEqual(d.incidents, { open: 0, by_status: {} });
  assert.deepEqual(d.units, { isibo_units: 3, akagali_units: 2 });
  assert.deepEqual(d.elections, { by_status: {}, current: [] });
});

test('dashboard follows the data: suspensions, staff, approvals, incidents and elections', async () => {
  const target = await w.mkLeader('ISIBO_LEADER', { isibo_code: w.geo.isiboA1 });
  const id = (await w.admin.client.post(`/api/admin/leaders/${target.id}/suspension-requests`, { reason: 'dashboard test' })).body.data.approval_request_id;
  assert.equal((await w.admin.client.get('/api/admin/dashboard')).body.data.pending_approvals, 1);
  await w.akagaliA.client.post(`/api/approvals/${id}/decision`, { decision: 'APPROVE', reason: 'dashboard test approval' });
  const staff = await h.mkStaff(srv, w.admin.client, ['INCIDENT_REPORTING']);
  const staff2 = await h.mkStaff(srv, w.admin.client, []);
  await w.admin.client.post(`/api/admin/staff/${staff2.id}/deactivate`, { reason: 'dashboard test' });
  await staff.client.post('/api/admin/incidents', { category: 'OTHER', title: 'Open one', description: 'dashboard test' });
  const e = (await w.admin.client.post('/api/admin/elections', { title: 'Dash', scope_type: 'ISIBO', scope_id: w.geo.isiboA1,
    opens_at: new Date(Date.now() + 86400000).toISOString(), closes_at: new Date(Date.now() + 2 * 86400000).toISOString(), reason: 'dashboard test' })).body.data;
  await w.admin.client.post(`/api/admin/elections/${e.id}/schedule`, { reason: 'dashboard test' });

  const d = (await w.admin.client.get('/api/admin/dashboard')).body.data;
  assert.deepEqual(d.leaders.isibo_leaders, { total: 4, active: 3, inactive: 0, suspended: 1 });
  assert.deepEqual(d.checking_team, { total: 2, active: 1, inactive: 1 });
  assert.equal(d.pending_approvals, 0);
  assert.deepEqual(d.incidents, { open: 1, by_status: { REPORTED: 1 } });
  assert.deepEqual(d.elections.by_status, { SCHEDULED: 1 });
  assert.equal(d.elections.current[0].id, e.id);
  assert.equal(d.elections.current[0].title, 'Dash');
  // same numbers straight from the tables
  const sql = (await env.db.pool.query(`SELECT count(*)::int n FROM ums_user_roles ur JOIN ums_account_profiles p ON p.ap_user_id = ur.ur_user_id WHERE ur.ur_role_code = 'ISIBO_LEADER' AND p.ap_status = 'SUSPENDED'`)).rows[0].n;
  assert.equal(sql, d.leaders.isibo_leaders.suspended);
});

test('dashboard and audit logs are protected; audit logs are filterable, paginated and read-only', async () => {
  assert.equal((await w.isiboA1.client.get('/api/admin/dashboard')).status, 403);
  assert.equal((await w.akagaliA.client.get('/api/admin/audit-logs')).status, 403);
  const all = await w.admin.client.get('/api/admin/audit-logs?limit=5');
  assert.equal(all.status, 200);
  assert.equal(all.body.data.length, 5);
  assert.ok(all.body.data[0].id > all.body.data[1].id, 'newest first');
  assert.ok(all.body.pagination.total > 5);
  const f = await w.admin.client.get('/api/admin/audit-logs?action=LEADER_CREATED&entity_type=ACCOUNT');
  assert.ok(f.body.data.length >= 5 && f.body.data.every((x) => x.action === 'LEADER_CREATED'));
  assert.ok(f.body.data.every((x) => x.actor.name && x.at));
  assert.equal((await w.admin.client.get('/api/admin/audit-logs?from=yesterday')).status, 422);
  assert.equal((await w.admin.client.get('/api/admin/audit-logs?limit=500')).status, 422);
  for (const m of ['POST', 'PATCH', 'PUT', 'DELETE']) assert.equal((await w.senior.call(m, '/api/admin/audit-logs', {})).status, 404, `${m} is not offered`);
  // nothing sensitive ever reaches the log
  const dump = JSON.stringify((await env.db.pool.query('SELECT * FROM ums_audit_logs')).rows);
  assert.doesNotMatch(dump, /Test-passw0rd|\$2[aby]\$\d\d\$/);
});

test('unknown routes and unsupported methods answer cleanly without leaking internals', async () => {
  const r = await w.admin.client.get('/api/admin/does-not-exist');
  assert.equal(r.status, 404);
  assert.equal(r.body.error.code, 'NOT_FOUND');
  const big = await w.admin.client.call('POST', '/api/admin/leaders', { reason: 'x'.repeat(200000) });
  assert.equal(big.status, 413);
  const sql = await w.admin.client.get(`/api/admin/leaders?q=${encodeURIComponent("'; DROP TABLE ums_users; --")}`);
  assert.equal(sql.status, 200);
  assert.equal(sql.body.data.length, 0);
  assert.ok((await env.db.pool.query('SELECT count(*)::int n FROM ums_users')).rows[0].n > 0);
});
