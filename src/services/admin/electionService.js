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
const { AppError, conflict, forbidden, notFound, pageResult, invalid } = require('../../lib/http');
const eligibility = require('../community/eligibilityService');
const settings = require('../community/settingsService');
const attachments = require('../community/attachmentService');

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
  eligibility.validateCriteria(input.eligibility);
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
  eligibility.validateCriteria(changes.eligibility);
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
            (SELECT count(*)::int FROM ums_election_ballots WHERE eb_election_id = $1) AS ballots,
            (SELECT count(*)::int FROM ums_ballot_queue WHERE bq_election_id = $1) AS queued`, [id])).rows[0];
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
    if (c.queued > 0) throw conflict('Results cannot be approved: the encrypted ballots have not been tallied yet', { queued: c.queued });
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
  id: r.ec_id, election_id: r.ec_election_id, member: { id: r.ec_member_id ?? r.ec_resident_id, name: `${r.first_name} ${r.last_name}`.trim() }, resident_id: r.ec_resident_id,
  statement: r.ec_statement, status: r.ec_status, decision_reason: r.ec_decision_reason, decided_at: r.ec_decided_at,
  published_at: r.ec_published_at, created_at: r.ec_created_at,
  verifications: verifications.map((v) => ({
    id: v.cv_id, outcome: v.cv_outcome, findings: v.cv_findings, evidence: v.cv_evidence, verified_by: v.cv_verified_by, at: v.cv_created_at })) });

const CAND_SQL = `SELECT c.*, COALESCE(m.mbr_firstname, rs.res_first_name) AS first_name, COALESCE(m.mbr_lastname, rs.res_last_name) AS last_name
  FROM ums_election_candidates c LEFT JOIN ums_members m ON m.mbr_member_id = c.ec_member_id LEFT JOIN ums_residents rs ON rs.res_id = c.ec_resident_id`;

async function loadCandidate(db, electionId, candidateId, { lock = false } = {}) {
  const r = (await db.query(`${CAND_SQL} WHERE c.ec_id = $1 AND c.ec_election_id = $2 ${lock ? 'FOR UPDATE OF c' : ''}`, [candidateId, electionId])).rows[0];
  if (!r) throw notFound('Candidate not found');
  return r;
}
const requirePreOpen = (el) => {
  if (!['DRAFT', 'SCHEDULED'].includes(el.el_status)) throw conflict(`Candidates can only be changed while the election is DRAFT or SCHEDULED (it is ${el.el_status})`);
};

/** Resident row (with household location) for eligibility checks. */
async function residentFor(db, id) {
  return (await db.query(
    `SELECT r.*, h.hh_status, h.hh_isibo_code, v.cell_code FROM ums_residents r JOIN ums_households h ON h.hh_id = r.res_household_id
       JOIN ums_isibo i ON i.isibo_code = h.hh_isibo_code JOIN ums_village v ON v.village_code = i.isibo_village_code WHERE r.res_id = $1`, [id])).rows[0];
}

/** Admin records an application on behalf of a resident (new registry) or of a legacy member; the resident must meet the election's criteria. */
async function addCandidate(tx, ctx, electionId, { member_id: memberId, resident_id: residentId, statement }) {
  if ((memberId === undefined) === (residentId === undefined)) throw invalid({ resident_id: 'give exactly one of resident_id or member_id' });
  const el = await load(tx, electionId, { lock: true });
  requirePreOpen(el);
  if (residentId !== undefined) return insertResidentCandidate(tx, ctx, el, residentId, statement, ctx.actor.userId);
  if (!(await tx.query('SELECT 1 FROM ums_members WHERE mbr_member_id = $1', [memberId])).rowCount) throw notFound('Resident not found');
  if ((await tx.query('SELECT 1 FROM ums_election_candidates WHERE ec_election_id = $1 AND ec_member_id = $2', [electionId, memberId])).rowCount) throw conflict('This resident already applied in this election');
  const id = (await tx.query(
    `INSERT INTO ums_election_candidates (ec_election_id, ec_member_id, ec_statement, ec_created_by) VALUES ($1,$2,$3,$4) RETURNING ec_id`,
    [electionId, memberId, statement ?? null, ctx.actor.userId])).rows[0].ec_id;
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'CANDIDATE_APPLICATION_RECORDED', entityType: 'CANDIDATE', entityId: id, newValues: { election_id: electionId, member_id: memberId } });
  return candShape(await loadCandidate(tx, electionId, id), []);
}

async function insertResidentCandidate(tx, ctx, el, residentId, statement, createdBy) {
  const r = await residentFor(tx, residentId);
  if (!r) throw notFound('Resident not found');
  const adultAge = await settings.get(tx, 'adult_age_years');
  const ev = eligibility.evaluate(el, r, adultAge);
  if (!ev.eligible) throw new AppError(409, 'NOT_ELIGIBLE', 'This resident does not meet the eligibility criteria of this election', { reasons: ev.reasons });
  if ((await tx.query('SELECT 1 FROM ums_election_candidates WHERE ec_election_id = $1 AND ec_resident_id = $2', [el.el_id, residentId])).rowCount) throw conflict('This resident already applied in this election');
  const id = (await tx.query(
    `INSERT INTO ums_election_candidates (ec_election_id, ec_resident_id, ec_statement, ec_created_by) VALUES ($1,$2,$3,$4) RETURNING ec_id`, [el.el_id, residentId, statement ?? null, createdBy])).rows[0].ec_id;
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'CANDIDATE_APPLICATION_RECORDED', entityType: 'CANDIDATE', entityId: id, newValues: { election_id: el.el_id, resident_id: residentId, self_applied: createdBy === r.res_user_id } });
  return candShape(await loadCandidate(tx, el.el_id, id), []);
}

/** A resident applies for themselves while the election is SCHEDULED; documents are attached afterwards (owner CANDIDATE). */
async function apply(tx, ctx, electionId, { statement }) {
  const own = (await tx.query('SELECT res_id FROM ums_residents WHERE res_user_id = $1', [ctx.actor.userId])).rows[0];
  if (!own) throw forbidden('Only residents with an account can apply');
  const el = await load(tx, electionId, { lock: true });
  if (el.el_status !== 'SCHEDULED') throw conflict('Applications are open only while the election is scheduled');
  return insertResidentCandidate(tx, ctx, el, own.res_id, statement, ctx.actor.userId);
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
  return { election_id: id, status: el.el_status, voters_participated: c.participants, ballots_cast: c.ballots + c.queued, consistent: c.participants === c.ballots + c.queued };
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
    participation: { voters_participated: c.participants, ballots_cast: c.ballots + c.queued, consistent: c.participants === c.ballots + c.queued },
    incidents: inc };
  // per-candidate tallies are only released once voting has ended; they carry no voter identity
  if (['CLOSED', 'RESULTS_APPROVED', 'INVALIDATED'].includes(el.el_status)) {
    const t = (await pool.query(
      `SELECT c.ec_id, COALESCE(m.mbr_firstname, rs.res_first_name) AS mbr_firstname, COALESCE(m.mbr_lastname, rs.res_last_name) AS mbr_lastname, count(b.eb_id)::int AS votes
         FROM ums_election_candidates c LEFT JOIN ums_members m ON m.mbr_member_id = c.ec_member_id LEFT JOIN ums_residents rs ON rs.res_id = c.ec_resident_id
         LEFT JOIN ums_election_ballots b ON b.eb_candidate_id = c.ec_id AND b.eb_election_id = c.ec_election_id
        WHERE c.ec_election_id = $1 AND c.ec_status = 'APPROVED' GROUP BY c.ec_id, m.mbr_firstname, m.mbr_lastname, rs.res_first_name, rs.res_last_name ORDER BY votes DESC, c.ec_id`, [id])).rows;
    out.results = { trusted: el.el_status !== 'INVALIDATED', tally_complete: c.queued === 0, tallies: t.map((x) => ({ candidate_id: x.ec_id, name: `${x.mbr_firstname} ${x.mbr_lastname}`.trim(), votes: x.votes })) };
  } else out.results = null;
  return out;
}

/* ------------------------------------------------------------------ Checking Team review and publication */
const REVIEW_STATUSES = ['CLOSED', 'RESULTS_APPROVED'];

async function addReview(tx, ctx, electionId, { summary, findings, recommendation }) {
  const el = await load(tx, electionId, { lock: true });
  if (!REVIEW_STATUSES.includes(el.el_status)) throw conflict(`A review can be filed once voting has closed (the election is ${el.el_status})`);
  const id = (await tx.query(
    `INSERT INTO ums_election_reviews (rv_election_id, rv_author_id, rv_summary, rv_findings, rv_recommendation, rv_status, rv_submitted_at) VALUES ($1,$2,$3,$4,$5,'SUBMITTED', now()) RETURNING rv_id`,
    [electionId, ctx.actor.userId, summary, findings, recommendation])).rows[0].rv_id;
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'ELECTION_REVIEW_SUBMITTED', entityType: 'ELECTION', entityId: electionId, newValues: { review_id: id, recommendation } });
  return { id, recommendation };
}

async function listReviews(id) {
  await load(pool, id);
  const rows = (await pool.query(
    `SELECT rv.*, trim(p.ap_first_name || ' ' || p.ap_last_name) AS author_name FROM ums_election_reviews rv JOIN ums_account_profiles p ON p.ap_user_id = rv.rv_author_id WHERE rv.rv_election_id = $1 ORDER BY rv.rv_id`, [id])).rows;
  return rows.map((r) => ({ id: r.rv_id, author: { user_id: r.rv_author_id, name: r.author_name }, summary: r.rv_summary, findings: r.rv_findings, recommendation: r.rv_recommendation, submitted_at: r.rv_submitted_at }));
}

/**
 * Official publication of approved results (Admin). Required first: results approved by Senior Admin, a submitted Checking Team
 * review whose latest recommendation is APPROVE, no unresolved incident linked to the election, and consistent ballot counts.
 */
async function publishResults(tx, ctx, id, reason) {
  const el = await load(tx, id, { lock: true });
  if (el.el_status !== 'RESULTS_APPROVED') throw conflict('Results can only be published after Senior Admin approved them');
  if (el.el_results_published_at) throw conflict('The results are already published');
  const last = (await tx.query('SELECT rv_recommendation FROM ums_election_reviews WHERE rv_election_id = $1 ORDER BY rv_id DESC LIMIT 1', [id])).rows[0];
  if (!last) throw conflict('Results cannot be published before the Checking Team has submitted its review');
  if (last.rv_recommendation !== 'APPROVE') throw conflict(`The latest Checking Team review recommends ${last.rv_recommendation}, not publication`);
  const open = (await tx.query(`SELECT count(*)::int n FROM ums_incidents WHERE inc_election_id = $1 AND inc_status NOT IN ('RESOLVED','CLOSED')`, [id])).rows[0].n;
  if (open) throw conflict(`${open} incident(s) linked to this election are still unresolved`);
  const c = await counts(tx, id);
  if (c.participants !== c.ballots) throw conflict('The ballot count does not match the number of voters who participated');
  await tx.query('UPDATE ums_elections SET el_results_published_at = now(), el_results_published_by = $2, el_updated_at = now() WHERE el_id = $1', [id, ctx.actor.userId]);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'ELECTION_RESULTS_PUBLISHED', entityType: 'ELECTION', entityId: id, reason });
  return shape((await load(tx, id)));
}

/**
 * Voter-account audit (counts only): how many residents of the election area meet each requirement, and simple anomaly signals.
 * No individual is named and no vote choice is involved.
 */
async function voterAudit(id) {
  const el = await load(pool, id);
  const adultAge = await settings.get(pool, 'adult_age_years');
  const { minAge, requireVerified } = eligibility.resolve(el.el_eligibility, adultAge);
  const col = el.el_scope_type === 'ISIBO' ? 'h.hh_isibo_code' : 'v.cell_code';
  const base = `FROM ums_residents r JOIN ums_households h ON h.hh_id = r.res_household_id JOIN ums_isibo i ON i.isibo_code = h.hh_isibo_code JOIN ums_village v ON v.village_code = i.isibo_village_code WHERE ${col} = $1`;
  const adult = `date_part('year', age(current_date, r.res_dob)) >= $2`;
  const r = (await pool.query(
    `SELECT count(*)::int AS residents,
        count(*) FILTER (WHERE r.res_status = 'ACTIVE')::int AS active_residents,
        count(*) FILTER (WHERE r.res_status = 'ACTIVE' AND ${adult})::int AS adults,
        count(*) FILTER (WHERE r.res_status = 'ACTIVE' AND ${adult} AND r.res_national_id IS NULL)::int AS adults_without_national_id,
        count(*) FILTER (WHERE r.res_status = 'ACTIVE' AND ${adult} AND r.res_national_id IS NOT NULL AND r.res_user_id IS NULL)::int AS adults_without_account,
        count(*) FILTER (WHERE r.res_status = 'ACTIVE' AND ${adult} AND r.res_user_id IS NOT NULL AND r.res_verification <> 'VERIFIED')::int AS accounts_not_verified,
        count(*) FILTER (WHERE r.res_status = 'ACTIVE' AND ${adult} AND r.res_user_id IS NOT NULL AND h.hh_status = 'ACTIVE' AND ($3 = false OR r.res_verification = 'VERIFIED'))::int AS eligible
       ${base}`, [el.el_scope_id, minAge, requireVerified])).rows[0];
  const phones = (await pool.query(
    `SELECT count(*)::int AS n FROM (SELECT r.res_phone ${base} AND r.res_user_id IS NOT NULL AND r.res_phone IS NOT NULL GROUP BY r.res_phone HAVING count(*) > 1) d`, [el.el_scope_id])).rows[0].n;
  const late = (await pool.query(`SELECT count(*)::int AS n ${base} AND r.res_user_id IS NOT NULL AND EXISTS (SELECT 1 FROM ums_account_profiles p WHERE p.ap_user_id = r.res_user_id AND p.ap_created_at > $2)`, [el.el_scope_id, el.el_opens_at])).rows[0].n;
  const c = await counts(pool, id);
  return { election_id: id, status: el.el_status, criteria_applied: { min_age: minAge, require_verified_resident: requireVerified }, ...r,
    signals: { phone_numbers_shared_by_several_accounts: phones, accounts_created_after_opening_time: late }, voters_participated: c.participants };
}

attachments.register('CANDIDATE', {
  async access(db, actor, id, write) {
    const c = (await db.query('SELECT c.ec_resident_id, c.ec_status, el.el_status, r.res_user_id FROM ums_election_candidates c JOIN ums_elections el ON el.el_id = c.ec_election_id LEFT JOIN ums_residents r ON r.res_id = c.ec_resident_id WHERE c.ec_id = $1', [id])).rows[0];
    if (!c) return false;
    const isApplicant = c.res_user_id === actor.userId;
    const staff = actor.hasAny(P.ELECTION_CANDIDATES_MANAGE, P.CANDIDATE_VERIFICATION);
    if (!write) return isApplicant || staff;
    return (isApplicant || actor.has(P.ELECTION_CANDIDATES_MANAGE)) && c.ec_status === 'APPLIED' && ['DRAFT', 'SCHEDULED'].includes(c.el_status);
  } });

module.exports = { create, list, get, update, transition, PERM_OF, FLOW, addCandidate, apply, listCandidates, addVerification, decideCandidate, publishCandidates, integrity, report, addReview, listReviews, publishResults, voterAudit, load, counts, residentFor };
