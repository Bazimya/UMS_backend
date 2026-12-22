'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let env; let srv; let w;
before(async () => { env = await h.setupDb(); srv = await h.startServer(); w = await h.buildWorld(env, srv); });
after(async () => { await srv.close(); await env.teardown(); });

const future = (days) => new Date(Date.now() + days * 86400000).toISOString();
const input = (over = {}) => ({ title: 'Isibo committee election', description: 'Choose the committee', scope_type: 'ISIBO', scope_id: w.geo.isiboA1,
  opens_at: future(1), closes_at: future(2), eligibility: { min_age: 18, notes: 'Residents of the Isibo' }, reason: 'Term of the committee ends', ...over });
const mk = async (over) => { const r = await w.admin.client.post('/api/admin/elections', input(over)); assert.equal(r.status, 201, r.text); return r.body.data; };
const act = (client, id, name, reason = 'Following the electoral calendar') => client.post(`/api/admin/elections/${id}/${name}`, { reason });
const auditActions = async (id) => (await env.db.pool.query(`SELECT audit_action FROM ums_audit_logs WHERE audit_entity_type = 'ELECTION' AND audit_entity_id = $1 ORDER BY audit_id`, [String(id)])).rows.map((r) => r.audit_action);

test('election creation: permissions, validation and audit', async () => {
  const e = await mk();
  assert.equal(e.status, 'DRAFT');
  assert.deepEqual(e.eligibility, { min_age: 18, notes: 'Residents of the Isibo' }, 'eligibility is stored, not interpreted');
  assert.deepEqual(await auditActions(e.id), ['ELECTION_CREATED']);
  assert.equal((await w.isiboA1.client.post('/api/admin/elections', input())).status, 403);
  assert.equal((await w.akagaliA.client.post('/api/admin/elections', input())).status, 403);
  const plain = await h.mkStaff(srv, w.admin.client, ['INCIDENT_REPORTING']);
  assert.equal((await plain.client.post('/api/admin/elections', input())).status, 403, 'staff cannot create elections');
  const bad = async (patch, field) => { const r = await w.admin.client.post('/api/admin/elections', input(patch)); assert.equal(r.status, 422, JSON.stringify(patch)); assert.ok(r.body.error.details[field]); };
  await bad({ closes_at: future(0.5) }, 'closes_at');
  await bad({ opens_at: 'soon' }, 'opens_at');
  await bad({ scope_type: 'VILLAGE' }, 'scope_type');
  await bad({ title: '' }, 'title');
  await bad({ eligibility: ['everyone'] }, 'eligibility');
  await bad({ reason: 'x' }, 'reason');
  assert.equal((await w.admin.client.post('/api/admin/elections', input({ scope_id: 424242 }))).status, 404);
  assert.equal((await w.admin.client.post('/api/admin/elections', input({ scope_type: 'AKAGALI', scope_id: w.geo.isiboA1 }))).status, 404, 'an Isibo code is not an Akagali code');
  assert.equal((await w.admin.client.post('/api/admin/elections', input({ scope_type: 'AKAGALI', scope_id: w.geo.cellA }))).status, 201);
});

test('configuration can change only before the election opens', async () => {
  const e = await mk();
  const up = await w.admin.client.patch(`/api/admin/elections/${e.id}`, { title: 'Renamed election', closes_at: future(3), reason: 'Extended the voting window' });
  assert.equal(up.status, 200, up.text);
  assert.equal(up.body.data.title, 'Renamed election');
  assert.equal((await w.admin.client.patch(`/api/admin/elections/${e.id}`, { closes_at: future(0.1), reason: 'before opening' })).status, 422);
  assert.equal((await w.admin.client.patch(`/api/admin/elections/${e.id}`, { title: 'Nope' })).status, 422, 'reason required');
  const log = (await env.db.pool.query(`SELECT * FROM ums_audit_logs WHERE audit_action = 'ELECTION_UPDATED' AND audit_entity_id = $1`, [String(e.id)])).rows[0];
  assert.equal(log.audit_old.title, 'Isibo committee election');
  assert.equal(log.audit_new.title, 'Renamed election');
  await act(w.admin.client, e.id, 'schedule');
  await act(w.admin.client, e.id, 'open');
  assert.equal((await w.admin.client.patch(`/api/admin/elections/${e.id}`, { title: 'Too late', reason: 'already open' })).status, 409);
});

