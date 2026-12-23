'use strict';
/**
 * Resident-facing elections: what is on offer in my area, my eligibility, applying, voting, and published results.
 *
 * Voting records two things in one transaction: THAT the person voted (ums_election_participation, unique per person and election)
 * and WHAT was chosen (ums_election_ballots, no voter reference and no timestamp). The audit log records only that a vote was cast -
 * never the candidate. No API joins the two tables and no response ever echoes a selection.
 */
const { pool } = require('../../db');
const audit = require('../../lib/audit');
const { AppError, conflict, forbidden, invalid, notFound, pageResult } = require('../../lib/http');
const eligibility = require('./eligibilityService');
const settings = require('./settingsService');
const elections = require('../admin/electionService');
const ballots = require('../admin/ballotService');

const VISIBLE = ['SCHEDULED', 'OPEN', 'SUSPENDED', 'CLOSED', 'RESULTS_APPROVED', 'INVALIDATED'];

async function myResident(db, actor) {
  const own = (await db.query('SELECT res_id FROM ums_residents WHERE res_user_id = $1', [actor.userId])).rows[0];
  return own ? elections.residentFor(db, own.res_id) : null;
}
const inMyArea = (actor, el) => Boolean(actor.home) && (el.el_scope_type === 'ISIBO' ? actor.home.isibo === el.el_scope_id : actor.home.akagali === el.el_scope_id);

const publicShape = (el, adultAge) => ({
  id: el.el_id, title: el.el_title, description: el.el_description, scope: { type: el.el_scope_type, id: el.el_scope_id }, opens_at: el.el_opens_at, closes_at: el.el_closes_at,
  status: el.el_status, criteria: { ...eligibility.resolve(el.el_eligibility, adultAge), notes: el.el_eligibility && el.el_eligibility.notes }, results_published: Boolean(el.el_results_published_at) });

