'use strict';
/**
 * Reusable approval workflow.
 *
 * A request is one row in ums_approval_requests. Each request TYPE (registered in TYPES below) says
 *   - who may submit it                       requestPermission
 *   - who must decide it                      resolveApprover()  -> { permission, scopeType, scopeId }
 *   - whether the subject is in a valid state prepare()
 *   - what happens when it is approved        apply()
 * Different sensitive operations can therefore use different approvers; to add one, register another type.
 *
 * Rules enforced here for every type: the decider must hold the approver permission for the request's jurisdiction,
 * must not be the requester (also a CHECK constraint), and the decision (+ reason + decider) is audited atomically
 * with the resulting change.
 */
const { pool } = require('../../db');
const audit = require('../../lib/audit');
const { P, ROLES, SCOPE } = require('../../lib/authz/permissions');
const { scopeSql, isiboJurisdiction } = require('../../lib/authz');
const { conflict, forbidden, notFound, pageResult } = require('../../lib/http');
const accounts = require('./accountService');
const elections = require('./electionService');

/* ------------------------------------------------------------------ request types */
async function leaderTarget(tx, userId) {
  const acc = await accounts.requireAccount(tx, userId, { lock: true });
  const role = acc.roles.find((r) => r.ur_role_code === ROLES.ISIBO_LEADER || r.ur_role_code === ROLES.AKAGALI_LEADER);
  if (!role) throw notFound('Leader account not found');
  return { acc, role };
}

/** Isibo Leader -> the Akagali Leader of its Akagali decides; Akagali Leader -> a Senior Admin decides. */
async function resolveLeaderApprover(tx, role, requesterId) {
  if (role.ur_role_code === ROLES.ISIBO_LEADER) {
    const j = await isiboJurisdiction(role.ur_scope_id, tx);
    if (!j) throw conflict('The Isibo of this leader no longer exists');
    const has = (await tx.query(
      `SELECT 1 FROM ums_user_roles ur JOIN ums_account_profiles p ON p.ap_user_id = ur.ur_user_id
        WHERE ur.ur_role_code = $1 AND ur.ur_scope_type = 'AKAGALI' AND ur.ur_scope_id = $2 AND ur.ur_ended_at IS NULL
          AND p.ap_status = 'ACTIVE' AND ur.ur_user_id <> $3 LIMIT 1`, [ROLES.AKAGALI_LEADER, j.akagaliId, requesterId])).rowCount;
    if (!has) throw conflict('No active Akagali Leader is assigned to this Akagali, so the request cannot be routed for approval');
    return { permission: P.LEADER_SUSPENSION_DECIDE, scopeType: SCOPE.AKAGALI, scopeId: j.akagaliId, akagaliId: j.akagaliId };
  }
  const has = (await tx.query(
    `SELECT 1 FROM ums_user_roles ur JOIN ums_account_profiles p ON p.ap_user_id = ur.ur_user_id
      WHERE ur.ur_role_code = $1 AND ur.ur_ended_at IS NULL AND p.ap_status = 'ACTIVE' AND ur.ur_user_id <> $2 LIMIT 1`,
    [ROLES.SENIOR_ADMIN, requesterId])).rowCount;
  if (!has) throw conflict('No other active Senior Admin is available to decide this request');
  return { permission: P.LEADER_SUSPENSION_DECIDE_SENIOR, scopeType: SCOPE.PLATFORM, scopeId: null };
}

const leaderType = (expectFrom, to, auditAction) => ({
  subjectType: 'ACCOUNT',
  requestPermission: P.LEADER_SUSPENSION_REQUEST,
  async prepare(tx, ctx, subjectId) {
    const { acc, role } = await leaderTarget(tx, subjectId);
    const status = acc.row.ap_status;
    if (!expectFrom.includes(status)) throw conflict(`Only ${expectFrom.join('/')} accounts can be targeted by this request (this account is ${status})`);
    const approver = await resolveLeaderApprover(tx, role, ctx.actor.userId);
    const j = role.ur_scope_type === SCOPE.ISIBO ? await isiboJurisdiction(role.ur_scope_id, tx) : { scopeType: SCOPE.AKAGALI, scopeId: role.ur_scope_id };
    return {
      approver, jurisdiction: j,
      payload: { target_role: role.ur_role_code, scope_type: role.ur_scope_type, scope_id: role.ur_scope_id, status_before: status, requested_status: to } };
  },
  async apply(tx, ctx, request) {
    await accounts.setStatus(tx, ctx, { userId: request.apr_subject_id, to, reason: request.apr_decision_reason, action: auditAction, approvalId: request.apr_id });
  },
});

