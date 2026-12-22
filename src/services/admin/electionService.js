'use strict';
/**
 * Admin-side election management foundation.
 * Deliberately limited to what has been specified: configuration, candidate review/publication, status control,
 * integrity counts and reports. Eligibility is stored as a document and NOT interpreted (rules are not specified yet).
 *
 * Ballot secrecy: ums_election_participation (who voted) and ums_election_ballots (what was chosen) share no key and
 * no timestamp, and nothing in this module ever joins them. Staff only ever see counts.
 * Invalidating an election changes its status only - no election record is ever deleted or modified.
 */
const { pool } = require('../../db');
const audit = require('../../lib/audit');
const { P, SCOPE } = require('../../lib/authz/permissions');
const { akagaliJurisdiction, isiboJurisdiction } = require('../../lib/authz');
const { conflict, notFound, pageResult, invalid } = require('../../lib/http');

const shape = (r) => ({
  id: r.el_id, title: r.el_title, description: r.el_description,
  scope: { type: r.el_scope_type, id: r.el_scope_id }, opens_at: r.el_opens_at, closes_at: r.el_closes_at,
  eligibility: r.el_eligibility, status: r.el_status, status_reason: r.el_status_reason,
  results_approved_at: r.el_results_approved_at, invalidated_at: r.el_invalidated_at, invalidation_reason: r.el_invalidation_reason,
  created_at: r.el_created_at, updated_at: r.el_updated_at });

async function load(db, id, { lock = false } = {}) {
  const r = (await db.query(`SELECT * FROM ums_elections WHERE el_id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id])).rows[0];
  if (!r) throw notFound('Election not found');
  return r;
}

async function checkScope(db, type, id) {
  const j = type === SCOPE.AKAGALI ? await akagaliJurisdiction(id, db) : await isiboJurisdiction(id, db);
  if (!j) throw notFound(`${type === SCOPE.AKAGALI ? 'Akagali' : 'Isibo'} not found`);
}

async function create(tx, ctx, input) {
  await checkScope(tx, input.scope_type, input.scope_id);
  if (new Date(input.closes_at) <= new Date(input.opens_at)) throw invalid({ closes_at: 'must be after opens_at' });
  const r = (await tx.query(
    `INSERT INTO ums_elections (el_title, el_description, el_scope_type, el_scope_id, el_opens_at, el_closes_at, el_eligibility, el_created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [input.title, input.description ?? null, input.scope_type, input.scope_id, input.opens_at, input.closes_at,
      JSON.stringify(input.eligibility || {}), ctx.actor.userId])).rows[0];
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'ELECTION_CREATED', entityType: 'ELECTION', entityId: r.el_id, reason: input.reason, newValues: shape(r) });
  return shape(r);
}

