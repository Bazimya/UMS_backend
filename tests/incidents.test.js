'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let env; let srv; let w; let reporter; let reviewer; let supervisor;
before(async () => {
  env = await h.setupDb(); srv = await h.startServer(); w = await h.buildWorld(env, srv);
  reporter = await h.mkStaff(srv, w.admin.client, ['INCIDENT_REPORTING']);
  reviewer = await h.mkStaff(srv, w.admin.client, ['INCIDENT_REVIEW']);
  supervisor = await h.mkStaff(srv, w.admin.client, ['INCIDENT_REVIEW']);
  assert.equal((await w.admin.client.post('/api/admin/staff/supervisor', { user_id: supervisor.id, reason: 'Team coordinator' })).status, 200);
});
after(async () => { await srv.close(); await env.teardown(); });

const report = async (over = {}) => {
  const r = await reporter.client.post('/api/admin/incidents', {
    category: 'ELECTION_IRREGULARITY', title: 'Ballot box left unattended', description: 'The box was unattended for ten minutes', evidence: ['photo-ref-1'], ...over });
  assert.equal(r.status, 201, r.text);
  return r.body.data;
};
const log = async (id) => (await env.db.pool.query('SELECT audit_action, audit_actor_id FROM ums_audit_logs WHERE audit_incident_id = $1 ORDER BY audit_id', [id])).rows;

test('reporting: category, description and evidence are recorded; only INCIDENT_REPORTING members can report', async () => {
  const i = await report();
  assert.equal(i.status, 'REPORTED');
  assert.deepEqual(i.evidence, ['photo-ref-1']);
  assert.equal(i.reported_by.user_id, reporter.id);
  assert.equal(i.timeline[0].type, 'REPORTED');
  assert.deepEqual((await log(i.id)).map((x) => x.audit_action), ['INCIDENT_REPORTED']);
  assert.equal((await reviewer.client.post('/api/admin/incidents', { category: 'OTHER', title: 'x', description: 'y' })).status, 403);
  assert.equal((await w.admin.client.post('/api/admin/incidents', { category: 'OTHER', title: 'x', description: 'y' })).status, 403, 'Admin does not report on behalf of the team');
  const bad = await reporter.client.post('/api/admin/incidents', { category: 'NOT_A_CATEGORY', title: 'x', description: 'y' });
  assert.equal(bad.status, 404);
  assert.equal((await reporter.client.post('/api/admin/incidents', { category: 'OTHER', title: '', description: 'y' })).status, 422);
  assert.equal((await reporter.client.post('/api/admin/incidents', { category: 'OTHER', title: 't', description: 'd', evidence: Array(11).fill('e') })).status, 422, 'at most 10 evidence references');
  assert.equal((await reporter.client.post('/api/admin/incidents', { category: 'OTHER', title: 't', description: 'd', election_id: 4242 })).status, 404);
  const cats = await reporter.client.get('/api/admin/incidents/categories');
  assert.ok(cats.body.data.some((c) => c.code === 'ELECTION_IRREGULARITY'));
});

test('visibility: reporters see their own reports, reviewers see assigned ones, case managers see everything', async () => {
  const i = await report({ title: 'Visibility test' });
  assert.equal((await reporter.client.get(`/api/admin/incidents/${i.id}`)).status, 200);
  assert.equal((await reviewer.client.get(`/api/admin/incidents/${i.id}`)).status, 404, 'unassigned reviewer cannot see it');
  assert.ok(!(await reviewer.client.get('/api/admin/incidents')).body.data.some((x) => x.id === i.id));
  assert.equal((await supervisor.client.get(`/api/admin/incidents/${i.id}`)).status, 200);
  assert.equal((await w.admin.client.get(`/api/admin/incidents/${i.id}`)).status, 200);
  const other = await h.mkStaff(srv, w.admin.client, ['INCIDENT_REPORTING']);
  assert.equal((await other.client.get(`/api/admin/incidents/${i.id}`)).status, 404, 'another reporter');
  assert.equal((await w.isiboA1.client.get(`/api/admin/incidents/${i.id}`)).status, 403);
});