test('status control: legal transitions only; Admin runs the election, Senior Admin alone approves results and invalidates', async () => {
  const e = await mk();
  assert.equal((await act(w.admin.client, e.id, 'open')).status, 409, 'cannot open a DRAFT');
  assert.equal((await act(w.admin.client, e.id, 'schedule')).body.data.status, 'SCHEDULED');
  assert.equal((await w.admin.client.post(`/api/admin/elections/${e.id}/open`, {})).status, 422, 'a reason is mandatory');
  assert.equal((await act(w.admin.client, e.id, 'suspend', 'Venue unavailable')).body.data.status, 'SUSPENDED');
  assert.equal((await act(w.admin.client, e.id, 'open')).status, 409, 'cannot open while suspended');
  assert.equal((await act(w.admin.client, e.id, 'resume', 'Venue is available again')).body.data.status, 'SCHEDULED', 'resumes to the status before suspension');
  assert.equal((await act(w.admin.client, e.id, 'open')).body.data.status, 'OPEN');
  assert.equal((await act(w.admin.client, e.id, 'approve-results')).status, 403, 'Admin cannot approve results');
  assert.equal((await act(w.admin.client, e.id, 'invalidate', 'I do not trust it')).status, 403, 'Admin cannot invalidate');
  assert.equal((await act(w.senior, e.id, 'approve-results')).status, 409, 'results cannot be approved before the election is closed');
  assert.equal((await act(w.admin.client, e.id, 'close')).body.data.status, 'CLOSED');
  assert.equal((await act(w.admin.client, e.id, 'close')).status, 409);
  const approved = await act(w.senior, e.id, 'approve-results', 'Counted and reconciled with the observers');
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.body.data.status, 'RESULTS_APPROVED');
  assert.deepEqual(await auditActions(e.id), ['ELECTION_CREATED', 'ELECTION_SCHEDULED', 'ELECTION_SUSPENDED', 'ELECTION_RESUMED', 'ELECTION_OPENED', 'ELECTION_CLOSED', 'ELECTION_RESULTS_APPROVED']);
  assert.equal((await act(w.admin.client, 999999, 'open')).status, 404);
});