async function list(f, page) {
  const params = [];
  const where = [];
  if (f.status) { params.push(f.status); where.push(`el_status = $${params.length}`); }
  if (f.scope_type) { params.push(f.scope_type); where.push(`el_scope_type = $${params.length}`); }
  if (f.scope_id !== undefined) { params.push(f.scope_id); where.push(`el_scope_id = $${params.length}`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (await pool.query(`SELECT count(*)::int AS n FROM ums_elections ${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(`SELECT * FROM ums_elections ${w} ORDER BY el_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows.map(shape), total, page);
}

const get = async (id) => shape(await load(pool, id));

/** Configuration can only change before the election is open. */
async function update(tx, ctx, id, { reason, ...changes }) {
  const cur = await load(tx, id, { lock: true });
  if (!['DRAFT', 'SCHEDULED'].includes(cur.el_status)) throw conflict(`An election in status ${cur.el_status} can no longer be reconfigured`);
  const next = {
    title: changes.title ?? cur.el_title, description: changes.description ?? cur.el_description,
    opens_at: changes.opens_at ?? cur.el_opens_at, closes_at: changes.closes_at ?? cur.el_closes_at,
    eligibility: changes.eligibility ?? cur.el_eligibility };
  if (new Date(next.closes_at) <= new Date(next.opens_at)) throw invalid({ closes_at: 'must be after opens_at' });
  const r = (await tx.query(
    `UPDATE ums_elections SET el_title = $2, el_description = $3, el_opens_at = $4, el_closes_at = $5, el_eligibility = $6, el_updated_at = now()
      WHERE el_id = $1 RETURNING *`,
    [id, next.title, next.description, next.opens_at, next.closes_at, JSON.stringify(next.eligibility)])).rows[0];
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'ELECTION_UPDATED', entityType: 'ELECTION', entityId: id, reason, oldValues: shape(cur), newValues: shape(r) });
  return shape(r);
}

/* ------------------------------------------------------------------ status control */
const FLOW = {
  schedule: { from: ['DRAFT'], to: 'SCHEDULED', perm: P.ELECTION_STATUS_MANAGE, action: 'ELECTION_SCHEDULED' },
  open: { from: ['SCHEDULED'], to: 'OPEN', perm: P.ELECTION_STATUS_MANAGE, action: 'ELECTION_OPENED' },
  close: { from: ['OPEN'], to: 'CLOSED', perm: P.ELECTION_STATUS_MANAGE, action: 'ELECTION_CLOSED' },
  suspend: { from: ['SCHEDULED', 'OPEN'], to: 'SUSPENDED', perm: P.ELECTION_STATUS_MANAGE, action: 'ELECTION_SUSPENDED' },
  resume: { from: ['SUSPENDED'], to: null, perm: P.ELECTION_STATUS_MANAGE, action: 'ELECTION_RESUMED' },
  'approve-results': { from: ['CLOSED'], to: 'RESULTS_APPROVED', perm: P.ELECTION_RESULTS_APPROVE, action: 'ELECTION_RESULTS_APPROVED' },
  invalidate: { from: ['OPEN', 'CLOSED', 'RESULTS_APPROVED', 'SUSPENDED'], to: 'INVALIDATED', perm: P.ELECTION_INVALIDATE, action: 'ELECTION_INVALIDATED' },
};
const PERM_OF = Object.fromEntries(Object.entries(FLOW).map(([k, f]) => [k, f.perm]));

async function counts(db, id) {
  const r = (await db.query(
    `SELECT (SELECT count(*)::int FROM ums_election_participation WHERE ep_election_id = $1) AS participants,
            (SELECT count(*)::int FROM ums_election_ballots WHERE eb_election_id = $1) AS ballots`, [id])).rows[0];
  return r;
}

async function transition(tx, ctx, id, name, reason) {
  const flow = FLOW[name];
  const cur = await load(tx, id, { lock: true });
  if (!flow.from.includes(cur.el_status)) throw conflict(`Cannot ${name} an election in status ${cur.el_status}`);
  let to = flow.to;
  if (name === 'resume') to = cur.el_status_before_suspension;
  if (name === 'approve-results') {
    const c = await counts(tx, id);
    if (c.participants !== c.ballots) throw conflict('Results cannot be approved: the number of ballots does not match the number of voters who participated', c);
  }
  const sets = ['el_status = $2', 'el_status_reason = $3', 'el_updated_at = now()'];
  const vals = [id, to, reason];
  if (name === 'suspend') { vals.push(cur.el_status); sets.push(`el_status_before_suspension = $${vals.length}`); }
  if (name === 'resume') sets.push('el_status_before_suspension = NULL');
  if (name === 'approve-results') { vals.push(ctx.actor.userId); sets.push(`el_results_approved_by = $${vals.length}`, 'el_results_approved_at = now()'); }
  if (name === 'invalidate') { vals.push(ctx.actor.userId); sets.push(`el_invalidated_by = $${vals.length}`, 'el_invalidated_at = now()', 'el_invalidation_reason = $3'); }
  const r = (await tx.query(`UPDATE ums_elections SET ${sets.join(', ')} WHERE el_id = $1 RETURNING *`, vals)).rows[0];
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: flow.action, entityType: 'ELECTION', entityId: id, reason,
    oldValues: { status: cur.el_status }, newValues: { status: to } });
  return shape(r);
}