test('investigation: assignment, status updates, findings and escalation are recorded step by step', async () => {
  const i = await report({ title: 'Investigation flow' });
  assert.equal((await reviewer.client.post(`/api/admin/incidents/${i.id}/assign`, { assignee_id: reviewer.id })).status, 403, 'reviewers cannot assign');
  assert.equal((await w.admin.client.post(`/api/admin/incidents/${i.id}/assign`, { assignee_id: reporter.id })).status, 409, 'assignee must hold INCIDENT_REVIEW');
  assert.equal((await w.admin.client.post(`/api/admin/incidents/${i.id}/assign`, { assignee_id: w.isiboA1.id })).status, 409);
  const a = await w.admin.client.post(`/api/admin/incidents/${i.id}/assign`, { assignee_id: reviewer.id, note: 'Please look into this' });
  assert.equal(a.status, 200, a.text);
  assert.equal(a.body.data.status, 'UNDER_REVIEW');
  assert.equal(a.body.data.assigned_to.user_id, reviewer.id);

  assert.equal((await reviewer.client.get(`/api/admin/incidents/${i.id}`)).status, 200, 'now visible to the assigned reviewer');
  assert.equal((await supervisor.client.post(`/api/admin/incidents/${i.id}/status`, { status: 'INVESTIGATING', note: 'taking over' })).status, 200, 'case managers may move it too');
  assert.equal((await reviewer.client.post(`/api/admin/incidents/${i.id}/status`, { status: 'UNDER_REVIEW', note: 'back to review' })).status, 200);
  const st = await reviewer.client.post(`/api/admin/incidents/${i.id}/status`, { status: 'INVESTIGATING', note: 'Interviews started' });
  assert.equal(st.body.data.status, 'INVESTIGATING');
  assert.equal((await reviewer.client.post(`/api/admin/incidents/${i.id}/status`, { status: 'RESOLVED', note: 'closing it myself' })).status, 422, 'final statuses are not settable here');
  assert.equal((await reviewer.client.post(`/api/admin/incidents/${i.id}/status`, { status: 'REPORTED', note: 'rewind' })).status, 422);
  const f = await reviewer.client.post(`/api/admin/incidents/${i.id}/findings`, { note: 'Two witnesses confirm the box was unattended', evidence: ['statement-1', 'statement-2'] });
  assert.equal(f.status, 201, f.text);
  assert.ok(f.body.data.timeline.some((t) => t.type === 'FINDING' && t.evidence.length === 2));

  assert.equal((await reporter.client.post(`/api/admin/incidents/${i.id}/findings`, { note: 'I want to add something' })).status, 403, 'reporter cannot add investigation findings');
  const esc = await reviewer.client.post(`/api/admin/incidents/${i.id}/escalate`, { to: 'SUPERVISOR', reason: 'Seal appears to have been tampered with' });
  assert.equal(esc.status, 200, esc.text);
  assert.equal(esc.body.data.status, 'ESCALATED');
  assert.equal(esc.body.data.escalated_to, 'SUPERVISOR');
  assert.equal((await reviewer.client.post(`/api/admin/incidents/${i.id}/escalate`, { to: 'SENIOR_ADMIN', reason: 'skipping the supervisor' })).status, 403, 'only the supervisor escalates to Senior Admin');
  const up = await supervisor.client.post(`/api/admin/incidents/${i.id}/escalate`, { to: 'SENIOR_ADMIN', reason: 'Serious: possible tampering with ballots' });
  assert.equal(up.status, 200, up.text);
  assert.equal(up.body.data.escalated_to, 'SENIOR_ADMIN');
  assert.equal((await supervisor.client.post(`/api/admin/incidents/${i.id}/escalate`, { to: 'SENIOR_ADMIN', reason: 'twice' })).status, 409);

  const events = (await w.senior.get(`/api/admin/incidents/${i.id}`)).body.data.timeline.map((t) => t.type);
  assert.deepEqual(events, ['REPORTED', 'ASSIGNED', 'STATUS_CHANGED', 'STATUS_CHANGED', 'STATUS_CHANGED', 'STATUS_CHANGED', 'FINDING', 'ESCALATED', 'ESCALATED']);
  const actions = (await log(i.id)).map((x) => x.audit_action);
  assert.ok(['INCIDENT_REPORTED', 'INCIDENT_ASSIGNED', 'INCIDENT_STATUS_CHANGED', 'INCIDENT_FINDING_RECORDED', 'INCIDENT_ESCALATED'].every((a) => actions.includes(a)));
  await assert.rejects(env.db.pool.query('UPDATE ums_incident_events SET ie_note = $1', ['rewritten']), /append-only/, 'the timeline cannot be rewritten');
});

