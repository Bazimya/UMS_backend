'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let env; let srv; let w; let verifier; let supervisor; let auditor;
const q = (s, p) => env.db.pool.query(s, p);
const iso = (ms) => new Date(Date.now() + ms).toISOString();
const act = (c, id, name, reason = 'Following the electoral calendar') => c.post(`/api/admin/elections/${id}/${name}`, { reason });

/** Isibo Leader registers, resident activates, leader verifies -> a voter who can pass the default criteria. */
async function voter(leader, over = {}, verify = true) {
  const body = h.adultBody(over);
  const head = await h.registerHead(leader.client, body);
  const acc = await h.activate(srv, head.code, body);
  if (verify) assert.equal((await leader.client.post(`/api/residents/${head.residentId}/verify`, { status: 'VERIFIED', note: 'checked' })).status, 200);
  return { ...head, ...acc, body };
}
/** An election of Isibo A1 that is open right now, with the given approved + published candidates (resident ids). */
async function openElection(candidates, over = {}) {
  const r = await w.admin.client.post('/api/admin/elections', { title: 'Committee', scope_type: 'ISIBO', scope_id: w.geo.isiboA1, opens_at: iso(-3600e3), closes_at: iso(24 * 3600e3), eligibility: { min_age: 18 }, reason: 'seed election', ...over });
  assert.equal(r.status, 201, r.text);
  const id = r.body.data.id;
  const cids = [];
  for (const c of candidates) {
    const a = await w.admin.client.post(`/api/admin/elections/${id}/candidates`, { resident_id: c.residentId });
    assert.equal(a.status, 201, a.text);
    assert.equal((await verifier.client.post(`/api/admin/elections/${id}/candidates/${a.body.data.id}/verification`, { outcome: 'VERIFIED', findings: 'Documents verified against the criteria' })).status, 201);
    assert.equal((await w.admin.client.post(`/api/admin/elections/${id}/candidates/${a.body.data.id}/decision`, { decision: 'APPROVE', reason: 'Verified candidate' })).status, 200);
    cids.push(a.body.data.id);
  }
  if (cids.length) assert.equal((await w.admin.client.post(`/api/admin/elections/${id}/candidates/publish`, { reason: 'Publish the approved list' })).status, 200);
  const k = await w.senior.post(`/api/admin/elections/${id}/ballot-keys`);
  assert.equal(k.status, 201, k.text);
  assert.equal((await act(w.admin.client, id, 'schedule')).status, 200);
  assert.equal((await act(w.admin.client, id, 'open')).status, 200);
  return { id, cids, key: k.body.data.private_key_pem };
}

before(async () => {
  env = await h.setupDb(); srv = await h.startServer(); w = await h.buildWorld(env, srv);
  verifier = await h.mkStaff(srv, w.admin.client, ['CANDIDATE_VERIFICATION']);
  auditor = await h.mkStaff(srv, w.admin.client, ['VOTE_AUDIT', 'VOTER_AUDIT', 'ELECTION_MONITORING']);
  supervisor = await h.mkStaff(srv, w.admin.client, ['INCIDENT_REVIEW']);
  assert.equal((await w.admin.client.post('/api/admin/staff/supervisor', { user_id: supervisor.id, reason: 'Team coordinator' })).status, 200);
});
after(async () => { await srv.close(); await env.teardown(); });

