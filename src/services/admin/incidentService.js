'use strict';
/**
 * Incident reporting and investigation.
 *
 *   reporting      INCIDENT_REPORTING responsibility
 *   investigating  INCIDENT_REVIEW responsibility, on incidents ASSIGNED to the reviewer
 *   assigning      incident.assign (Admin, Checking Team Supervisor)
 *   escalating     reviewer -> SUPERVISOR; incident.escalate_senior (Supervisor) -> SENIOR_ADMIN
 *   final decision incident.decide (Senior Admin only): RESOLVED / CLOSED, with the decision and corrective actions
 * Everything that happens is appended to ums_incident_events (append-only) and to the audit log.
 */
const { pool } = require('../../db');
const audit = require('../../lib/audit');
const { P } = require('../../lib/authz/permissions');
const { conflict, forbidden, notFound, pageResult } = require('../../lib/http');

const NAME = (alias) => `trim(${alias}.ap_first_name || ' ' || ${alias}.ap_last_name)`;
const SELECT = `
  SELECT i.*, ${NAME('rp')} AS reporter_name, ${NAME('ap')} AS assignee_name
    FROM ums_incidents i
    JOIN ums_account_profiles rp ON rp.ap_user_id = i.inc_reported_by
    LEFT JOIN ums_account_profiles ap ON ap.ap_user_id = i.inc_assigned_to`;

const shape = (r) => ({
  id: r.inc_id, category: r.inc_category, election_id: r.inc_election_id, title: r.inc_title, description: r.inc_description,
  evidence: r.inc_evidence, status: r.inc_status,
  reported_by: { user_id: r.inc_reported_by, name: r.reporter_name },
  assigned_to: r.inc_assigned_to ? { user_id: r.inc_assigned_to, name: r.assignee_name } : null,
  escalated_to: r.inc_escalated_to, escalated_at: r.inc_escalated_at,
  decision: r.inc_decision, corrective_actions: r.inc_corrective_actions, decided_at: r.inc_decided_at,
  created_at: r.inc_created_at, updated_at: r.inc_updated_at });

const canSee = (actor, r) => actor.has(P.INCIDENT_READ_ALL) || r.inc_reported_by === actor.userId || r.inc_assigned_to === actor.userId;
const isAssignedReviewer = (actor, r) => actor.has(P.INCIDENT_REVIEW) && r.inc_assigned_to === actor.userId;
const isOpen = (r) => !['RESOLVED', 'CLOSED'].includes(r.inc_status);

async function load(db, actor, id, { lock = false } = {}) {
  const r = (await db.query(`${SELECT} WHERE i.inc_id = $1 ${lock ? 'FOR UPDATE OF i' : ''}`, [id])).rows[0];
  if (!r || !canSee(actor, r)) throw notFound('Incident not found');
  return r;
}