test('invalidation (Senior Admin): reason required, terminal, and every original record is preserved', async () => {
  const e = await mk();
  const members = [await h.seedMember(env.db, 11), await h.seedMember(env.db, 12)];
  const cands = [];
  for (const m of members) {
    const c = await w.admin.client.post(`/api/admin/elections/${e.id}/candidates`, { member_id: m, statement: 'Vote for me' });
    assert.equal(c.status, 201, c.text);
    cands.push(c.body.data.id);
  }
  await act(w.admin.client, e.id, 'schedule');
  await act(w.admin.client, e.id, 'open');
  // simulate the (future) voting module: two people vote, ballots carry no voter reference
  const q = (s, p) => env.db.pool.query(s, p);
  for (const [i, m] of members.entries()) {
    await q('INSERT INTO ums_election_participation (ep_election_id, ep_member_id) VALUES ($1,$2)', [e.id, m]);
    await q('INSERT INTO ums_election_ballots (eb_election_id, eb_candidate_id) VALUES ($1,$2)', [e.id, cands[i]]);
  }
  await act(w.admin.client, e.id, 'close');
  assert.equal((await w.senior.post(`/api/admin/elections/${e.id}/invalidate`, {})).status, 422, 'reason required');
  const inv = await act(w.senior, e.id, 'invalidate', 'Ballot box seals were broken, results cannot be trusted');
  assert.equal(inv.status, 200, inv.text);
  assert.equal(inv.body.data.status, 'INVALIDATED');
  assert.match(inv.body.data.invalidation_reason, /seals were broken/);
  assert.equal((await q('SELECT count(*)::int n FROM ums_election_ballots WHERE eb_election_id = $1', [e.id])).rows[0].n, 2, 'ballots preserved');
  assert.equal((await q('SELECT count(*)::int n FROM ums_election_participation WHERE ep_election_id = $1', [e.id])).rows[0].n, 2, 'participation preserved');
  assert.equal((await q('SELECT count(*)::int n FROM ums_election_candidates WHERE ec_election_id = $1', [e.id])).rows[0].n, 2, 'candidates preserved');
  for (const name of ['open', 'close', 'schedule', 'resume', 'invalidate', 'approve-results']) assert.equal((await act(w.senior, e.id, name)).status, 409, `INVALIDATED is terminal (${name})`);
  assert.ok((await auditActions(e.id)).includes('ELECTION_INVALIDATED'));
  const report = (await w.admin.client.get(`/api/admin/elections/${e.id}/report`)).body.data;
  assert.equal(report.results.trusted, false, 'the preserved tallies are flagged as untrusted');
  await assert.rejects(q('DELETE FROM ums_elections WHERE el_id = $1', [e.id]), /foreign key|violates/i);
});

