'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let env; let srv; let w;
before(async () => { env = await h.setupDb(); srv = await h.startServer(); w = await h.buildWorld(env, srv); });
after(async () => { await srv.close(); await env.teardown(); });

const statusOf = async (id) => (await env.db.pool.query('SELECT ap_status FROM ums_account_profiles WHERE ap_user_id = $1', [id])).rows[0].ap_status;
const audit = async (where, params) => (await env.db.pool.query(`SELECT * FROM ums_audit_logs WHERE ${where} ORDER BY audit_id`, params)).rows;

test('suspension workflow: Admin requests, the Akagali Leader of that Akagali approves, status changes, everything is recorded', async () => {
  const target = await w.mkLeader('ISIBO_LEADER', { isibo_code: w.geo.isiboA1 });
  const req = await w.admin.client.post(`/api/admin/leaders/${target.id}/suspension-requests`, {
    reason: 'Repeated misconduct reports', evidence: ['complaint-2024-11', 'minutes-of-meeting.pdf'] });
  assert.equal(req.status, 201, req.text);
  const id = req.body.data.approval_request_id;
  assert.equal(await statusOf(target.id), 'ACTIVE', 'nothing changes until the request is approved');

  const seen = await w.akagaliA.client.get('/api/approvals?status=PENDING');
  assert.equal(seen.status, 200);
  const item = seen.body.data.find((x) => x.id === id);
  assert.ok(item, 'the Akagali Leader receives the request');
  assert.equal(item.type, 'LEADER_SUSPENSION');
  assert.equal(item.requested_by.user_id, (await w.admin.client.get('/api/auth/me')).body.data.user_id);
  assert.deepEqual(item.evidence, ['complaint-2024-11', 'minutes-of-meeting.pdf']);
  assert.equal(item.approver.scope_id, w.geo.cellA);

  assert.equal((await w.akagaliA.client.post(`/api/approvals/${id}/decision`, { decision: 'APPROVE' })).status, 422, 'reason is mandatory');
  const ok = await w.akagaliA.client.post(`/api/approvals/${id}/decision`, { decision: 'APPROVE', reason: 'Reviewed the evidence at the Akagali meeting' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.data.status, 'APPROVED');
  assert.equal(ok.body.data.decided_by.user_id, w.akagaliA.id);
  assert.equal(await statusOf(target.id), 'SUSPENDED');
  assert.equal((await srv.newClient().login(target.username)).status, 401, 'a suspended leader cannot sign in');
  assert.equal((await target.client.get('/api/auth/me')).status, 401, 'nor continue an open session');

  const trail = await audit('audit_approval_id = $1', [id]);
  assert.deepEqual(trail.map((x) => x.audit_action), ['APPROVAL_REQUESTED', 'LEADER_SUSPENSION_REQUESTED', 'APPROVAL_APPROVED', 'ACCOUNT_SUSPENDED']);
  assert.equal(trail[0].audit_actor_name, w.admin.username, 'the requester is recorded');
  assert.equal(trail[2].audit_actor_id, w.akagaliA.id, 'the decider is recorded');
  assert.equal(trail[2].audit_reason, 'Reviewed the evidence at the Akagali meeting');
  assert.deepEqual(trail[3].audit_old, { status: 'ACTIVE' });
  assert.deepEqual(trail[3].audit_new, { status: 'SUSPENDED' });
  const hist = await w.admin.client.get(`/api/admin/leaders/${target.id}/history`);
  assert.equal(hist.body.data.status, 'SUSPENDED');
  assert.equal(hist.body.data.approvals[0].id, id);
  assert.ok(hist.body.data.history.data.some((x) => x.action === 'ACCOUNT_SUSPENDED'));
});

test('rejection leaves the account untouched and is recorded with the responsible person', async () => {
  const target = await w.mkLeader('ISIBO_LEADER', { isibo_code: w.geo.isiboA2 });
  const id = (await w.admin.client.post(`/api/admin/leaders/${target.id}/suspension-requests`, { reason: 'Alleged absence' })).body.data.approval_request_id;
  const r = await w.akagaliA.client.post(`/api/approvals/${id}/decision`, { decision: 'REJECT', reason: 'Not enough evidence' });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.status, 'REJECTED');
  assert.equal(await statusOf(target.id), 'ACTIVE');
  const trail = await audit('audit_approval_id = $1', [id]);
  assert.ok(trail.some((x) => x.audit_action === 'APPROVAL_REJECTED' && x.audit_actor_id === w.akagaliA.id && x.audit_reason === 'Not enough evidence'));
  // a decided request cannot be decided again, and a new request may be raised afterwards
  assert.equal((await w.akagaliA.client.post(`/api/approvals/${id}/decision`, { decision: 'APPROVE', reason: 'changed my mind' })).status, 409);
  assert.equal((await w.admin.client.post(`/api/admin/leaders/${target.id}/suspension-requests`, { reason: 'New evidence arrived' })).status, 201);
});