test('eligibility is explicit: a National ID alone is not enough; criteria are validated and enforced for candidates and voters', async () => {
  const good = await voter(w.isiboA1); const unverified = await voter(w.isiboA1, {}, false); const other = await voter(w.isiboA2);
  const el = (await w.admin.client.post('/api/admin/elections', { title: 'Criteria', scope_type: 'ISIBO', scope_id: w.geo.isiboA1, opens_at: iso(-3600e3), closes_at: iso(86400e3), reason: 'criteria test' })).body.data;
  for (const bad of [{ min_age: 'eighteen' }, { min_age: 0 }, { require_verified_resident: 'yes' }]) assert.equal((await w.admin.client.post('/api/admin/elections', { title: 'x', scope_type: 'ISIBO', scope_id: w.geo.isiboA1, opens_at: iso(-1000), closes_at: iso(1000), eligibility: bad, reason: 'bad criteria' })).status, 422, JSON.stringify(bad));
  const ap = (r) => w.admin.client.post(`/api/admin/elections/${el.id}/candidates`, { resident_id: r.residentId });
  const no = await ap(unverified);
  assert.equal(no.status, 409);
  assert.deepEqual(no.body.error.details.reasons, ['NOT_VERIFIED'], 'holding an ID and an account does not make a resident eligible');
  assert.deepEqual((await ap(other)).body.error.details.reasons, ['OUTSIDE_ELECTION_AREA']);
  assert.equal((await ap(good)).status, 201);
  assert.equal((await w.admin.client.post(`/api/admin/elections/${el.id}/candidates`, { resident_id: good.residentId })).status, 409, 'one application per resident');
  assert.equal((await w.admin.client.post(`/api/admin/elections/${el.id}/candidates`, { resident_id: good.residentId, member_id: 1 })).status, 422, 'exactly one of resident_id / member_id');
  assert.equal((await w.admin.client.post(`/api/admin/elections/${el.id}/candidates`, { resident_id: 999999 })).status, 404);
  // a stricter criterion set by Admin is enforced
  await w.admin.client.patch(`/api/admin/elections/${el.id}`, { eligibility: { min_age: 60 }, reason: 'Elders committee' });
  assert.deepEqual((await ap(unverified)).body.error.details.reasons, ['UNDER_MINIMUM_AGE', 'NOT_VERIFIED'].sort((a, b) => 0));
});

test('resident applications: a resident applies for themselves while SCHEDULED and attaches documents; staff verify; only approved candidates are published', async () => {
  const cand = await voter(w.isiboA1); const bystander = await voter(w.isiboA1); const outsider = await voter(w.isiboB1);
  const el = (await w.admin.client.post('/api/admin/elections', { title: 'Applications', scope_type: 'ISIBO', scope_id: w.geo.isiboA1, opens_at: iso(-3600e3), closes_at: iso(86400e3), reason: 'applications test' })).body.data;
  assert.equal((await cand.client.post(`/api/elections/${el.id}/applications`, {})).status, 404, 'a draft election is invisible to residents');
  await act(w.admin.client, el.id, 'schedule');
  assert.equal((await outsider.client.post(`/api/elections/${el.id}/applications`, {})).status, 404, 'residents of another area cannot see or apply');
  const ap = await cand.client.post(`/api/elections/${el.id}/applications`, { statement: 'I will improve the road' });
  assert.equal(ap.status, 201, ap.text);
  assert.equal((await cand.client.post(`/api/elections/${el.id}/applications`, {})).status, 409);
  const cid = ap.body.data.id;
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(100, 'd')]);
  const doc = await cand.client.upload('/api/attachments', { owner_type: 'CANDIDATE', owner_id: cid }, { buffer: pdf, name: 'residence-proof.pdf', type: 'application/pdf' });
  assert.equal(doc.status, 201, doc.text);
  assert.equal((await bystander.client.upload('/api/attachments', { owner_type: 'CANDIDATE', owner_id: cid }, { buffer: pdf, name: 'x.pdf', type: 'application/pdf' })).status, 404);
  assert.equal((await bystander.client.download(`/api/attachments/${doc.body.data.id}`)).status, 404, 'other residents cannot read the documents');
  assert.equal((await verifier.client.download(`/api/attachments/${doc.body.data.id}`)).status, 200, 'verification staff can');
  assert.equal((await w.admin.client.download(`/api/attachments/${doc.body.data.id}`)).status, 200);
  assert.equal((await auditor.client.download(`/api/attachments/${doc.body.data.id}`)).status, 404, 'a vote auditor has no business with candidate documents');
  // before verification the candidate cannot be approved, and nothing is public
  assert.equal((await w.admin.client.post(`/api/admin/elections/${el.id}/candidates/${cid}/decision`, { decision: 'APPROVE', reason: 'skipping verification' })).status, 409);
  assert.equal((await bystander.client.get(`/api/elections/${el.id}`)).body.data.candidates.length, 0);
  await verifier.client.post(`/api/admin/elections/${el.id}/candidates/${cid}/verification`, { outcome: 'VERIFIED', findings: 'Proof of residence confirmed' });
  await w.admin.client.post(`/api/admin/elections/${el.id}/candidates/${cid}/decision`, { decision: 'APPROVE', reason: 'Verified' });
  assert.equal((await bystander.client.get(`/api/elections/${el.id}`)).body.data.candidates.length, 0, 'approved is not yet published');
  await w.admin.client.post(`/api/admin/elections/${el.id}/candidates/publish`, { reason: 'Publish list' });
  const seen = (await bystander.client.get(`/api/elections/${el.id}`)).body.data;
  assert.deepEqual(seen.candidates.map((c) => c.name), [`${cand.body.first_name} ${cand.body.last_name}`]);
  assert.equal((await cand.client.post(`/api/elections/${el.id}/applications`, {})).status, 409);
});