async function list(actor, f, page) {
  if (!actor.home) return pageResult([], 0, page);
  const adultAge = await settings.get(pool, 'adult_age_years');
  const params = [VISIBLE, actor.home.isibo, actor.home.akagali];
  const where = [`el_status = ANY($1::varchar[])`, `((el_scope_type = 'ISIBO' AND el_scope_id = $2) OR (el_scope_type = 'AKAGALI' AND el_scope_id = $3))`];
  if (f.status) { params.push(f.status); where.push(`el_status = $${params.length}`); }
  const w = where.join(' AND ');
  const total = (await pool.query(`SELECT count(*)::int n FROM ums_elections WHERE ${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(`SELECT * FROM ums_elections WHERE ${w} ORDER BY el_opens_at DESC, el_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows.map((e) => publicShape(e, adultAge)), total, page);
}

async function loadVisible(db, actor, id, lock) {
  const el = (await db.query(`SELECT * FROM ums_elections WHERE el_id = $1 ${lock ? 'FOR SHARE' : ''}`, [id])).rows[0];
  if (!el || !VISIBLE.includes(el.el_status) || !inMyArea(actor, el)) throw notFound('Election not found');
  return el;
}

async function status(actor, el, db = pool) {
  const adultAge = await settings.get(db, 'adult_age_years');
  const r = await myResident(db, actor);
  const ev = r ? eligibility.evaluate(el, r, adultAge) : { eligible: false, reasons: ['NOT_A_RESIDENT'] };
  const voted = r ? (await db.query('SELECT 1 FROM ums_election_participation WHERE ep_election_id = $1 AND ep_resident_id = $2', [el.el_id, r.res_id])).rowCount > 0 : false;
  return { eligible: ev.eligible, reasons: ev.reasons, has_voted: voted };
}

async function get(actor, id) {
  const adultAge = await settings.get(pool, 'adult_age_years');
  const el = await loadVisible(pool, actor, id);
  const cands = ['SCHEDULED', 'OPEN', 'SUSPENDED', 'CLOSED', 'RESULTS_APPROVED'].includes(el.el_status)
    ? (await pool.query(
      `SELECT c.ec_id, c.ec_statement, COALESCE(m.mbr_firstname, rs.res_first_name) AS fn, COALESCE(m.mbr_lastname, rs.res_last_name) AS ln
         FROM ums_election_candidates c LEFT JOIN ums_members m ON m.mbr_member_id = c.ec_member_id LEFT JOIN ums_residents rs ON rs.res_id = c.ec_resident_id
        WHERE c.ec_election_id = $1 AND c.ec_status = 'APPROVED' AND c.ec_published_at IS NOT NULL ORDER BY c.ec_id`, [id])).rows : [];
  return { ...publicShape(el, adultAge), candidates: cands.map((c) => ({ id: c.ec_id, name: `${c.fn} ${c.ln}`.trim(), statement: c.ec_statement })), me: await status(actor, el) };
}

async function myStatus(actor, id) { return status(actor, await loadVisible(pool, actor, id)); }

async function castVote(tx, ctx, id, candidateId) {
  const el = await loadVisible(tx, ctx.actor, id, true);
  const now = new Date();
  if (el.el_status !== 'OPEN') throw conflict(`Voting is not open (the election is ${el.el_status.toLowerCase().replace('_', ' ')})`);
  if (now < new Date(el.el_opens_at) || now > new Date(el.el_closes_at)) throw conflict('The election is outside its voting period');
  if (!el.el_ballot_public_key) throw conflict('Voting is not possible yet: the ballot keys of this election have not been created');
  const adultAge = await settings.get(tx, 'adult_age_years');
  const r = await myResident(tx, ctx.actor);
  const ev = r ? eligibility.evaluate(el, r, adultAge) : { eligible: false, reasons: ['NOT_A_RESIDENT'] };
  if (!ev.eligible) throw new AppError(403, 'NOT_ELIGIBLE', 'You are not eligible to vote in this election', { reasons: ev.reasons });
  const cand = (await tx.query(`SELECT ec_id FROM ums_election_candidates WHERE ec_id = $1 AND ec_election_id = $2 AND ec_status = 'APPROVED' AND ec_published_at IS NOT NULL`, [candidateId, id])).rows[0];
  if (!cand) throw invalid({ candidate_id: 'is not a published candidate of this election' });
  try {
    // THAT the person voted (the database coarsens the time to the day). Their choice is not in this statement or anywhere else in the clear.
    await tx.query('INSERT INTO ums_election_participation (ep_election_id, ep_resident_id) VALUES ($1,$2)', [id, r.res_id]);
  } catch (e) {
    if (e.code === '23505') throw new AppError(409, 'ALREADY_VOTED', 'You have already voted in this election');
    throw e;
  }
  // the choice goes into the box ENCRYPTED; it becomes a countable ballot only at the tally, in a different transaction and in random order
  await tx.query('INSERT INTO ums_ballot_queue (bq_election_id, bq_ciphertext) VALUES ($1,$2)', [id, ballots.seal(el.el_ballot_public_key, candidateId)]);
  await audit.record(tx, { actor: ctx.actor, action: 'VOTE_CAST', entityType: 'ELECTION', entityId: id });   // never the selection, no address
  return { voted: true };
}

/** Results are public only after approval AND the official publication (which itself needs the Checking Team review). */
async function results(actor, id) {
  const el = await loadVisible(pool, actor, id);
  if (el.el_status === 'INVALIDATED') return { status: 'INVALIDATED', message: 'This election was invalidated. No results are published.', invalidation_reason: el.el_invalidation_reason };
  if (el.el_status !== 'RESULTS_APPROVED' || !el.el_results_published_at) throw notFound('Results have not been published');
  const t = (await pool.query(
    `SELECT c.ec_id, COALESCE(m.mbr_firstname, rs.res_first_name) AS fn, COALESCE(m.mbr_lastname, rs.res_last_name) AS ln, count(b.eb_id)::int AS votes
       FROM ums_election_candidates c LEFT JOIN ums_members m ON m.mbr_member_id = c.ec_member_id LEFT JOIN ums_residents rs ON rs.res_id = c.ec_resident_id
       LEFT JOIN ums_election_ballots b ON b.eb_candidate_id = c.ec_id AND b.eb_election_id = c.ec_election_id
      WHERE c.ec_election_id = $1 AND c.ec_status = 'APPROVED' AND c.ec_published_at IS NOT NULL GROUP BY 1, 2, 3 ORDER BY votes DESC, c.ec_id`, [id])).rows;
  const c = await elections.counts(pool, id);
  return { status: 'PUBLISHED', published_at: el.el_results_published_at, turnout: { voters: c.participants }, tallies: t.map((x) => ({ candidate_id: x.ec_id, name: `${x.fn} ${x.ln}`.trim(), votes: x.votes })) };
}

/** Residents only know about elections of their own area that are past DRAFT (404 otherwise). */
const assertVisible = (actor, id) => loadVisible(pool, actor, id);

module.exports = { list, get, myStatus, castVote, results, assertVisible, forbidden };