/* ------------------------------------------------------------------ candidates */
const candShape = (r, verifications) => ({
  id: r.ec_id, election_id: r.ec_election_id, member: { id: r.ec_member_id, name: `${r.mbr_firstname} ${r.mbr_lastname}`.trim() },
  statement: r.ec_statement, status: r.ec_status, decision_reason: r.ec_decision_reason, decided_at: r.ec_decided_at,
  published_at: r.ec_published_at, created_at: r.ec_created_at,
  verifications: verifications.map((v) => ({
    id: v.cv_id, outcome: v.cv_outcome, findings: v.cv_findings, evidence: v.cv_evidence, verified_by: v.cv_verified_by, at: v.cv_created_at })) });

const CAND_SQL = `SELECT c.*, m.mbr_firstname, m.mbr_lastname FROM ums_election_candidates c JOIN ums_members m ON m.mbr_member_id = c.ec_member_id`;

async function loadCandidate(db, electionId, candidateId, { lock = false } = {}) {
  const r = (await db.query(`${CAND_SQL} WHERE c.ec_id = $1 AND c.ec_election_id = $2 ${lock ? 'FOR UPDATE OF c' : ''}`, [candidateId, electionId])).rows[0];
  if (!r) throw notFound('Candidate not found');
  return r;
}
const requirePreOpen = (el) => {
  if (!['DRAFT', 'SCHEDULED'].includes(el.el_status)) throw conflict(`Candidates can only be changed while the election is DRAFT or SCHEDULED (it is ${el.el_status})`);
};

async function addCandidate(tx, ctx, electionId, { member_id, statement }) {
  requirePreOpen(await load(tx, electionId, { lock: true }));
  if (!(await tx.query('SELECT 1 FROM ums_members WHERE mbr_member_id = $1', [member_id])).rowCount) throw notFound('Resident not found');
  if ((await tx.query('SELECT 1 FROM ums_election_candidates WHERE ec_election_id = $1 AND ec_member_id = $2', [electionId, member_id])).rowCount) {
    throw conflict('This resident already applied in this election');
  }
  const id = (await tx.query(
    `INSERT INTO ums_election_candidates (ec_election_id, ec_member_id, ec_statement, ec_created_by) VALUES ($1,$2,$3,$4) RETURNING ec_id`,
    [electionId, member_id, statement ?? null, ctx.actor.userId])).rows[0].ec_id;
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'CANDIDATE_APPLICATION_RECORDED', entityType: 'CANDIDATE', entityId: id, newValues: { election_id: electionId, member_id } });
  return candShape(await loadCandidate(tx, electionId, id), []);
}

async function listCandidates(electionId, f, page) {
  await load(pool, electionId);
  const params = [electionId];
  let w = 'c.ec_election_id = $1';
  if (f.status) { params.push(f.status); w += ` AND c.ec_status = $${params.length}`; }
  const total = (await pool.query(`SELECT count(*)::int AS n FROM ums_election_candidates c WHERE ${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(`${CAND_SQL} WHERE ${w} ORDER BY c.ec_id LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  const ids = rows.map((r) => r.ec_id);
  const vers = ids.length ? (await pool.query('SELECT * FROM ums_candidate_verifications WHERE cv_candidate_id = ANY($1::int[]) ORDER BY cv_id', [ids])).rows : [];
  return pageResult(rows.map((r) => candShape(r, vers.filter((x) => x.cv_candidate_id === r.ec_id))), total, page);
}

async function addVerification(tx, ctx, electionId, candidateId, { outcome, findings, evidence }) {
  requirePreOpen(await load(tx, electionId, { lock: true }));
  await loadCandidate(tx, electionId, candidateId, { lock: true });
  const id = (await tx.query(
    `INSERT INTO ums_candidate_verifications (cv_candidate_id, cv_outcome, cv_findings, cv_evidence, cv_verified_by) VALUES ($1,$2,$3,$4,$5) RETURNING cv_id`,
    [candidateId, outcome, findings, JSON.stringify(evidence || []), ctx.actor.userId])).rows[0].cv_id;
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'CANDIDATE_VERIFICATION_SUBMITTED', entityType: 'CANDIDATE', entityId: candidateId, newValues: { verification_id: id, outcome } });
  return { id, outcome };
}