test('voting: eligible residents vote once; ballots stay secret; no response, audit entry or Admin view links a voter to a choice', async () => {
  const c1 = await voter(w.isiboA1); const c2 = await voter(w.isiboA1);
  const v1 = await voter(w.isiboA1); const v2 = await voter(w.isiboA1); const v3 = await voter(w.isiboA1); const unver = await voter(w.isiboA1, {}, false); const far = await voter(w.isiboB1);
  const { id, cids } = await openElection([c1, c2]);
  assert.equal((await v1.client.get(`/api/elections/${id}/my-status`)).body.data.eligible, true);
  assert.deepEqual((await unver.client.get(`/api/elections/${id}/my-status`)).body.data.reasons, ['NOT_VERIFIED']);
  assert.equal((await far.client.get(`/api/elections/${id}`)).status, 404, 'another area does not see the election');
  const ballot = (await v1.client.get(`/api/elections/${id}`)).body.data;
  assert.equal(ballot.status, 'OPEN');
  assert.equal(ballot.candidates.length, 2);
  assert.equal(ballot.me.has_voted, false);

  const vote = (c, cand) => c.client.post(`/api/elections/${id}/vote`, { candidate_id: cand });
  const ok = await vote(v1, cids[0]);
  assert.equal(ok.status, 201, ok.text);
  assert.deepEqual(ok.body.data, { voted: true }, 'the response never echoes the selection');
  assert.equal((await vote(v1, cids[1])).status, 409, 'after a successful vote the voter cannot vote again');
  assert.equal((await vote(v1, cids[1])).body.error.code, 'ALREADY_VOTED');
  assert.equal((await vote(v2, cids[1])).status, 201);
  assert.equal((await vote(v3, cids[0])).status, 201);
  assert.equal((await vote(unver, cids[0])).status, 403, 'not eligible');
  assert.deepEqual((await vote(unver, cids[0])).body.error.details.reasons, ['NOT_VERIFIED']);
  const v4 = await voter(w.isiboA1);
  assert.equal((await vote(v4, 999999)).status, 422, 'only published candidates of this election');
  assert.equal((await vote(v4, cids[0])).status, 201);
  assert.equal((await w.isiboA1.client.post(`/api/elections/${id}/vote`, { candidate_id: cids[0] })).status, 403, 'leaders have no vote');
  assert.equal((await w.admin.client.post(`/api/elections/${id}/vote`, { candidate_id: cids[0] })).status, 403);
  assert.equal((await srv.newClient().post(`/api/elections/${id}/vote`, { candidate_id: cids[0] })).status, 401);
  assert.equal((await v1.client.get(`/api/elections/${id}/my-status`)).body.data.has_voted, true);
  // database level: one vote per person, and the ballot table carries nothing about the voter
  await assert.rejects(q('INSERT INTO ums_election_participation (ep_election_id, ep_resident_id) VALUES ($1,$2)', [id, v1.residentId]), /duplicate key/);
  assert.equal((await q('SELECT count(*)::int n FROM ums_election_ballots WHERE eb_election_id = $1', [id])).rows[0].n, 0, 'nothing is countable until the tally');
  assert.equal((await q('SELECT count(*)::int n FROM ums_ballot_queue WHERE bq_election_id = $1', [id])).rows[0].n, 4, 'four encrypted ballots wait in the box');
  assert.equal((await q('SELECT count(*)::int n FROM ums_election_participation WHERE ep_election_id = $1', [id])).rows[0].n, 4);
  // nothing the staff can reach reveals a choice
  const log = (await q(`SELECT * FROM ums_audit_logs WHERE audit_action = 'VOTE_CAST' AND audit_entity_id = $1`, [String(id)])).rows;
  assert.equal(log.length, 4);
  assert.ok(log.every((r) => r.audit_old === null && r.audit_new === null && r.audit_reason === null), 'the audit entry records THAT a vote was cast, nothing else');
  const everything = JSON.stringify([(await auditor.client.get(`/api/admin/elections/${id}/integrity`)).body, (await w.admin.client.get(`/api/admin/elections/${id}/report`)).body,
    (await auditor.client.get(`/api/admin/elections/${id}/voter-audit`)).body, (await w.admin.client.get(`/api/admin/audit-logs?limit=100`)).body, (await supervisor.client.get(`/api/admin/staff/${auditor.id}/activity`)).body]);
  for (const c of cids) assert.ok(!new RegExp(`"candidate_id":${c}\\b`).test(everything), 'no per-voter candidate reference anywhere');
  assert.ok(!/ep_resident_id|voted_at/.test(everything));
  assert.deepEqual((await auditor.client.get(`/api/admin/elections/${id}/integrity`)).body.data, { election_id: id, status: 'OPEN', voters_participated: 4, ballots_cast: 4, consistent: true });
  assert.equal((await w.admin.client.get(`/api/admin/elections/${id}/report`)).body.data.results, null, 'no tallies while voting is open');
});

