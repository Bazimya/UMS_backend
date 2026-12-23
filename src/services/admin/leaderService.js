'use strict';
// Isibo Leader and Akagali Leader accounts. A "leader" is a user with an active ISIBO_LEADER / AKAGALI_LEADER role.
// (Not related to the legacy table ums_leaders, which holds household heads.)
const { pool } = require('../../db');
const { P, ROLES, SCOPE } = require('../../lib/authz/permissions');
const { scopeSql, isiboJurisdiction, akagaliJurisdiction } = require('../../lib/authz');
const { conflict, forbidden, invalid, notFound, pageResult } = require('../../lib/http');
const accounts = require('./accountService');
const approvals = require('./approvalService');
const auditService = require('./auditService');

const BASE = `
  FROM ums_user_roles ur
  JOIN ums_account_profiles p ON p.ap_user_id = ur.ur_user_id
  JOIN ums_users u ON u.usr_id = ur.ur_user_id
  LEFT JOIN ums_isibo i ON ur.ur_scope_type = 'ISIBO' AND i.isibo_code = ur.ur_scope_id
  LEFT JOIN ums_village v ON v.village_code = i.isibo_village_code
  LEFT JOIN ums_cell c ON c.c_cell_code = CASE WHEN ur.ur_scope_type = 'ISIBO' THEN v.cell_code ELSE ur.ur_scope_id END
 WHERE ur.ur_role_code IN ('ISIBO_LEADER', 'AKAGALI_LEADER') AND ur.ur_ended_at IS NULL`;
const COLS = `p.*, u.usr_username, ur.ur_role_code, ur.ur_scope_type, ur.ur_scope_id, i.isibo_name, v.village_name, c.c_cell_code, c.c_cell_name`;
const CELL = 'c.c_cell_code';

const shape = (r) => ({
  ...accounts.publicAccount(r),
  role: r.ur_role_code,
  jurisdiction: {
    scope_type: r.ur_scope_type,
    akagali: { code: r.c_cell_code, name: r.c_cell_name },
    ...(r.ur_scope_type === SCOPE.ISIBO ? { isibo: { code: r.ur_scope_id, name: r.isibo_name }, village: r.village_name } : {}) } });

const jurisdictionOf = (r) => (r.ur_scope_type === SCOPE.ISIBO
  ? { scopeType: SCOPE.ISIBO, scopeId: r.ur_scope_id, akagaliId: r.c_cell_code }
  : { scopeType: SCOPE.AKAGALI, scopeId: r.ur_scope_id });

/** Loads a leader and checks the actor may READ it (404 otherwise - existence is not revealed outside the jurisdiction). */
async function load(db, actor, id, { lock = false } = {}) {
  const r = (await db.query(`SELECT ${COLS} ${BASE} AND ur.ur_user_id = $1 ${lock ? 'FOR UPDATE OF p' : ''}`, [id])).rows[0];
  if (!r || !actor.covers(P.LEADER_READ, jurisdictionOf(r))) throw notFound('Leader not found');
  return r;
}
const mustCover = (actor, perm, r) => { if (!actor.covers(perm, jurisdictionOf(r))) throw forbidden(); };

async function create(tx, ctx, input) {
  const isIsibo = input.role === ROLES.ISIBO_LEADER;
  let j;
  if (isIsibo) {
    if (input.isibo_code === undefined) throw invalid({ isibo_code: 'is required for an Isibo Leader' });
    j = await isiboJurisdiction(input.isibo_code, tx);
    if (!j) throw notFound('Isibo not found');
  } else {
    if (input.akagali_code === undefined) throw invalid({ akagali_code: 'is required for an Akagali Leader' });
    j = await akagaliJurisdiction(input.akagali_code, tx);
    if (!j) throw notFound('Akagali not found');
  }
  if (!ctx.actor.covers(P.LEADER_CREATE, j)) throw forbidden();
  return accounts.createAccount(tx, ctx, {
    username: input.username, password: input.password, firstName: input.first_name, lastName: input.last_name, phone: input.phone,
    email: input.email, nationalId: input.national_id, roleCode: input.role, scopeType: j.scopeType, scopeId: j.scopeId,
    legacyIsibo: isIsibo ? j.scopeId : 0, reason: input.reason, auditAction: 'LEADER_CREATED' });
}

