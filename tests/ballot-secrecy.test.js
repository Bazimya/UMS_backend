'use strict';
/**
 * Ballot secrecy. These tests attack the stored data the way a database reader would (joins on xmin / ctid / order / time) and must
 * FAIL to recover a voter's choice. A baseline test proves that attack works against a naive design, so the assertions are meaningful.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let env; let srv; let w; let verifier;
const q = (s, p) => env.db.pool.query(s, p);
const iso = (ms) => new Date(Date.now() + ms).toISOString();

async function voter(leader = w.isiboA1) {
  const body = h.adultBody(); const head = await h.registerHead(leader.client, body); const acc = await h.activate(srv, head.code, body);
  assert.equal((await leader.client.post(`/api/residents/${head.residentId}/verify`, { status: 'VERIFIED', note: 'checked in person' })).status, 200);
  return { ...head, ...acc };
}
/** An Isibo-A1 election with `n` published candidates, keys created, scheduled and open. */
async function openElection(n = 3, { keys = true } = {}) {
  const el = (await w.admin.client.post('/api/admin/elections', { title: 'Secrecy', scope_type: 'ISIBO', scope_id: w.geo.isiboA1, opens_at: iso(-3600e3), closes_at: iso(86400e3), reason: 'secrecy test' })).body.data;
  const cids = [];
  for (let i = 0; i < n; i += 1) {
    const c = await voter();
    const a = (await w.admin.client.post(`/api/admin/elections/${el.id}/candidates`, { resident_id: c.residentId })).body.data.id;
    await verifier.client.post(`/api/admin/elections/${el.id}/candidates/${a}/verification`, { outcome: 'VERIFIED', findings: 'documents verified' });
    await w.admin.client.post(`/api/admin/elections/${el.id}/candidates/${a}/decision`, { decision: 'APPROVE', reason: 'verified candidate' });
    cids.push(a);
  }
  await w.admin.client.post(`/api/admin/elections/${el.id}/candidates/publish`, { reason: 'publish list' });
  let key = null;
  if (keys) { const k = await w.senior.post(`/api/admin/elections/${el.id}/ballot-keys`); assert.equal(k.status, 201, k.text); key = k.body.data.private_key_pem; }
  await w.admin.client.post(`/api/admin/elections/${el.id}/schedule`, { reason: 'calendar' });
  await w.admin.client.post(`/api/admin/elections/${el.id}/open`, { reason: 'calendar' });
  return { id: el.id, cids, key };
}
const close = (id) => w.admin.client.post(`/api/admin/elections/${id}/close`, { reason: 'voting period over' });
const tally = (id, key, c = w.senior) => c.post(`/api/admin/elections/${id}/tally`, { private_key: key });

before(async () => {
  env = await h.setupDb(); srv = await h.startServer(); w = await h.buildWorld(env, srv);
  verifier = await h.mkStaff(srv, w.admin.client, ['CANDIDATE_VERIFICATION']);
});
after(async () => { await srv.close(); await env.teardown(); });

test('BASELINE: the old design (participation and ballot written in one transaction) is trivially de-anonymised by xmin', async () => {
  // This mimics migration 006 behaviour on throw-away tables, to show what the attack looked like and that the test method works.
  await q('CREATE TEMP TABLE naive_participation (voter int)');
  await q('CREATE TEMP TABLE naive_ballots (candidate int)');
  const choices = [1, 2, 2, 3, 1];
  for (const [i, c] of choices.entries()) {
    await q('BEGIN'); await q('INSERT INTO naive_participation VALUES ($1)', [i]); await q('INSERT INTO naive_ballots VALUES ($1)', [c]); await q('COMMIT');
  }
  const pairs = (await q('SELECT p.voter, b.candidate FROM naive_participation p JOIN naive_ballots b ON b.xmin = p.xmin ORDER BY p.voter')).rows;
  assert.deepEqual(pairs.map((r) => r.candidate), choices, 'every voter\'s choice is recovered - this is the leak that was fixed');
});