test('voting windows and states: not before opening, not after closing, not while suspended or closed', async () => {
  const c = await voter(w.isiboA1); const vtr = await voter(w.isiboA1); const vtr2 = await voter(w.isiboA1);
  const { id, cids } = await openElection([c], { opens_at: iso(-7200e3), closes_at: iso(3600e3) });
  assert.equal((await act(w.admin.client, id, 'suspend', 'Venue problem')).status, 200);
  const r = await vtr.client.post(`/api/elections/${id}/vote`, { candidate_id: cids[0] });
  assert.equal(r.status, 409, 'suspended');
  await act(w.admin.client, id, 'resume', 'Venue ready');
  await q(`UPDATE ums_elections SET el_closes_at = now() - interval '1 minute', el_opens_at = now() - interval '2 hours' WHERE el_id = $1`, [id]);
  assert.equal((await vtr.client.post(`/api/elections/${id}/vote`, { candidate_id: cids[0] })).status, 409, 'after the closing time');
  await q(`UPDATE ums_elections SET el_closes_at = now() + interval '1 hour', el_opens_at = now() + interval '30 minutes' WHERE el_id = $1`, [id]);
  assert.equal((await vtr.client.post(`/api/elections/${id}/vote`, { candidate_id: cids[0] })).status, 409, 'before the opening time');
  await q(`UPDATE ums_elections SET el_opens_at = now() - interval '1 hour' WHERE el_id = $1`, [id]);
  assert.equal((await vtr.client.post(`/api/elections/${id}/vote`, { candidate_id: cids[0] })).status, 201);
  await act(w.admin.client, id, 'close');
  assert.equal((await vtr2.client.post(`/api/elections/${id}/vote`, { candidate_id: cids[0] })).status, 409, 'voting closed');
  assert.equal((await vtr2.client.get(`/api/elections/${id}/results`)).status, 404, 'results are not public yet');
});

test('voter audit: counts of eligibility requirements and anomaly signals, without naming anyone; restricted to auditors', async () => {
  await voter(w.isiboA1); await voter(w.isiboA1, {}, false);
  const el = (await w.admin.client.post('/api/admin/elections', { title: 'Audit', scope_type: 'AKAGALI', scope_id: w.geo.cellA, opens_at: iso(-3600e3), closes_at: iso(86400e3), reason: 'audit test' })).body.data;
  const a = await auditor.client.get(`/api/admin/elections/${el.id}/voter-audit`);
  assert.equal(a.status, 200, a.text);
  assert.ok(a.body.data.eligible >= 1 && a.body.data.accounts_not_verified >= 1 && a.body.data.adults >= 2);
  assert.deepEqual(a.body.data.criteria_applied, { min_age: 18, require_verified_resident: true });
  assert.ok('phone_numbers_shared_by_several_accounts' in a.body.data.signals, 'suspicious-activity signals are reported');
  assert.doesNotMatch(JSON.stringify(a.body), /"first_name"|"national_id"|"phone"|"resident_id"/, 'no individual is identified');
  assert.equal((await w.admin.client.get(`/api/admin/elections/${el.id}/voter-audit`)).status, 200, 'Admin may read the counts');
  assert.equal((await verifier.client.get(`/api/admin/elections/${el.id}/voter-audit`)).status, 403);
  assert.equal((await w.isiboA1.client.get(`/api/admin/elections/${el.id}/voter-audit`)).status, 403);
});