/** Emergency temporary suspension of an election, requested by the Checking Team Supervisor and decided by Admin / Senior Admin. */
const electionSuspension = {
  subjectType: 'ELECTION',
  requestPermission: P.ELECTION_SUSPENSION_REQUEST,
  async prepare(tx, ctx, subjectId) {
    const el = (await tx.query('SELECT el_status FROM ums_elections WHERE el_id = $1 FOR UPDATE', [subjectId])).rows[0];
    if (!el) throw notFound('Election not found');
    if (!['SCHEDULED', 'OPEN'].includes(el.el_status)) throw conflict(`Only a scheduled or open election can be suspended (it is ${el.el_status})`);
    return { approver: { permission: P.ELECTION_SUSPENSION_DECIDE, scopeType: SCOPE.PLATFORM, scopeId: null }, jurisdiction: { scopeType: SCOPE.PLATFORM }, payload: { status_before: el.el_status, requested_status: 'SUSPENDED' } };
  },
  async apply(tx, ctx, request) { await elections.transition(tx, ctx, request.apr_subject_id, 'suspend', request.apr_decision_reason); },
};

const TYPES = {
  ELECTION_SUSPENSION: electionSuspension,
  LEADER_SUSPENSION: leaderType(['ACTIVE', 'INACTIVE'], 'SUSPENDED', 'ACCOUNT_SUSPENDED'),
  LEADER_REACTIVATION: leaderType(['SUSPENDED'], 'ACTIVE', 'ACCOUNT_REACTIVATED'),
};

/* ------------------------------------------------------------------ shape */
const shape = (r) => ({
  id: r.apr_id, type: r.apr_type, status: r.apr_status,
  subject: { type: r.apr_subject_type, id: r.apr_subject_id, name: r.subject_name || null },
  requested_by: { user_id: r.apr_requested_by, name: r.requester_name || null },
  reason: r.apr_request_reason, evidence: r.apr_evidence, payload: r.apr_payload,
  approver: { permission: r.apr_approver_permission, scope_type: r.apr_approver_scope_type, scope_id: r.apr_approver_scope_id },
  decided_by: r.apr_decided_by ? { user_id: r.apr_decided_by, name: r.decider_name || null } : null,
  decided_at: r.apr_decided_at, decision_reason: r.apr_decision_reason, created_at: r.apr_created_at });

const SELECT = `
  SELECT r.*, COALESCE(trim(sp.ap_first_name || ' ' || sp.ap_last_name), se.el_title) AS subject_name,
         trim(rp.ap_first_name || ' ' || rp.ap_last_name) AS requester_name,
         trim(dp.ap_first_name || ' ' || dp.ap_last_name) AS decider_name
    FROM ums_approval_requests r
    LEFT JOIN ums_account_profiles sp ON r.apr_subject_type = 'ACCOUNT' AND sp.ap_user_id = r.apr_subject_id
    LEFT JOIN ums_elections se ON r.apr_subject_type = 'ELECTION' AND se.el_id = r.apr_subject_id
    LEFT JOIN ums_account_profiles rp ON rp.ap_user_id = r.apr_requested_by
    LEFT JOIN ums_account_profiles dp ON dp.ap_user_id = r.apr_decided_by`;

const rowScope = (r) => (r.apr_approver_scope_type === SCOPE.PLATFORM
  ? { scopeType: SCOPE.PLATFORM } : { scopeType: r.apr_approver_scope_type, scopeId: r.apr_approver_scope_id });
const canSee = (actor, r) => r.apr_requested_by === actor.userId ||
  actor.covers(P.APPROVAL_READ, rowScope(r)) || actor.covers(r.apr_approver_permission, rowScope(r));