test('only one pending request per account; requests need a reason', async () => {
  const target = await w.mkLeader('ISIBO_LEADER', { isibo_code: w.geo.isiboA1 });
  assert.equal((await w.admin.client.post(`/api/admin/leaders/${target.id}/suspension-requests`, {})).status, 422);
  assert.equal((await w.admin.client.post(`/api/admin/leaders/${target.id}/suspension-requests`, { reason: 'first request' })).status, 201);
  assert.equal((await w.admin.client.post(`/api/admin/leaders/${target.id}/suspension-requests`, { reason: 'second request' })).status, 409);
});

test('jurisdiction: the Akagali Leader of ANOTHER Akagali cannot see or decide the request (404, not 403)', async () => {
  const target = await w.mkLeader('ISIBO_LEADER', { isibo_code: w.geo.isiboA1 });
  const id = (await w.admin.client.post(`/api/admin/leaders/${target.id}/suspension-requests`, { reason: 'jurisdiction test' })).body.data.approval_request_id;
  assert.equal((await w.akagaliB.client.get(`/api/approvals/${id}`)).status, 404);
  assert.equal((await w.akagaliB.client.post(`/api/approvals/${id}/decision`, { decision: 'APPROVE', reason: 'not mine to decide' })).status, 404);
  assert.ok(!(await w.akagaliB.client.get('/api/approvals')).body.data.some((x) => x.id === id));
  assert.equal(await statusOf(target.id), 'ACTIVE');
});

test('Isibo Leaders, Admins and Senior Admins are not the designated approver of an Isibo Leader suspension', async () => {
  const target = await w.mkLeader('ISIBO_LEADER', { isibo_code: w.geo.isiboA1 });
  const id = (await w.admin.client.post(`/api/admin/leaders/${target.id}/suspension-requests`, { reason: 'authority test' })).body.data.approval_request_id;
  const body = { decision: 'APPROVE', reason: 'trying to approve' };
  assert.equal((await w.isiboA1.client.post(`/api/approvals/${id}/decision`, body)).status, 403, 'Isibo Leader');
  assert.equal((await w.admin.client.post(`/api/approvals/${id}/decision`, body)).status, 403, 'the requesting Admin (can see it, cannot decide)');
  const other = await w.mkAdmin('ADMIN');
  assert.equal((await other.client.post(`/api/approvals/${id}/decision`, body)).status, 403, 'another Admin');
  assert.equal((await w.senior.post(`/api/approvals/${id}/decision`, body)).status, 403, 'Senior Admin has no say over Isibo Leader suspensions');
  assert.equal(await statusOf(target.id), 'ACTIVE');
});