test('final decisions are reserved for Senior Admin; staff and Admin cannot resolve or close', async () => {
  const i = await report({ title: 'Decision flow' });
  await w.admin.client.post(`/api/admin/incidents/${i.id}/assign`, { assignee_id: reviewer.id });
  await reviewer.client.post(`/api/admin/incidents/${i.id}/status`, { status: 'INVESTIGATING', note: 'investigating now' });
  await reviewer.client.post(`/api/admin/incidents/${i.id}/escalate`, { to: 'SUPERVISOR', reason: 'needs a decision' });
  await supervisor.client.post(`/api/admin/incidents/${i.id}/escalate`, { to: 'SENIOR_ADMIN', reason: 'needs a decision from Senior Admin' });
  const body = { status: 'RESOLVED', decision: 'Presiding officer reprimanded; ballot box re-sealed', corrective_actions: 'Two officers present at all times' };
  for (const [who, c] of [['reviewer', reviewer.client], ['supervisor', supervisor.client], ['reporter', reporter.client], ['Admin', w.admin.client], ['Isibo Leader', w.isiboA1.client]]) {
    assert.equal((await c.post(`/api/admin/incidents/${i.id}/decision`, body)).status, 403, `${who} must not decide`);
  }
  assert.equal((await reviewer.client.post(`/api/admin/incidents/${i.id}/status`, { status: 'INVESTIGATING', note: 'pulling it back' })).status, 403, 'an escalated case cannot be pulled back by the reviewer');
  assert.equal((await w.senior.post(`/api/admin/incidents/${i.id}/decision`, { status: 'RESOLVED' })).status, 422, 'decision text required');
  assert.equal((await w.senior.post(`/api/admin/incidents/${i.id}/decision`, { ...body, status: 'CLOSED' })).status, 409, 'cannot close before resolving');
  const r = await w.senior.post(`/api/admin/incidents/${i.id}/decision`, body);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.data.status, 'RESOLVED');
  assert.equal(r.body.data.corrective_actions, 'Two officers present at all times');
  const c = await w.senior.post(`/api/admin/incidents/${i.id}/decision`, { status: 'CLOSED', decision: 'Corrective actions confirmed in place' });
  assert.equal(c.body.data.status, 'CLOSED');
  assert.equal(c.body.data.corrective_actions, 'Two officers present at all times', 'earlier corrective actions are kept when closing');
  assert.equal((await reviewer.client.post(`/api/admin/incidents/${i.id}/findings`, { note: 'late finding' })).status, 409, 'closed');
  assert.equal((await w.admin.client.post(`/api/admin/incidents/${i.id}/assign`, { assignee_id: reviewer.id })).status, 409, 'closed incidents are not reassigned');
  const entries = (await env.db.pool.query(`SELECT * FROM ums_audit_logs WHERE audit_incident_id = $1 AND audit_action IN ('INCIDENT_RESOLVED','INCIDENT_CLOSED') ORDER BY audit_id`, [i.id])).rows;
  assert.equal(entries.length, 2);
  assert.equal(entries[0].audit_actor_name, w.seniorName);
  assert.equal(entries[0].audit_new.corrective_actions, 'Two officers present at all times');
  const list = await w.admin.client.get('/api/admin/incidents?status=CLOSED');
  assert.ok(list.body.data.some((x) => x.id === i.id));
  assert.equal((await w.admin.client.get('/api/admin/incidents?status=UNKNOWN')).status, 422);
});

test('only the assigned reviewer can work on a case (another INCIDENT_REVIEW member cannot)', async () => {
  const i = await report({ title: 'Ownership test' });
  await w.admin.client.post(`/api/admin/incidents/${i.id}/assign`, { assignee_id: reviewer.id });
  const stranger = await h.mkStaff(srv, w.admin.client, ['INCIDENT_REVIEW']);
  assert.equal((await stranger.client.post(`/api/admin/incidents/${i.id}/status`, { status: 'INVESTIGATING', note: 'not mine' })).status, 404);
  assert.equal((await stranger.client.post(`/api/admin/incidents/${i.id}/findings`, { note: 'not mine either' })).status, 404);
  assert.equal((await stranger.client.post(`/api/admin/incidents/${i.id}/escalate`, { to: 'SUPERVISOR', reason: 'not mine' })).status, 404);
});