/* ------------------------------------------------------------------ operations */
async function submit(tx, ctx, { type, subjectId, reason, evidence }) {
  const def = TYPES[type];
  if (!def) throw conflict('Unknown approval type');
  const prep = await def.prepare(tx, ctx, subjectId);
  if (!ctx.actor.covers(def.requestPermission, prep.jurisdiction)) throw forbidden();
  if ((await tx.query(
    `SELECT 1 FROM ums_approval_requests WHERE apr_type = $1 AND apr_subject_type = $2 AND apr_subject_id = $3 AND apr_status = 'PENDING'`,
    [type, def.subjectType, subjectId])).rowCount) throw conflict('A request of this type is already pending for this account');
  const id = (await tx.query(
    `INSERT INTO ums_approval_requests (apr_type, apr_subject_type, apr_subject_id, apr_requested_by, apr_request_reason, apr_evidence,
        apr_payload, apr_approver_permission, apr_approver_scope_type, apr_approver_scope_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING apr_id`,
    [type, def.subjectType, subjectId, ctx.actor.userId, reason, JSON.stringify(evidence || []), JSON.stringify(prep.payload),
      prep.approver.permission, prep.approver.scopeType, prep.approver.scopeId])).rows[0].apr_id;
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'APPROVAL_REQUESTED', entityType: 'APPROVAL', entityId: id, reason,
    newValues: { type, subject_type: def.subjectType, subject_id: subjectId, approver_permission: prep.approver.permission,
      approver_scope_type: prep.approver.scopeType, approver_scope_id: prep.approver.scopeId, evidence_count: (evidence || []).length },
    approvalId: id });
  // the same event is also visible in the history of the subject account
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: `${type}_REQUESTED`, entityType: 'ACCOUNT', entityId: subjectId, reason, approvalId: id });
  return id;
}

async function decide(tx, ctx, { id, decision, reason }) {
  const r = (await tx.query('SELECT * FROM ums_approval_requests WHERE apr_id = $1 FOR UPDATE', [id])).rows[0];
  if (!r || !canSee(ctx.actor, r)) throw notFound('Approval request not found');   // same answer for "missing" and "not yours"
  if (r.apr_status !== 'PENDING') throw conflict(`This request was already ${r.apr_status.toLowerCase()}`);
  if (r.apr_requested_by === ctx.actor.userId) throw forbidden('You cannot decide a request that you submitted (separation of duties)');
  if (!ctx.actor.covers(r.apr_approver_permission, rowScope(r))) throw forbidden('You are not the designated approver for this request');
  const status = decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
  await tx.query(
    `UPDATE ums_approval_requests SET apr_status = $2, apr_decided_by = $3, apr_decided_at = now(), apr_decision_reason = $4, apr_updated_at = now()
      WHERE apr_id = $1`, [id, status, ctx.actor.userId, reason]);
  const decided = { ...r, apr_status: status, apr_decided_by: ctx.actor.userId, apr_decision_reason: reason };
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: `APPROVAL_${status}`, entityType: 'APPROVAL', entityId: id, reason,
    oldValues: { status: 'PENDING' }, newValues: { status }, approvalId: id });
  if (status === 'APPROVED') await TYPES[r.apr_type].apply(tx, ctx, decided);
  else await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: `${r.apr_type}_REJECTED`, entityType: r.apr_subject_type, entityId: r.apr_subject_id, reason, approvalId: id });
  return status;
}

async function get(db, actor, id) {
  const r = (await db.query(`${SELECT} WHERE r.apr_id = $1`, [id])).rows[0];
  if (!r || !canSee(actor, r)) throw notFound('Approval request not found');
  return shape(r);
}

async function list(actor, { status, type, mine }, page) {
  const params = [actor.userId];
  const visible = ['r.apr_requested_by = $1',
    scopeSql(actor, P.APPROVAL_READ, { typeCol: 'r.apr_approver_scope_type', idCol: 'r.apr_approver_scope_id' }, params)];
  for (const perm of [P.LEADER_SUSPENSION_DECIDE, P.LEADER_SUSPENSION_DECIDE_SENIOR, P.ELECTION_SUSPENSION_DECIDE]) {
    params.push(perm);
    const at = params.length;
    visible.push(`(r.apr_approver_permission = $${at} AND ${scopeSql(actor, perm, { typeCol: 'r.apr_approver_scope_type', idCol: 'r.apr_approver_scope_id' }, params)})`);
  }
  const where = [`(${visible.join(' OR ')})`];
  if (status) { params.push(status); where.push(`r.apr_status = $${params.length}`); }
  if (type) { params.push(type); where.push(`r.apr_type = $${params.length}`); }
  if (mine) where.push('r.apr_requested_by = $1');
  const w = where.join(' AND ');
  const total = (await pool.query(`SELECT count(*)::int AS n FROM ums_approval_requests r WHERE ${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(`${SELECT} WHERE ${w} ORDER BY r.apr_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows.map(shape), total, page);
}

module.exports = { TYPES, submit, decide, get, list };