test('separation of duties: a person who is both requester and designated approver cannot decide their own request', async () => {
  // give an Akagali Leader of Akagali A the Admin role as well; they submit a request and then try to approve it
  const dual = await w.mkLeader('AKAGALI_LEADER', { akagali_code: w.geo.cellA });
  await env.db.pool.query(
    `INSERT INTO ums_user_roles (ur_user_id, ur_role_code, ur_scope_type, ur_scope_id) VALUES ($1, 'ADMIN', 'PLATFORM', NULL)`, [dual.id]);
  const target = await w.mkLeader('ISIBO_LEADER', { isibo_code: w.geo.isiboA1 });
  const sub = await dual.client.post(`/api/admin/leaders/${target.id}/suspension-requests`, { reason: 'requested by the approver' });
  assert.equal(sub.status, 201, sub.text);
  const own = await dual.client.post(`/api/approvals/${sub.body.data.approval_request_id}/decision`, { decision: 'APPROVE', reason: 'approving my own request' });
  assert.equal(own.status, 403);
  assert.match(own.body.error.message, /separation of duties/);
  assert.equal(await statusOf(target.id), 'ACTIVE');
  // the database enforces it as well
  await assert.rejects(env.db.pool.query(
    `UPDATE ums_approval_requests SET apr_status = 'APPROVED', apr_decided_by = apr_requested_by, apr_decided_at = now(), apr_decision_reason = 'x' WHERE apr_id = $1`,
    [sub.body.data.approval_request_id]), /check constraint/i);
  // another Akagali Leader of the same Akagali can decide it
  const ok = await w.akagaliA.client.post(`/api/approvals/${sub.body.data.approval_request_id}/decision`, { decision: 'APPROVE', reason: 'independent review' });
  assert.equal(ok.status, 200);
});

test('a request cannot be routed when the Akagali has no other active Akagali Leader', async () => {
  const geo = env.db;
  await geo.pool.query(`INSERT INTO ums_cell (c_cell_code, c_sector_code, c_cell_name) VALUES (103, 1, 'Cell C')`);
  await geo.pool.query(`INSERT INTO ums_village (village_code, cell_code, village_name) VALUES (1003, 103, 'Village C1')`);
  await geo.pool.query(`INSERT INTO ums_isibo (isibo_code, isibo_village_code, isibo_name) VALUES (5004, 1003, 'Isibo C1')`);
  const target = await w.mkLeader('ISIBO_LEADER', { isibo_code: 5004 });
  const r = await w.admin.client.post(`/api/admin/leaders/${target.id}/suspension-requests`, { reason: 'no approver exists' });
  assert.equal(r.status, 409);
  assert.match(r.body.error.message, /No active Akagali Leader/);
});