async function list(actor, f, page) {
  const params = [];
  const where = [scopeSql(actor, P.LEADER_READ, { typeCol: 'ur.ur_scope_type', idCol: 'ur.ur_scope_id', cellExpr: CELL }, params)];
  const add = (sql, val) => { params.push(val); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.role) add('ur.ur_role_code = ?', f.role);
  if (f.status) add('p.ap_status = ?', f.status);
  if (f.akagali_code !== undefined) add(`${CELL} = ?`, f.akagali_code);
  if (f.isibo_code !== undefined) add(`(ur.ur_scope_type = 'ISIBO' AND ur.ur_scope_id = ?)`, f.isibo_code);
  if (f.q) {
    params.push(`%${f.q.replace(/[\\%_]/g, '\\$&')}%`);
    const n = params.length;
    where.push(`(p.ap_first_name ILIKE $${n} OR p.ap_last_name ILIKE $${n} OR u.usr_username COLLATE "default" ILIKE $${n} OR p.ap_phone ILIKE $${n})`);
  }
  const w = where.join(' AND ');
  const total = (await pool.query(`SELECT count(*)::int AS n ${BASE} AND ${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(
    `SELECT ${COLS} ${BASE} AND ${w} ORDER BY ur.ur_user_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows.map(shape), total, page);
}

async function get(actor, id) { return shape(await load(pool, actor, id)); }

async function update(tx, ctx, id, { reason, ...changes }) {
  const r = await load(tx, ctx.actor, id, { lock: true });
  mustCover(ctx.actor, P.LEADER_UPDATE, r);
  const changed = await accounts.updateProfile(tx, ctx, { userId: id, changes, reason, action: 'LEADER_UPDATED' });
  return { changed, leader: shape(await load(tx, ctx.actor, id)) };
}

/** Direct, controlled status changes: ACTIVE <-> INACTIVE. SUSPENDED accounts only come back through an approval. */
async function setActive(tx, ctx, id, active, reason) {
  const r = await load(tx, ctx.actor, id, { lock: true });
  mustCover(ctx.actor, P.LEADER_STATUS_MANAGE, r);
  const status = r.ap_status;
  if (status === 'SUSPENDED') throw conflict('A suspended account can only be reactivated through an approval request');
  const to = active ? 'ACTIVE' : 'INACTIVE';
  if (status === to) throw conflict(`The account is already ${to.toLowerCase()}`);
  await accounts.setStatus(tx, ctx, { userId: id, to, reason, action: active ? 'ACCOUNT_ACTIVATED' : 'ACCOUNT_DEACTIVATED' });
  return shape(await load(tx, ctx.actor, id));
}

async function requestChange(tx, ctx, id, type, { reason, evidence }) {
  await load(tx, ctx.actor, id);          // existence + read jurisdiction
  return approvals.submit(tx, ctx, { type, subjectId: id, reason, evidence });
}

/** Status + history of a leader: audit trail of the account and its approval requests. */
async function history(actor, id, page) {
  const r = await load(pool, actor, id);
  const trail = await auditService.list({ entityType: 'ACCOUNT', entityId: id }, page);
  const reqs = (await pool.query(
    `SELECT apr_id FROM ums_approval_requests WHERE apr_subject_type = 'ACCOUNT' AND apr_subject_id = $1 ORDER BY apr_id DESC LIMIT 50`, [id])).rows;
  const approvalList = [];
  for (const q of reqs) {
    try { approvalList.push(await approvals.get(pool, actor, q.apr_id)); } catch (e) { if (e.status !== 404) throw e; }
  }
  return { status: r.ap_status, status_reason: r.ap_status_reason, status_changed_at: r.ap_status_changed_at, approvals: approvalList, history: trail };
}

module.exports = { create, list, get, update, setActive, requestChange, history };
