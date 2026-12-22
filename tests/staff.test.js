'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let env; let srv; let w;
before(async () => { env = await h.setupDb(); srv = await h.startServer(); w = await h.buildWorld(env, srv); });
after(async () => { await srv.close(); await env.teardown(); });

test('create staff with NO unrestricted access: a new member can sign in but holds no permission and sees nothing', async () => {
  const s = await h.mkStaff(srv, w.admin.client);
  const me = await s.client.get('/api/auth/me');
  assert.deepEqual(me.body.data.permissions, []);
  assert.deepEqual(me.body.data.roles.map((r) => r.role), ['CHECKING_STAFF']);
  for (const path of ['/api/admin/leaders', '/api/admin/staff', '/api/admin/elections', '/api/admin/incidents', '/api/admin/dashboard', '/api/admin/audit-logs', '/api/approvals']) {
    assert.equal((await s.client.get(path)).status, 403, path);
  }
  const detail = await w.admin.client.get(`/api/admin/staff/${s.id}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.data.responsibilities, []);
  assert.equal(detail.body.data.is_supervisor, false);
  assert.doesNotMatch(detail.text, /"password"|\$2[aby]\$/);
});

test('responsibilities are configurable, validated, audited with old and new sets, and take effect immediately', async () => {
  const s = await h.mkStaff(srv, w.admin.client);
  assert.equal((await s.client.get('/api/admin/elections')).status, 403);
  const r = await w.admin.client.put(`/api/admin/staff/${s.id}/responsibilities`, { responsibilities: ['ELECTION_MONITORING', 'INCIDENT_REPORTING'], reason: 'Assigned to the Kabuye election' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body.data.responsibilities, ['ELECTION_MONITORING', 'INCIDENT_REPORTING']);
  assert.equal((await s.client.get('/api/admin/elections')).status, 200, 'ELECTION_MONITORING lets the member monitor elections');
  assert.equal((await s.client.get('/api/admin/leaders')).status, 403, 'but nothing else');
  assert.equal((await s.client.get('/api/admin/elections/1/integrity')).status, 403, 'monitoring is not auditing');

  const r2 = await w.admin.client.put(`/api/admin/staff/${s.id}/responsibilities`, { responsibilities: ['INCIDENT_REPORTING', 'VOTE_AUDIT'], reason: 'Moved to vote auditing' });
  assert.deepEqual(r2.body.data.responsibilities, ['INCIDENT_REPORTING', 'VOTE_AUDIT']);
  assert.equal((await s.client.get('/api/admin/elections')).status, 200, 'VOTE_AUDIT also reads elections');
  const log = (await env.db.pool.query(
    `SELECT * FROM ums_audit_logs WHERE audit_action = 'STAFF_RESPONSIBILITIES_CHANGED' AND audit_entity_id = $1 ORDER BY audit_id DESC`, [String(s.id)])).rows;
  assert.equal(log.length, 2);
  assert.deepEqual(log[0].audit_old.responsibilities, ['ELECTION_MONITORING', 'INCIDENT_REPORTING']);
  assert.deepEqual(log[0].audit_new.responsibilities, ['INCIDENT_REPORTING', 'VOTE_AUDIT']);
  assert.equal(log[0].audit_reason, 'Moved to vote auditing');
  // revoked grants are kept as history, not deleted
  const rows = (await env.db.pool.query('SELECT up_perm_code, up_revoked_at FROM ums_user_permissions WHERE up_user_id = $1 ORDER BY up_id', [s.id])).rows;
  assert.equal(rows.length, 3, 'INCIDENT_REPORTING was kept, ELECTION_MONITORING revoked, VOTE_AUDIT added');
  assert.ok(rows.find((x) => x.up_perm_code === 'ELECTION_MONITORING').up_revoked_at);

  assert.equal((await w.admin.client.put(`/api/admin/staff/${s.id}/responsibilities`, { responsibilities: ['election.invalidate'], reason: 'escalation attempt' })).status, 422, 'only the six responsibilities can be handed out');
  assert.equal((await w.admin.client.put(`/api/admin/staff/${s.id}/responsibilities`, { responsibilities: ['VOTE_AUDIT'] })).status, 422, 'reason required');
  assert.equal((await w.admin.client.put(`/api/admin/staff/${s.id}/responsibilities`, { responsibilities: 'VOTE_AUDIT', reason: 'not a list' })).status, 422);
  assert.equal((await w.admin.client.put('/api/admin/staff/999999/responsibilities', { responsibilities: [], reason: 'nobody there' })).status, 404);
});

test('privilege escalation: staff cannot grant themselves anything, and cannot reach admin write endpoints', async () => {
  const s = await h.mkStaff(srv, w.admin.client, ['INCIDENT_REVIEW']);
  assert.equal((await s.client.put(`/api/admin/staff/${s.id}/responsibilities`, { responsibilities: ['VOTE_AUDIT'], reason: 'self-service' })).status, 403);
  assert.equal((await s.client.post('/api/admin/staff', { ...h.person(), reason: 'create a friend' })).status, 403);
  assert.equal((await s.client.post('/api/admin/staff/supervisor', { user_id: s.id, reason: 'self promotion' })).status, 403);
  assert.equal((await s.client.post('/api/admin/elections/1/invalidate', { reason: 'sabotage' })).status, 403);
  // an Admin cannot change their own responsibilities either (they would need the staff account first)
  const me = (await w.admin.client.get('/api/auth/me')).body.data.user_id;
  assert.equal((await w.admin.client.put(`/api/admin/staff/${me}/responsibilities`, { responsibilities: ['VOTE_AUDIT'], reason: 'self grant' })).status, 403, 'nobody changes their own responsibilities');
  // an Admin without staff.permissions.manage cannot assign responsibilities at creation either (role change is reverted afterwards)
  const noPerm = await env.db.pool.query(`DELETE FROM ums_authz_role_permissions WHERE role_code = 'ADMIN' AND perm_code = 'staff.permissions.manage'`);
  assert.equal(noPerm.rowCount, 1);
  try {
    const fresh = await w.mkAdmin('ADMIN');
    assert.equal((await fresh.client.post('/api/admin/staff', { ...h.person(), responsibilities: ['VOTE_AUDIT'], reason: 'with responsibilities' })).status, 403);
    assert.equal((await fresh.client.post('/api/admin/staff', { ...h.person(), reason: 'without responsibilities' })).status, 201);
  } finally {
    await env.db.pool.query(`INSERT INTO ums_authz_role_permissions (role_code, perm_code) VALUES ('ADMIN', 'staff.permissions.manage')`);
  }
});

test('exactly one supervisor; assigning a new one replaces the old; supervisors gain only supervision permissions', async () => {
  const a = await h.mkStaff(srv, w.admin.client);
  const b = await h.mkStaff(srv, w.admin.client);
  const r = await w.admin.client.post('/api/admin/staff/supervisor', { user_id: a.id, reason: 'Most experienced member' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.data.is_supervisor, true);
  assert.equal((await w.admin.client.post('/api/admin/staff/supervisor', { user_id: a.id, reason: 'again' })).status, 409);
  const me = (await a.client.get('/api/auth/me')).body.data;
  assert.ok(me.permissions.includes('incident.escalate_senior'));
  assert.ok(me.permissions.includes('incident.assign'));
  assert.ok(!me.permissions.includes('incident.decide'), 'a supervisor cannot take Senior Admin decisions');
  assert.ok(!me.permissions.includes('election.invalidate'));
  assert.equal((await w.admin.client.post('/api/admin/staff/supervisor', { user_id: b.id, reason: 'Rotation of the supervisor role' })).status, 200);
  assert.equal((await w.admin.client.get(`/api/admin/staff/${a.id}`)).body.data.is_supervisor, false);
  assert.equal((await w.admin.client.get(`/api/admin/staff/${b.id}`)).body.data.is_supervisor, true);
  assert.ok(!(await a.client.get('/api/auth/me')).body.data.permissions.includes('incident.escalate_senior'));
  await assert.rejects(env.db.pool.query(
    `INSERT INTO ums_user_roles (ur_user_id, ur_role_code, ur_scope_type) VALUES ($1, 'CHECKING_SUPERVISOR', 'PLATFORM')`, [a.id]), /duplicate key/, 'the database also allows one supervisor only');
  // deactivating the supervisor frees the role
  assert.equal((await w.admin.client.post(`/api/admin/staff/${b.id}/deactivate`, { reason: 'Left the team' })).status, 200);
  assert.equal((await w.admin.client.post('/api/admin/staff/supervisor', { user_id: a.id, reason: 'Back in charge' })).status, 200);
  assert.equal((await w.admin.client.post('/api/admin/staff/supervisor', { user_id: b.id, reason: 'inactive person' })).status, 409);
  assert.equal((await w.admin.client.post('/api/admin/staff/supervisor', { user_id: w.isiboA1.id, reason: 'not staff' })).status, 404);
});

test('list, filter, update, activate/deactivate; leaders are not listed as staff', async () => {
  const s = await h.mkStaff(srv, w.admin.client, ['CANDIDATE_VERIFICATION']);
  const list = await w.admin.client.get('/api/admin/staff?responsibility=CANDIDATE_VERIFICATION&limit=100');
  assert.ok(list.body.data.some((x) => x.user_id === s.id));
  assert.ok(list.body.data.every((x) => x.responsibilities.includes('CANDIDATE_VERIFICATION')));
  assert.equal((await w.admin.client.get(`/api/admin/staff/${w.isiboA1.id}`)).status, 404);
  assert.equal((await w.admin.client.get('/api/admin/staff?responsibility=nonsense')).status, 422);
  const up = await w.admin.client.patch(`/api/admin/staff/${s.id}`, { phone: '0788000111', reason: 'Updated contact', status: 'SUSPENDED' });
  assert.equal(up.status, 200);
  assert.equal(up.body.data.phone, '0788000111');
  assert.equal(up.body.data.status, 'ACTIVE');
  assert.equal((await w.admin.client.post(`/api/admin/staff/${s.id}/deactivate`, { reason: 'x' })).status, 422, 'reason too short');
  assert.equal((await w.admin.client.post(`/api/admin/staff/${s.id}/deactivate`, { reason: 'Contract ended' })).status, 200);
  assert.equal((await w.admin.client.put(`/api/admin/staff/${s.id}/responsibilities`, { responsibilities: ['VOTE_AUDIT'], reason: 'inactive' })).status, 409, 'inactive staff cannot receive responsibilities');
  assert.equal((await w.admin.client.post(`/api/admin/staff/${s.id}/activate`, { reason: 'Contract renewed' })).status, 200);
  const cat = await w.admin.client.get('/api/admin/staff/responsibilities');
  assert.deepEqual(cat.body.data.map((x) => x.code), ['CANDIDATE_VERIFICATION', 'ELECTION_MONITORING', 'INCIDENT_REPORTING', 'INCIDENT_REVIEW', 'VOTER_AUDIT', 'VOTE_AUDIT']);
});

test('staff activity: actions, incidents reported or assigned, and counts', async () => {
  const reporter = await h.mkStaff(srv, w.admin.client, ['INCIDENT_REPORTING']);
  const inc = await reporter.client.post('/api/admin/incidents', { category: 'OTHER', title: 'Unusual sign-ins', description: 'Many sign-ins from one device', evidence: ['log-extract-1'] });
  assert.equal(inc.status, 201, inc.text);
  const act = await w.admin.client.get(`/api/admin/staff/${reporter.id}/activity`);
  assert.equal(act.status, 200);
  assert.equal(act.body.data.incident_summary.reported, 1);
  assert.equal(act.body.data.incidents[0].involvement[0], 'REPORTER');
  assert.ok(act.body.data.actions.data.some((x) => x.action === 'INCIDENT_REPORTED'));
  assert.equal((await reporter.client.get(`/api/admin/staff/${reporter.id}/activity`)).status, 403, 'staff cannot read the staff activity view');
});