async function event(tx, ctx, id, { type, from, to, note, evidence }) {
  await tx.query(
    `INSERT INTO ums_incident_events (ie_incident_id, ie_type, ie_actor_id, ie_from_status, ie_to_status, ie_note, ie_evidence) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, type, ctx.actor.userId, from ?? null, to ?? null, note ?? null, JSON.stringify(evidence || [])]);
}
const log = (tx, ctx, id, action, reason, oldValues, newValues) => audit.record(tx, {
  actor: ctx.actor, ip: ctx.ip, action, entityType: 'INCIDENT', entityId: id, reason, oldValues, newValues, incidentId: id });

const categories = async () => (await pool.query('SELECT ic_code AS code, ic_name AS name FROM ums_incident_categories WHERE ic_active ORDER BY ic_name')).rows;

async function create(tx, ctx, input) {
  if (!(await tx.query('SELECT 1 FROM ums_incident_categories WHERE ic_code = $1 AND ic_active', [input.category])).rowCount) throw notFound('Incident category not found');
  if (input.election_id !== undefined && !(await tx.query('SELECT 1 FROM ums_elections WHERE el_id = $1', [input.election_id])).rowCount) throw notFound('Election not found');
  const id = (await tx.query(
    `INSERT INTO ums_incidents (inc_category, inc_election_id, inc_title, inc_description, inc_evidence, inc_reported_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING inc_id`,
    [input.category, input.election_id ?? null, input.title, input.description, JSON.stringify(input.evidence || []), ctx.actor.userId])).rows[0].inc_id;
  await event(tx, ctx, id, { type: 'REPORTED', to: 'REPORTED', note: input.description, evidence: input.evidence });
  await log(tx, ctx, id, 'INCIDENT_REPORTED', null, undefined, { category: input.category, election_id: input.election_id ?? null, title: input.title });
  return get(ctx.actor, id, tx);
}

async function list(actor, f, page) {
  const params = [];
  const where = [];
  if (!actor.has(P.INCIDENT_READ_ALL)) { params.push(actor.userId); where.push(`(i.inc_reported_by = $${params.length} OR i.inc_assigned_to = $${params.length})`); }
  if (f.status) { params.push(f.status); where.push(`i.inc_status = $${params.length}`); }
  if (f.category) { params.push(f.category); where.push(`i.inc_category = $${params.length}`); }
  if (f.election_id !== undefined) { params.push(f.election_id); where.push(`i.inc_election_id = $${params.length}`); }
  if (f.assigned_to_me) { params.push(actor.userId); where.push(`i.inc_assigned_to = $${params.length}`); }
  if (f.open) where.push(`i.inc_status NOT IN ('RESOLVED','CLOSED')`);
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (await pool.query(`SELECT count(*)::int AS n FROM ums_incidents i ${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(`${SELECT} ${w} ORDER BY i.inc_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows.map(shape), total, page);
}

async function get(actor, id, db = pool) {
  const r = await load(db, actor, id);
  const ev = (await db.query(
    `SELECT e.*, ${NAME('p')} AS actor_name FROM ums_incident_events e JOIN ums_account_profiles p ON p.ap_user_id = e.ie_actor_id
      WHERE e.ie_incident_id = $1 ORDER BY e.ie_id`, [id])).rows;
  return { ...shape(r), timeline: ev.map((e) => ({
    id: e.ie_id, type: e.ie_type, actor: { user_id: e.ie_actor_id, name: e.actor_name }, from_status: e.ie_from_status,
    to_status: e.ie_to_status, note: e.ie_note, evidence: e.ie_evidence, at: e.ie_created_at })) };
}

async function assign(tx, ctx, id, { assignee_id, note }) {
  const r = await load(tx, ctx.actor, id, { lock: true });
  if (!isOpen(r)) throw conflict(`An incident that is ${r.inc_status} cannot be reassigned`);
  const ok = (await tx.query(
    `SELECT 1 FROM ums_account_profiles p JOIN ums_user_permissions x ON x.up_user_id = p.ap_user_id AND x.up_perm_code = $2 AND x.up_revoked_at IS NULL
      WHERE p.ap_user_id = $1 AND p.ap_status = 'ACTIVE'`, [assignee_id, P.INCIDENT_REVIEW])).rowCount;
  if (!ok) throw conflict('The assignee must be an active staff member with the INCIDENT_REVIEW responsibility');
  const to = r.inc_status === 'REPORTED' ? 'UNDER_REVIEW' : r.inc_status;
  await tx.query('UPDATE ums_incidents SET inc_assigned_to = $2, inc_assigned_by = $3, inc_status = $4, inc_updated_at = now() WHERE inc_id = $1', [id, assignee_id, ctx.actor.userId, to]);
  await event(tx, ctx, id, { type: 'ASSIGNED', note: note ?? null });
  if (to !== r.inc_status) await event(tx, ctx, id, { type: 'STATUS_CHANGED', from: r.inc_status, to });
  await log(tx, ctx, id, 'INCIDENT_ASSIGNED', note, { assigned_to: r.inc_assigned_to, status: r.inc_status }, { assigned_to: assignee_id, status: to });
  return get(ctx.actor, id, tx);
}

const MOVES = {
  REPORTED: ['UNDER_REVIEW'], UNDER_REVIEW: ['INVESTIGATING'], INVESTIGATING: ['UNDER_REVIEW'],
  ESCALATED: ['INVESTIGATING'], RESOLVED: ['INVESTIGATING'] };

async function changeStatus(tx, ctx, id, { status, note }) {
  const r = await load(tx, ctx.actor, id, { lock: true });
  const manager = ctx.actor.hasAny(P.INCIDENT_ASSIGN, P.INCIDENT_DECIDE);
  if (!isAssignedReviewer(ctx.actor, r) && !manager) throw forbidden('Only the assigned reviewer or a case manager can change the status');
  if (!(MOVES[r.inc_status] || []).includes(status)) throw conflict(`Status cannot change from ${r.inc_status} to ${status}`);
  // returning an escalated case to investigation, or reopening a resolved one, is for case managers only
  if (['ESCALATED', 'RESOLVED'].includes(r.inc_status) && !manager) throw forbidden();
  if (r.inc_status === 'RESOLVED' && !ctx.actor.has(P.INCIDENT_DECIDE)) throw forbidden('Only Senior Admin can reopen a resolved incident');
  await tx.query('UPDATE ums_incidents SET inc_status = $2, inc_updated_at = now() WHERE inc_id = $1', [id, status]);
  await event(tx, ctx, id, { type: 'STATUS_CHANGED', from: r.inc_status, to: status, note });
  await log(tx, ctx, id, 'INCIDENT_STATUS_CHANGED', note, { status: r.inc_status }, { status });
  return get(ctx.actor, id, tx);
}

async function addFinding(tx, ctx, id, { note, evidence }) {
  const r = await load(tx, ctx.actor, id, { lock: true });
  if (!isAssignedReviewer(ctx.actor, r) && !ctx.actor.hasAny(P.INCIDENT_ASSIGN, P.INCIDENT_DECIDE)) throw forbidden('Only the assigned reviewer or a case manager can record findings');
  if (!isOpen(r) && r.inc_status === 'CLOSED') throw conflict('A closed incident cannot receive new findings');
  await event(tx, ctx, id, { type: 'FINDING', note, evidence });
  await log(tx, ctx, id, 'INCIDENT_FINDING_RECORDED', null, undefined, { finding: note, evidence_count: (evidence || []).length });
  return get(ctx.actor, id, tx);
}

async function escalate(tx, ctx, id, { to, reason }) {
  const r = await load(tx, ctx.actor, id, { lock: true });
  if (!['UNDER_REVIEW', 'INVESTIGATING', 'ESCALATED'].includes(r.inc_status)) throw conflict(`An incident in status ${r.inc_status} cannot be escalated`);
  if (to === 'SENIOR_ADMIN') {
    if (!ctx.actor.has(P.INCIDENT_ESCALATE_SENIOR)) throw forbidden('Only the Checking Team Supervisor can escalate to Senior Admin');
    if (r.inc_escalated_to === 'SENIOR_ADMIN') throw conflict('Already escalated to Senior Admin');
  } else {
    if (!isAssignedReviewer(ctx.actor, r) && !ctx.actor.has(P.INCIDENT_ASSIGN)) throw forbidden('Only the assigned reviewer can escalate to the supervisor');
    if (r.inc_status === 'ESCALATED') throw conflict('Already escalated');
  }
  await tx.query(`UPDATE ums_incidents SET inc_status = 'ESCALATED', inc_escalated_to = $2, inc_escalated_at = now(), inc_updated_at = now() WHERE inc_id = $1`, [id, to]);
  await event(tx, ctx, id, { type: 'ESCALATED', from: r.inc_status, to: 'ESCALATED', note: `Escalated to ${to}: ${reason}` });
  await log(tx, ctx, id, 'INCIDENT_ESCALATED', reason, { status: r.inc_status, escalated_to: r.inc_escalated_to }, { status: 'ESCALATED', escalated_to: to });
  return get(ctx.actor, id, tx);
}

/** Final decision (Senior Admin). RESOLVED needs the decision; CLOSED may only follow RESOLVED. */
async function decide(tx, ctx, id, { status, decision, corrective_actions }) {
  const r = await load(tx, ctx.actor, id, { lock: true });
  if (status === 'RESOLVED') {
    if (!['UNDER_REVIEW', 'INVESTIGATING', 'ESCALATED'].includes(r.inc_status)) throw conflict(`An incident in status ${r.inc_status} cannot be resolved`);
  } else if (r.inc_status !== 'RESOLVED') throw conflict('Only a RESOLVED incident can be closed');
  await tx.query(
    `UPDATE ums_incidents SET inc_status = $2, inc_decision = $3, inc_corrective_actions = COALESCE($4, inc_corrective_actions),
            inc_decided_by = $5, inc_decided_at = now(), inc_updated_at = now() WHERE inc_id = $1`,
    [id, status, decision, corrective_actions ?? null, ctx.actor.userId]);
  await event(tx, ctx, id, { type: 'DECISION', from: r.inc_status, to: status, note: decision });
  await log(tx, ctx, id, status === 'RESOLVED' ? 'INCIDENT_RESOLVED' : 'INCIDENT_CLOSED', decision,
    { status: r.inc_status, decision: r.inc_decision, corrective_actions: r.inc_corrective_actions }, { status, decision, corrective_actions: corrective_actions ?? r.inc_corrective_actions });
  return get(ctx.actor, id, tx);
}

// Evidence files: the reporter, the assigned reviewer and case managers may add them while the incident is open; everyone who can see the incident may read them.
require('../community/attachmentService').register('INCIDENT', {
  async access(db, actor, id, write) {
    const r = (await db.query('SELECT * FROM ums_incidents WHERE inc_id = $1', [id])).rows[0];
    if (!r || !canSee(actor, r)) return false;
    if (!write) return true;
    return isOpen(r) && (r.inc_reported_by === actor.userId || isAssignedReviewer(actor, r) || actor.hasAny(P.INCIDENT_ASSIGN, P.INCIDENT_DECIDE));
  } });

module.exports = { categories, create, list, get, assign, changeStatus, addFinding, escalate, decide };