test('before the tally: no countable ballot and no plaintext choice exists anywhere; the box holds randomised ciphertext only', async () => {
  const { id, cids } = await openElection(3);
  const voters = []; for (let i = 0; i < 9; i += 1) voters.push(await voter());
  for (const [i, v] of voters.entries()) assert.equal((await v.client.post(`/api/elections/${id}/vote`, { candidate_id: cids[i % 3] })).status, 201);
  assert.equal((await q('SELECT count(*)::int n FROM ums_election_ballots WHERE eb_election_id = $1', [id])).rows[0].n, 0, 'nothing countable yet');
  const box = (await q('SELECT bq_id, bq_ciphertext FROM ums_ballot_queue WHERE bq_election_id = $1', [id])).rows;
  assert.equal(box.length, 9);
  assert.equal(new Set(box.map((r) => r.bq_ciphertext.toString('hex'))).size, 9, 'three voters chose the same candidate but all ciphertexts differ (randomised encryption)');
  assert.equal(new Set(box.map((r) => r.bq_ciphertext.length)).size, 1, 'ciphertext length reveals nothing');
  const cols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'ums_ballot_queue' AND table_schema = current_schema() ORDER BY 1`)).rows.map((r) => r.column_name);
  assert.deepEqual(cols, ['bq_ciphertext', 'bq_election_id', 'bq_id'], 'no voter, no time, no sequence');
  // no table or log that exists before the tally contains a candidate choice next to a voter
  const audit = (await q(`SELECT * FROM ums_audit_logs WHERE audit_action = 'VOTE_CAST' AND audit_entity_id = $1`, [String(id)])).rows;
  assert.equal(audit.length, 9);
  assert.ok(audit.every((r) => r.audit_old === null && r.audit_new === null && r.audit_reason === null && r.audit_ip === null && r.audit_incident_id === null && r.audit_approval_id === null));
  assert.equal((await q('SELECT count(*)::int n FROM ums_election_participation WHERE ep_election_id = $1', [id])).rows[0].n, 9);
  // the box rows cannot be edited
  await assert.rejects(q('UPDATE ums_ballot_queue SET bq_ciphertext = bq_ciphertext'), /append-only/);
  // aggregate checks still work while ballots are sealed
  assert.deepEqual((await w.admin.client.get(`/api/admin/elections/${id}/integrity`)).body.data, { election_id: id, status: 'OPEN', voters_participated: 9, ballots_cast: 9, consistent: true });
});

test('participation records only THAT a person voted: the time is coarsened to the day by the database itself', async () => {
  const { id, cids } = await openElection(2);
  const v = await voter();
  await v.client.post(`/api/elections/${id}/vote`, { candidate_id: cids[0] });
  const p = (await q('SELECT ep_voted_at FROM ums_election_participation WHERE ep_election_id = $1', [id])).rows;
  assert.equal(p.length, 1);

  const exact = (await q(`SELECT (ep_voted_at = date_trunc('day', ep_voted_at)) AS coarse FROM ums_election_participation WHERE ep_election_id = $1`, [id])).rows[0].coarse;
  assert.equal(exact, true);
  // even a direct insert with an exact time is coarsened by the trigger
  const m = await voter();
  await q('INSERT INTO ums_election_participation (ep_election_id, ep_resident_id, ep_voted_at) VALUES ($1,$2, now())', [id, m.residentId]);
  assert.equal((await q(`SELECT bool_and(ep_voted_at = date_trunc('day', ep_voted_at)) AS ok FROM ums_election_participation WHERE ep_election_id = $1`, [id])).rows[0].ok, true);
});

test('after the tally: the old xmin join recovers nothing, ballots share one transaction that belongs to no voter, order is shuffled', async () => {
  const { id, cids, key } = await openElection(3);
  const voters = []; for (let i = 0; i < 12; i += 1) voters.push(await voter());
  const choice = (i) => cids[i % 3];
  for (const [i, v] of voters.entries()) assert.equal((await v.client.post(`/api/elections/${id}/vote`, { candidate_id: choice(i) })).status, 201);
  assert.equal((await close(id)).status, 200);
  const t = await tally(id, key);
  assert.equal(t.status, 200, t.text);
  assert.equal(t.body.data.ballots_tallied, 12);
  assert.equal((await q('SELECT count(*)::int n FROM ums_ballot_queue WHERE bq_election_id = $1', [id])).rows[0].n, 0, 'the box is emptied');

  // 1. the attack that worked before
  const joined = (await q('SELECT count(*)::int n FROM ums_election_participation p JOIN ums_election_ballots b ON b.xmin = p.xmin WHERE p.ep_election_id = $1', [id])).rows[0].n;
  assert.equal(joined, 0, 'no ballot shares a transaction id with any participation row');
  const ballotTx = (await q('SELECT DISTINCT xmin::text AS tx FROM ums_election_ballots WHERE eb_election_id = $1', [id])).rows;
  assert.equal(ballotTx.length, 1, 'all ballots were written by ONE transaction: the transaction id identifies no voter');
  const voterTx = (await q('SELECT DISTINCT xmin::text AS tx FROM ums_election_participation WHERE ep_election_id = $1', [id])).rows.map((r) => r.tx);
  assert.equal(voterTx.length, 12, 'every voter has their own transaction');
  assert.ok(!voterTx.includes(ballotTx[0].tx));

  // 2. arrival order: pair the i-th participation row with the i-th ballot row in physical order
  const part = (await q('SELECT ep_resident_id AS who FROM ums_election_participation WHERE ep_election_id = $1 ORDER BY ctid', [id])).rows;
  const ball = (await q('SELECT eb_candidate_id AS c FROM ums_election_ballots WHERE eb_election_id = $1 ORDER BY ctid', [id])).rows;
  assert.equal(part.length, 12); assert.equal(ball.length, 12);
  const idx = (who) => voters.findIndex((v) => v.residentId === who);
  const hits = part.filter((p, i) => choice(idx(p.who)) === ball[i].c).length;
  assert.ok(hits < 12, `positional pairing must not recover every choice (matched ${hits}/12; chance level is 4)`);

  // 3. nothing else on a ballot row can be used to link it
  const cols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'ums_election_ballots' AND table_schema = current_schema() ORDER BY 1`)).rows.map((r) => r.column_name);
  assert.deepEqual(cols, ['eb_candidate_id', 'eb_election_id', 'eb_id'], 'no voter reference, no timestamp, no counter');
  const fks = (await q(`SELECT confrelid::regclass::text AS t FROM pg_constraint WHERE conrelid = 'ums_election_ballots'::regclass AND contype = 'f'`)).rows.map((r) => r.t);
  assert.deepEqual(fks.sort(), ['ums_election_candidates'], 'the only relationship of a ballot is to its candidate');

  // 4. it is the voter-side tables that must be unreadable for choices: participation has no candidate column
  const pcols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'ums_election_participation' AND table_schema = current_schema() ORDER BY 1`)).rows.map((r) => r.column_name);
  assert.ok(!pcols.some((c) => /candidate|ballot|choice/.test(c)));
});

test('verifiable aggregate results: counts reconcile, per-candidate totals are right, the ballot set has a fingerprint', async () => {
  const { id, cids, key } = await openElection(3);
  const voters = []; for (let i = 0; i < 9; i += 1) voters.push(await voter());
  const picks = [0, 0, 0, 0, 1, 1, 1, 2, 2];
  for (const [i, v] of voters.entries()) await v.client.post(`/api/elections/${id}/vote`, { candidate_id: cids[picks[i]] });
  assert.equal((await w.admin.client.get(`/api/admin/elections/${id}/tally-status`)).body.data.queued_encrypted_ballots, 9);
  assert.equal((await w.admin.client.get(`/api/admin/elections/${id}/report`)).body.data.results, null, 'no totals while voting is open');
  await close(id);
  assert.equal((await w.admin.client.get(`/api/admin/elections/${id}/report`)).body.data.results.tally_complete, false, 'closed but not yet counted');
  assert.equal((await tally(id, key)).status, 200);
  const rep = (await w.admin.client.get(`/api/admin/elections/${id}/report`)).body.data;
  assert.equal(rep.results.tally_complete, true);
  assert.deepEqual(rep.results.tallies.map((x) => x.votes).sort(), [2, 3, 4]);
  assert.equal(rep.results.tallies.reduce((a, x) => a + x.votes, 0), rep.participation.voters_participated, 'sum of candidate totals = number of voters');
  const st = (await w.admin.client.get(`/api/admin/elections/${id}/tally-status`)).body.data;
  const rows = (await q('SELECT eb_id::text AS id, eb_candidate_id AS c FROM ums_election_ballots WHERE eb_election_id = $1 ORDER BY eb_id', [id])).rows;
  const sha = require('crypto').createHash('sha256').update(rows.map((r) => `${r.id}:${r.c}`).join('\n')).digest('hex');
  assert.equal(st.ballots_sha256, sha, 'the published fingerprint can be recomputed independently');
  assert.equal(st.queued_encrypted_ballots, 0);
  assert.equal((await w.admin.client.get(`/api/admin/elections/${id}/integrity`)).body.data.consistent, true);
  assert.equal((await w.senior.post(`/api/admin/elections/${id}/approve-results`, { reason: 'Counted and reconciled' })).status, 200);
});

test('duplicate voting is still impossible, with or without the box; voting needs keys', async () => {
  const { id, cids } = await openElection(2);
  const v = await voter();
  assert.equal((await v.client.post(`/api/elections/${id}/vote`, { candidate_id: cids[0] })).status, 201);
  assert.equal((await v.client.post(`/api/elections/${id}/vote`, { candidate_id: cids[1] })).status, 409);
  assert.equal((await q('SELECT count(*)::int n FROM ums_ballot_queue WHERE bq_election_id = $1', [id])).rows[0].n, 1, 'the refused attempt queued nothing (the whole transaction rolled back)');
  const nokey = await openElection(1, { keys: false });
  const v2 = await voter();
  const r = await v2.client.post(`/api/elections/${nokey.id}/vote`, { candidate_id: nokey.cids[0] });
  assert.equal(r.status, 409);
  assert.match(r.body.error.message, /ballot keys/);
  assert.equal((await q('SELECT count(*)::int n FROM ums_election_participation WHERE ep_election_id = $1', [nokey.id])).rows[0].n, 0);
});

test('key ceremony: Senior Admin only, once, before voting; the server keeps only the public key', async () => {
  const el = (await w.admin.client.post('/api/admin/elections', { title: 'Keys', scope_type: 'ISIBO', scope_id: w.geo.isiboA1, opens_at: iso(-1000), closes_at: iso(86400e3), reason: 'key test' })).body.data;
  assert.equal((await w.admin.client.post(`/api/admin/elections/${el.id}/ballot-keys`)).status, 403, 'Admin cannot hold the key');
  assert.equal((await w.isiboA1.client.post(`/api/admin/elections/${el.id}/ballot-keys`)).status, 403);
  const k = await w.senior.post(`/api/admin/elections/${el.id}/ballot-keys`);
  assert.equal(k.status, 201);
  assert.match(k.body.data.private_key_pem, /BEGIN PRIVATE KEY/);
  assert.equal((await w.senior.post(`/api/admin/elections/${el.id}/ballot-keys`)).status, 409, 'cannot be replaced');
  // nothing private is stored or logged anywhere
  const dump = JSON.stringify([(await q('SELECT * FROM ums_elections WHERE el_id = $1', [el.id])).rows, (await q('SELECT * FROM ums_audit_logs')).rows]);
  assert.doesNotMatch(dump, /PRIVATE KEY/);
  assert.match((await q('SELECT el_ballot_public_key FROM ums_elections WHERE el_id = $1', [el.id])).rows[0].el_ballot_public_key, /BEGIN PUBLIC KEY/);
  const audit = (await q(`SELECT audit_new FROM ums_audit_logs WHERE audit_action = 'ELECTION_BALLOT_KEY_CREATED' AND audit_entity_id = $1`, [String(el.id)])).rows[0];
  assert.deepEqual(Object.keys(audit.audit_new).sort(), ['bits', 'fingerprint']);
  await w.admin.client.post(`/api/admin/elections/${el.id}/schedule`, { reason: 'calendar' });
  await w.admin.client.post(`/api/admin/elections/${el.id}/open`, { reason: 'calendar' });
  const other = (await w.admin.client.post('/api/admin/elections', { title: 'Late', scope_type: 'ISIBO', scope_id: w.geo.isiboA1, opens_at: iso(-1000), closes_at: iso(86400e3), reason: 'late key test' })).body.data;
  await w.admin.client.post(`/api/admin/elections/${other.id}/schedule`, { reason: 'calendar' }); await w.admin.client.post(`/api/admin/elections/${other.id}/open`, { reason: 'calendar' });
  assert.equal((await w.senior.post(`/api/admin/elections/${other.id}/ballot-keys`)).status, 409, 'keys must exist before voting opens');
});

test('tally safety: right key only, Senior Admin only, closed elections only, all-or-nothing, once', async () => {
  const a = await openElection(2); const b = await openElection(2);
  const voters = []; for (let i = 0; i < 4; i += 1) voters.push(await voter());
  for (const [i, v] of voters.entries()) await v.client.post(`/api/elections/${a.id}/vote`, { candidate_id: a.cids[i % 2] });
  assert.equal((await tally(a.id, a.key)).status, 409, 'not while voting is open');
  await close(a.id);
  assert.equal((await tally(a.id, a.key, w.admin.client)).status, 403, 'Admin cannot tally');
  assert.equal((await tally(a.id, b.key)).status, 422, 'the key of another election is refused');
  assert.equal((await tally(a.id, 'x'.repeat(200))).status, 422, 'garbage is refused');
  assert.equal((await q('SELECT count(*)::int n FROM ums_ballot_queue WHERE bq_election_id = $1', [a.id])).rows[0].n, 4, 'failed attempts change nothing');
  // tampering: a ballot removed from the box is detected and nothing is counted
  await q('DELETE FROM ums_ballot_queue WHERE bq_id = (SELECT bq_id FROM ums_ballot_queue WHERE bq_election_id = $1 LIMIT 1)', [a.id]);
  const bad = await tally(a.id, a.key);
  assert.equal(bad.status, 409);
  assert.equal(bad.body.error.code, 'TALLY_ABORTED');
  assert.equal((await q('SELECT count(*)::int n FROM ums_election_ballots WHERE eb_election_id = $1', [a.id])).rows[0].n, 0, 'nothing was counted');
  assert.equal((await q('SELECT count(*)::int n FROM ums_ballot_queue WHERE bq_election_id = $1', [a.id])).rows[0].n, 3);
  assert.equal((await w.admin.client.get(`/api/admin/elections/${a.id}/integrity`)).body.data.consistent, false, 'and the integrity audit shows the missing ballot');
  // a clean election tallies once
  const v = await voter(); await v.client.post(`/api/elections/${b.id}/vote`, { candidate_id: b.cids[0] });
  await close(b.id);
  assert.equal((await tally(b.id, b.key)).status, 200);
  assert.equal((await tally(b.id, b.key)).status, 409, 'once');
  assert.ok((await q(`SELECT 1 FROM ums_audit_logs WHERE audit_action = 'ELECTION_TALLIED' AND audit_entity_id = $1`, [String(b.id)])).rowCount);
  assert.doesNotMatch(JSON.stringify((await q(`SELECT * FROM ums_audit_logs WHERE audit_action = 'ELECTION_TALLIED'`)).rows), /PRIVATE KEY|private_key/);
});