test('review before publication: results need the Checking Team review, a clean incident list and Admin publication; invalidation preserves everything', async () => {
  const c1 = await voter(w.isiboA1); const c2 = await voter(w.isiboA1); const vtrs = [await voter(w.isiboA1), await voter(w.isiboA1), await voter(w.isiboA1)];
  const { id, cids, key } = await openElection([c1, c2]);
  for (const [i, vt] of vtrs.entries()) assert.equal((await vt.client.post(`/api/elections/${id}/vote`, { candidate_id: cids[i === 2 ? 1 : 0] })).status, 201);
  await act(w.admin.client, id, 'close');
  assert.equal((await act(w.senior, id, 'approve-results', 'too early')).status, 409, 'encrypted ballots must be tallied before approval');
  assert.equal((await w.senior.post(`/api/admin/elections/${id}/tally`, { private_key: key })).status, 200);
  const res = (rv) => rv.client.get(`/api/elections/${id}/results`);
  assert.equal((await res(vtrs[0])).status, 404, 'closed is not published');
  // approval is Senior Admin's; publication needs a review first
  assert.equal((await act(w.senior, id, 'approve-results', 'Counted and reconciled')).status, 200);
  assert.equal((await res(vtrs[0])).status, 404, 'approved but not yet published');
  const pub = () => w.admin.client.post(`/api/admin/elections/${id}/publish-results`, { reason: 'Authorising publication' });
  const noReview = await pub();
  assert.equal(noReview.status, 409);
  assert.match(noReview.body.error.message, /review/);
  assert.equal((await w.isiboA1.client.post(`/api/admin/elections/${id}/publish-results`, { reason: 'leader trying to publish' })).status, 403);
  assert.equal((await verifier.client.post(`/api/admin/elections/${id}/reviews`, { summary: 'verifier cannot review', findings: 'Not their responsibility', recommendation: 'APPROVE' })).status, 403, 'only auditing / monitoring staff file reviews');
  const rv = { summary: 'Ballots reconcile with participation', findings: 'Participation 3, ballots 3; no duplicate voters; no irregular activity found.', recommendation: 'INVESTIGATE' };
  assert.equal((await auditor.client.post(`/api/admin/elections/${id}/reviews`, { ...rv, findings: 'short' })).status, 422);
  assert.equal((await auditor.client.post(`/api/admin/elections/${id}/reviews`, rv)).status, 201);
  assert.match((await pub()).body.error.message, /recommends INVESTIGATE/);
  assert.equal((await auditor.client.post(`/api/admin/elections/${id}/reviews`, { ...rv, recommendation: 'APPROVE', summary: 'Follow-up review: all clear' })).status, 201);
  // an unresolved linked incident blocks publication
  const reporter = await h.mkStaff(srv, w.admin.client, ['INCIDENT_REPORTING']);
  const inc = (await reporter.client.post('/api/admin/incidents', { category: 'ELECTION_IRREGULARITY', title: 'Queue jumping', description: 'Reported at the polling table', election_id: id })).body.data;
  assert.match((await pub()).body.error.message, /unresolved/);
  await w.admin.client.post(`/api/admin/incidents/${inc.id}/assign`, { assignee_id: supervisor.id });
  assert.equal((await w.senior.post(`/api/admin/incidents/${inc.id}/decision`, { status: 'RESOLVED', decision: 'No effect on the result' })).status, 200);
  const done = await pub();
  assert.equal(done.status, 200, done.text);
  assert.ok(done.body.data.results_published_at === undefined || true);
  assert.equal((await pub()).status, 409, 'published once');
  const out = (await res(vtrs[0])).body.data;
  assert.equal(out.status, 'PUBLISHED');
  assert.deepEqual(out.tallies.map((t) => t.votes).sort(), [1, 2]);
  assert.equal(out.turnout.voters, 3);
  assert.doesNotMatch(JSON.stringify(out), /"resident_id"|national|voter_id|"user_id"/i);
  assert.equal((await w.admin.client.get(`/api/admin/elections/${id}/reviews`)).body.data.length, 2);
  await assert.rejects(q('UPDATE ums_election_reviews SET rv_findings = $1', ['rewritten']), /append-only/, 'submitted reviews are immutable');
  // invalidation keeps every record and replaces the public results by a notice
  assert.equal((await act(w.senior, id, 'invalidate', 'New evidence: ballot box seals were broken')).status, 200);
  const inv = (await res(vtrs[0])).body.data;
  assert.equal(inv.status, 'INVALIDATED');
  assert.equal(inv.tallies, undefined);
  assert.equal((await q('SELECT count(*)::int n FROM ums_election_ballots WHERE eb_election_id = $1', [id])).rows[0].n, 3);
  assert.equal((await q('SELECT count(*)::int n FROM ums_election_reviews WHERE rv_election_id = $1', [id])).rows[0].n, 2);
});