async function decideCandidate(tx, ctx, electionId, candidateId, { decision, reason }) {
  requirePreOpen(await load(tx, electionId, { lock: true }));
  const c = await loadCandidate(tx, electionId, candidateId, { lock: true });
  if (c.ec_published_at) throw conflict('A published candidate can no longer be changed');
  const to = decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
  if (to === 'APPROVED') {
    const last = (await tx.query('SELECT cv_outcome FROM ums_candidate_verifications WHERE cv_candidate_id = $1 ORDER BY cv_id DESC LIMIT 1', [candidateId])).rows[0];
    if (!last || last.cv_outcome !== 'VERIFIED') throw conflict('A candidate can only be approved after a verification report with outcome VERIFIED');
  }
  await tx.query('UPDATE ums_election_candidates SET ec_status = $2, ec_decision_reason = $3, ec_decided_by = $4, ec_decided_at = now() WHERE ec_id = $1',
    [candidateId, to, reason, ctx.actor.userId]);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: to === 'APPROVED' ? 'CANDIDATE_APPROVED' : 'CANDIDATE_REJECTED', entityType: 'CANDIDATE', entityId: candidateId,
    reason, oldValues: { status: c.ec_status }, newValues: { status: to } });
  return { id: candidateId, status: to };
}

async function publishCandidates(tx, ctx, electionId, reason) {
  requirePreOpen(await load(tx, electionId, { lock: true }));
  const r = await tx.query(
    `UPDATE ums_election_candidates SET ec_published_at = now(), ec_published_by = $2
      WHERE ec_election_id = $1 AND ec_status = 'APPROVED' AND ec_published_at IS NULL RETURNING ec_id`, [electionId, ctx.actor.userId]);
  if (!r.rowCount) throw conflict('There are no approved, unpublished candidates to publish');
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'CANDIDATES_PUBLISHED', entityType: 'ELECTION', entityId: electionId, reason,
    newValues: { candidate_ids: r.rows.map((x) => x.ec_id) } });
  return { published: r.rowCount };
}

/* ------------------------------------------------------------------ integrity and reports (aggregate counts only) */
async function integrity(id) {
  const el = await load(pool, id);
  const c = await counts(pool, id);
  return { election_id: id, status: el.el_status, voters_participated: c.participants, ballots_cast: c.ballots, consistent: c.participants === c.ballots };
}

async function report(id) {
  const el = await load(pool, id);
  const c = await counts(pool, id);
  const cand = (await pool.query(
    `SELECT ec_status, count(*)::int AS n, count(ec_published_at)::int AS published FROM ums_election_candidates WHERE ec_election_id = $1 GROUP BY ec_status`, [id])).rows;
  const inc = (await pool.query(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE inc_status NOT IN ('RESOLVED','CLOSED'))::int AS open FROM ums_incidents WHERE inc_election_id = $1`, [id])).rows[0];
  const out = {
    election: shape(el),
    candidates: Object.fromEntries(cand.map((x) => [x.ec_status, { count: x.n, published: x.published }])),
    participation: { voters_participated: c.participants, ballots_cast: c.ballots, consistent: c.participants === c.ballots },
    incidents: inc };
  // per-candidate tallies are only released once voting has ended; they carry no voter identity
  if (['CLOSED', 'RESULTS_APPROVED', 'INVALIDATED'].includes(el.el_status)) {
    const t = (await pool.query(
      `SELECT c.ec_id, m.mbr_firstname, m.mbr_lastname, count(b.eb_id)::int AS votes
         FROM ums_election_candidates c JOIN ums_members m ON m.mbr_member_id = c.ec_member_id
         LEFT JOIN ums_election_ballots b ON b.eb_candidate_id = c.ec_id AND b.eb_election_id = c.ec_election_id
        WHERE c.ec_election_id = $1 AND c.ec_status = 'APPROVED' GROUP BY c.ec_id, m.mbr_firstname, m.mbr_lastname ORDER BY votes DESC, c.ec_id`, [id])).rows;
    out.results = { trusted: el.el_status !== 'INVALIDATED', tallies: t.map((x) => ({ candidate_id: x.ec_id, name: `${x.mbr_firstname} ${x.mbr_lastname}`.trim(), votes: x.votes })) };
  } else out.results = null;
  return out;
}

module.exports = { create, list, get, update, transition, PERM_OF, FLOW, addCandidate, listCandidates, addVerification, decideCandidate, publishCandidates, integrity, report };