test('candidates: application, verification report by a CANDIDATE_VERIFICATION member, approval gate, publication', async () => {
  const e = await mk();
  const m = await h.seedMember(env.db, 21);
  const m2 = await h.seedMember(env.db, 22);
  const add = await w.admin.client.post(`/api/admin/elections/${e.id}/candidates`, { member_id: m, statement: 'My plan' });
  assert.equal(add.status, 201);
  assert.doesNotMatch(add.text, /phone|nid|email/i, 'resident personal details are not exposed');
  const cid = add.body.data.id;
  assert.equal((await w.admin.client.post(`/api/admin/elections/${e.id}/candidates`, { member_id: m })).status, 409, 'one application per resident');
  assert.equal((await w.admin.client.post(`/api/admin/elections/${e.id}/candidates`, { member_id: 987654 })).status, 404);
  const cid2 = (await w.admin.client.post(`/api/admin/elections/${e.id}/candidates`, { member_id: m2 })).body.data.id;

  const verifier = await h.mkStaff(srv, w.admin.client, ['CANDIDATE_VERIFICATION']);
  const other = await h.mkStaff(srv, w.admin.client, ['VOTE_AUDIT']);
  const v = { outcome: 'VERIFIED', findings: 'Resident of the Isibo for six years, no outstanding obligations', evidence: ['register-extract-17'] };
  assert.equal((await other.client.post(`/api/admin/elections/${e.id}/candidates/${cid}/verification`, v)).status, 403, 'wrong responsibility');
  assert.equal((await w.admin.client.post(`/api/admin/elections/${e.id}/candidates/${cid}/verification`, v)).status, 403, 'Admin does not verify');
  assert.equal((await verifier.client.post(`/api/admin/elections/${e.id}/candidates/${cid}/decision`, { decision: 'APPROVE', reason: 'staff cannot approve' })).status, 403);
  assert.equal((await verifier.client.get(`/api/admin/elections/${e.id}/candidates`)).status, 200, 'verifier can read the candidates');
  assert.equal((await other.client.get(`/api/admin/elections/${e.id}/candidates`)).status, 403);

  assert.equal((await w.admin.client.post(`/api/admin/elections/${e.id}/candidates/${cid}/decision`, { decision: 'APPROVE', reason: 'looks fine to me' })).status, 409, 'no verification report yet');
  assert.equal((await verifier.client.post(`/api/admin/elections/${e.id}/candidates/${cid}/verification`, { ...v, outcome: 'NOT_VERIFIED', findings: 'Address could not be confirmed' })).status, 201);
  assert.equal((await w.admin.client.post(`/api/admin/elections/${e.id}/candidates/${cid}/decision`, { decision: 'APPROVE', reason: 'ignoring the report' })).status, 409, 'latest report is negative');
  assert.equal((await verifier.client.post(`/api/admin/elections/${e.id}/candidates/${cid}/verification`, v)).status, 201);
  assert.equal((await verifier.client.post(`/api/admin/elections/${e.id}/candidates/${cid}/verification`, { outcome: 'MAYBE', findings: 'x' })).status, 422);

  const listed = (await w.admin.client.get(`/api/admin/elections/${e.id}/candidates`)).body.data.find((x) => x.id === cid);
  assert.equal(listed.verifications.length, 2, 'reports are kept in order, the admin reviews them');
  const ok = await w.admin.client.post(`/api/admin/elections/${e.id}/candidates/${cid}/decision`, { decision: 'APPROVE', reason: 'Verification confirmed by the Checking Team' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal((await w.admin.client.post(`/api/admin/elections/${e.id}/candidates/${cid2}/decision`, { decision: 'REJECT', reason: 'Did not meet the residence requirement' })).body.data.status, 'REJECTED');
  const pub = await w.admin.client.post(`/api/admin/elections/${e.id}/candidates/publish`, { reason: 'Publishing the approved list' });
  assert.equal(pub.body.data.published, 1, 'only approved candidates are published');
  assert.equal((await w.admin.client.post(`/api/admin/elections/${e.id}/candidates/publish`, { reason: 'again' })).status, 409);
  assert.equal((await w.admin.client.post(`/api/admin/elections/${e.id}/candidates/${cid}/decision`, { decision: 'REJECT', reason: 'changing a published candidate' })).status, 409);
  const actions = (await env.db.pool.query(`SELECT audit_action FROM ums_audit_logs WHERE audit_entity_type = 'CANDIDATE' AND audit_entity_id = $1 ORDER BY audit_id`, [String(cid)])).rows.map((r) => r.audit_action);
  assert.deepEqual(actions, ['CANDIDATE_APPLICATION_RECORDED', 'CANDIDATE_VERIFICATION_SUBMITTED', 'CANDIDATE_VERIFICATION_SUBMITTED', 'CANDIDATE_APPROVED']);
  await act(w.admin.client, e.id, 'schedule');
  await act(w.admin.client, e.id, 'open');
  assert.equal((await w.admin.client.post(`/api/admin/elections/${e.id}/candidates`, { member_id: await h.seedMember(env.db, 23) })).status, 409, 'no late applications once voting opened');
});

test('integrity audit sees counts only: ballot secrecy is preserved and tallies stay hidden until the vote closes', async () => {
  const e = await mk();
  const mems = [await h.seedMember(env.db, 31), await h.seedMember(env.db, 32), await h.seedMember(env.db, 33)];
  const cands = [];
  const verifier = await h.mkStaff(srv, w.admin.client, ['CANDIDATE_VERIFICATION']);
  for (const m of mems.slice(0, 2)) {
    const id = (await w.admin.client.post(`/api/admin/elections/${e.id}/candidates`, { member_id: m })).body.data.id;
    await verifier.client.post(`/api/admin/elections/${e.id}/candidates/${id}/verification`, { outcome: 'VERIFIED', findings: 'all documents checked' });
    await w.admin.client.post(`/api/admin/elections/${e.id}/candidates/${id}/decision`, { decision: 'APPROVE', reason: 'verified candidate' });
    cands.push(id);
  }
  await act(w.admin.client, e.id, 'schedule');
  await act(w.admin.client, e.id, 'open');
  const q = (s, p) => env.db.pool.query(s, p);
  for (const [i, m] of mems.entries()) {
    await q('INSERT INTO ums_election_participation (ep_election_id, ep_member_id) VALUES ($1,$2)', [e.id, m]);
    await q('INSERT INTO ums_election_ballots (eb_election_id, eb_candidate_id) VALUES ($1,$2)', [e.id, cands[i % 2 === 0 ? 0 : 1]]);
  }
  const auditor = await h.mkStaff(srv, w.admin.client, ['VOTE_AUDIT']);
  const voterAuditor = await h.mkStaff(srv, w.admin.client, ['VOTER_AUDIT']);
  const nobody = await h.mkStaff(srv, w.admin.client, ['INCIDENT_REVIEW']);
  const integ = await auditor.client.get(`/api/admin/elections/${e.id}/integrity`);
  assert.equal(integ.status, 200);
  assert.deepEqual(integ.body.data, { election_id: e.id, status: 'OPEN', voters_participated: 3, ballots_cast: 3, consistent: true });
  assert.equal((await voterAuditor.client.get(`/api/admin/elections/${e.id}/integrity`)).status, 200);
  assert.equal((await nobody.client.get(`/api/admin/elections/${e.id}/integrity`)).status, 403);
  assert.equal((await auditor.client.get(`/api/admin/elections/${e.id}/report`)).status, 403, 'auditors do not get the report');
  assert.equal((await w.isiboA1.client.get(`/api/admin/elections/${e.id}/integrity`)).status, 403);

  const open = (await w.admin.client.get(`/api/admin/elections/${e.id}/report`)).body.data;
  assert.equal(open.results, null, 'no tallies while voting is open');
  assert.equal(open.participation.voters_participated, 3);
  await act(w.admin.client, e.id, 'close');
  const closed = (await w.admin.client.get(`/api/admin/elections/${e.id}/report`)).body.data;
  assert.deepEqual(closed.results.tallies.map((t) => t.votes).sort(), [1, 2]);
  // nothing in any admin response ties a voter to a choice
  const everything = JSON.stringify([integ.body, open, closed]);
  for (const m of mems) assert.ok(!everything.includes(`"member_id":${m}`) && !everything.includes(`"ep_member_id":${m}`), 'voter ids are not exposed');
  assert.ok(!/eb_id|ep_voted_at|voted_at/.test(everything));

  // a ballot count that disagrees with the participation count blocks result approval
  await q('INSERT INTO ums_election_ballots (eb_election_id, eb_candidate_id) VALUES ($1,$2)', [e.id, cands[0]]);
  assert.equal((await w.admin.client.get(`/api/admin/elections/${e.id}/integrity`)).body.data.consistent, false);
  const blocked = await act(w.senior, e.id, 'approve-results');
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error.message, /ballots does not match/);
  assert.equal((await w.admin.client.get(`/api/admin/elections/${e.id}`)).body.data.status, 'CLOSED');
});

test('monitoring staff can read elections but nothing more; list filters and ids are validated', async () => {
  const mon = await h.mkStaff(srv, w.admin.client, ['ELECTION_MONITORING']);
  assert.equal((await mon.client.get('/api/admin/elections')).status, 200);
  assert.equal((await mon.client.get('/api/admin/elections/1/candidates')).status, 403);
  assert.equal((await mon.client.post('/api/admin/elections/1/open', { reason: 'monitoring only' })).status, 403);
  const open = await w.admin.client.get('/api/admin/elections?status=DRAFT&limit=2');
  assert.ok(open.body.data.every((x) => x.status === 'DRAFT') && open.body.data.length <= 2);
  assert.equal((await w.admin.client.get('/api/admin/elections?status=ALMOST')).status, 422);
  assert.equal((await w.admin.client.get('/api/admin/elections/abc')).status, 400);
  assert.equal((await w.admin.client.get('/api/admin/elections/999999')).status, 404);
});