test('suspending an Akagali Leader is decided by a Senior Admin other than the requester', async () => {
  const target = await w.mkLeader('AKAGALI_LEADER', { akagali_code: w.geo.cellA });
  const id = (await w.admin.client.post(`/api/admin/leaders/${target.id}/suspension-requests`, { reason: 'Akagali leader misconduct' })).body.data.approval_request_id;
  assert.equal((await w.akagaliB.client.post(`/api/approvals/${id}/decision`, { decision: 'APPROVE', reason: 'peer approval' })).status, 404);
  assert.equal((await w.admin.client.post(`/api/approvals/${id}/decision`, { decision: 'APPROVE', reason: 'self approval' })).status, 403);
  const ok = await w.senior.post(`/api/approvals/${id}/decision`, { decision: 'APPROVE', reason: 'Confirmed by the sector committee' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(await statusOf(target.id), 'SUSPENDED');
});

test('a suspended account can only come back through an approved reactivation request', async () => {
  const target = await w.mkLeader('ISIBO_LEADER', { isibo_code: w.geo.isiboA1 });
  const sid = (await w.admin.client.post(`/api/admin/leaders/${target.id}/suspension-requests`, { reason: 'suspension for test' })).body.data.approval_request_id;
  await w.akagaliA.client.post(`/api/approvals/${sid}/decision`, { decision: 'APPROVE', reason: 'approved for test' });
  const direct = await w.admin.client.post(`/api/admin/leaders/${target.id}/activate`, { reason: 'bypassing the Akagali Leader' });
  assert.equal(direct.status, 409, 'Admin cannot undo an approved suspension on their own');
  assert.equal(await statusOf(target.id), 'SUSPENDED');
  assert.equal((await w.admin.client.post(`/api/admin/leaders/${target.id}/reactivation-requests`, { reason: 'Suspension period is over' })).status, 201);
  const pending = (await w.akagaliA.client.get('/api/approvals?status=PENDING&type=LEADER_REACTIVATION')).body.data;
  const rid = pending.find((x) => x.subject.id === target.id).id;
  assert.equal((await w.akagaliA.client.post(`/api/approvals/${rid}/decision`, { decision: 'APPROVE', reason: 'Satisfied with the explanation' })).status, 200);
  assert.equal(await statusOf(target.id), 'ACTIVE');
  assert.equal((await srv.newClient().login(target.username)).status, 200);
  assert.ok((await audit(`audit_entity_id = $1 AND audit_action = 'ACCOUNT_REACTIVATED'`, [String(target.id)])).length === 1);
});

test('only an active leader can be targeted, and reactivation needs a suspended one', async () => {
  const target = await w.mkLeader('ISIBO_LEADER', { isibo_code: w.geo.isiboA1 });
  assert.equal((await w.admin.client.post(`/api/admin/leaders/${target.id}/reactivation-requests`, { reason: 'not suspended' })).status, 409);
  assert.equal((await w.admin.client.post('/api/admin/leaders/999999/suspension-requests', { reason: 'no such leader' })).status, 404);
});

test('approval decision input is validated', async () => {
  assert.equal((await w.akagaliA.client.post('/api/approvals/abc/decision', { decision: 'APPROVE', reason: 'valid reason' })).status, 400);
  assert.equal((await w.akagaliA.client.post('/api/approvals/1/decision', { decision: 'MAYBE', reason: 'valid reason' })).status, 422);
  assert.equal((await w.akagaliA.client.post('/api/approvals/99999/decision', { decision: 'APPROVE', reason: 'valid reason' })).status, 404);
  assert.equal((await w.isiboA1.client.get('/api/approvals')).status, 403, 'Isibo Leaders have no approval inbox');
});

test('jurisdiction: leader listings and details are limited to the caller\'s own Akagali', async () => {
  const aList = await w.akagaliA.client.get('/api/admin/leaders?limit=100');
  assert.equal(aList.status, 200);
  assert.ok(aList.body.data.length >= 3);
  assert.ok(aList.body.data.every((x) => x.jurisdiction.akagali.code === w.geo.cellA), 'only leaders of Akagali A (Isibo Leaders are matched through their Akagali)');
  assert.ok(aList.body.data.some((x) => x.role === 'ISIBO_LEADER'));
  assert.equal((await w.akagaliA.client.get(`/api/admin/leaders/${w.isiboA1.id}`)).status, 200);
  assert.equal((await w.akagaliA.client.get(`/api/admin/leaders/${w.isiboB1.id}`)).status, 404, 'Isibo Leader of another Akagali');
  assert.equal((await w.akagaliA.client.get(`/api/admin/leaders/${w.akagaliB.id}`)).status, 404, 'Akagali Leader of another Akagali');
  assert.equal((await w.akagaliA.client.get(`/api/admin/leaders/${w.isiboB1.id}/history`)).status, 404);
  assert.equal((await w.akagaliA.client.get(`/api/admin/leaders?akagali_code=${w.geo.cellB}`)).body.pagination.total, 0, 'a filter cannot widen the scope');
  assert.equal((await w.akagaliB.client.get(`/api/admin/leaders/${w.isiboA1.id}`)).status, 404);
  // the Akagali Leader may read, never write
  assert.equal((await w.akagaliA.client.patch(`/api/admin/leaders/${w.isiboA1.id}`, { first_name: 'No', reason: 'not allowed' })).status, 403);
});