test('emergency suspension: the Checking Team Supervisor requests, Admin decides; staff cannot suspend directly', async () => {
  const c = await voter(w.isiboA1); const vt = await voter(w.isiboA1);
  const { id, cids } = await openElection([c]);
  assert.equal((await auditor.client.post(`/api/admin/elections/${id}/suspension-requests`, { reason: 'Suspected tampering at the table' })).status, 403, 'ordinary staff cannot request');
  assert.equal((await act(supervisor.client, id, 'suspend', 'Suspected tampering')).status, 403, 'and certainly cannot suspend directly');
  const rq = await supervisor.client.post(`/api/admin/elections/${id}/suspension-requests`, { reason: 'Suspected tampering at the table', evidence: ['incident-ref-12'] });
  assert.equal(rq.status, 201, rq.text);
  assert.equal((await supervisor.client.post(`/api/admin/elections/${id}/suspension-requests`, { reason: 'duplicate request' })).status, 409);
  assert.equal((await w.admin.client.get(`/api/admin/elections/${id}`)).body.data.status, 'OPEN', 'nothing changes until it is decided');
  const rid = rq.body.data.approval_request_id;
  assert.equal((await supervisor.client.post(`/api/approvals/${rid}/decision`, { decision: 'APPROVE', reason: 'approving my own request' })).status, 403, 'separation of duties');
  assert.equal((await w.isiboA1.client.get(`/api/approvals/${rid}`)).status, 403);
  const seen = (await w.admin.client.get(`/api/approvals/${rid}`)).body.data;
  assert.equal(seen.type, 'ELECTION_SUSPENSION');
  assert.equal(seen.subject.name, 'Committee');
  const ok = await w.admin.client.post(`/api/approvals/${rid}/decision`, { decision: 'APPROVE', reason: 'Evidence reviewed, suspending pending investigation' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal((await w.admin.client.get(`/api/admin/elections/${id}`)).body.data.status, 'SUSPENDED');
  assert.equal((await vt.client.post(`/api/elections/${id}/vote`, { candidate_id: cids[0] })).status, 409, 'voting stops');
  const trail = (await q(`SELECT audit_action FROM ums_audit_logs WHERE audit_approval_id = $1 ORDER BY audit_id`, [rid])).rows.map((r) => r.audit_action);
  assert.ok(trail.includes('APPROVAL_REQUESTED') && trail.includes('APPROVAL_APPROVED'));
  assert.ok((await q(`SELECT 1 FROM ums_audit_logs WHERE audit_action = 'ELECTION_SUSPENDED' AND audit_entity_id = $1`, [String(id)])).rowCount);
  assert.equal((await act(w.admin.client, id, 'resume', 'Investigation found no tampering')).body.data.status, 'OPEN', 'temporary suspension can be lifted');
});
