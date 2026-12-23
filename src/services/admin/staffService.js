'use strict';
// Checking Team: staff accounts, configurable responsibilities (individually granted permissions), supervisor.
const { pool } = require('../../db');
const audit = require('../../lib/audit');
const { P, ROLES, SCOPE, RESPONSIBILITIES } = require('../../lib/authz/permissions');
const { conflict, forbidden, notFound, pageResult } = require('../../lib/http');
const accounts = require('./accountService');
const auditService = require('./auditService');

const BASE = `
  FROM ums_user_roles ur
  JOIN ums_account_profiles p ON p.ap_user_id = ur.ur_user_id
  JOIN ums_users u ON u.usr_id = ur.ur_user_id
 WHERE ur.ur_role_code = 'CHECKING_STAFF' AND ur.ur_ended_at IS NULL`;
const COLS = `p.*, u.usr_username,
  EXISTS (SELECT 1 FROM ums_user_roles s WHERE s.ur_user_id = p.ap_user_id AND s.ur_role_code = 'CHECKING_SUPERVISOR' AND s.ur_ended_at IS NULL) AS is_supervisor,
  COALESCE((SELECT array_agg(up_perm_code ORDER BY up_perm_code COLLATE "C") FROM ums_user_permissions
             WHERE up_user_id = p.ap_user_id AND up_revoked_at IS NULL), '{}') AS responsibilities`;

const shape = (r) => ({ ...accounts.publicAccount(r), is_supervisor: r.is_supervisor, responsibilities: r.responsibilities });

async function load(db, id, { lock = false } = {}) {
  const r = (await db.query(`SELECT ${COLS} ${BASE} AND ur.ur_user_id = $1 ${lock ? 'FOR UPDATE OF p' : ''}`, [id])).rows[0];
  if (!r) throw notFound('Staff member not found');
  return r;
}
const notSelf = (ctx, id, what) => { if (ctx.actor.userId === id) throw forbidden(`You cannot change your own ${what}`); };

async function create(tx, ctx, input) {
  const responsibilities = input.responsibilities || [];
  const userId = await accounts.createAccount(tx, ctx, {
    username: input.username, password: input.password, firstName: input.first_name, lastName: input.last_name, phone: input.phone,
    email: input.email, nationalId: input.national_id, roleCode: ROLES.CHECKING_STAFF, scopeType: SCOPE.PLATFORM, scopeId: null,
    reason: input.reason, auditAction: 'STAFF_CREATED' });
  if (responsibilities.length) await grant(tx, ctx, userId, responsibilities, input.reason);
  return userId;
}

async function list(f, page) {
  const params = [];
  const where = [];
  if (f.status) { params.push(f.status); where.push(`p.ap_status = $${params.length}`); }
  if (f.responsibility) {
    params.push(f.responsibility);
    where.push(`EXISTS (SELECT 1 FROM ums_user_permissions x WHERE x.up_user_id = p.ap_user_id AND x.up_perm_code = $${params.length} AND x.up_revoked_at IS NULL)`);
  }
  if (f.q) {
    params.push(`%${f.q.replace(/[\\%_]/g, '\\$&')}%`);
    const n = params.length;
    where.push(`(p.ap_first_name ILIKE $${n} OR p.ap_last_name ILIKE $${n} OR u.usr_username COLLATE "default" ILIKE $${n})`);
  }
  const w = where.length ? ` AND ${where.join(' AND ')}` : '';
  const total = (await pool.query(`SELECT count(*)::int AS n ${BASE}${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(`SELECT ${COLS} ${BASE}${w} ORDER BY ur.ur_user_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows.map(shape), total, page);
}

const get = async (id) => shape(await load(pool, id));

async function update(tx, ctx, id, { reason, ...changes }) {
  await load(tx, id, { lock: true });
  const changed = await accounts.updateProfile(tx, ctx, { userId: id, changes, reason, action: 'STAFF_UPDATED' });
  return { changed, staff: shape(await load(tx, id)) };
}

async function setActive(tx, ctx, id, active, reason) {
  notSelf(ctx, id, 'account status');
  const r = await load(tx, id, { lock: true });
  const to = active ? 'ACTIVE' : 'INACTIVE';
  if (r.ap_status === to) throw conflict(`The account is already ${to.toLowerCase()}`);
  await accounts.setStatus(tx, ctx, { userId: id, to, reason, action: active ? 'STAFF_ACTIVATED' : 'STAFF_DEACTIVATED' });
  // an inactive person cannot keep coordinating the team
  if (!active && r.is_supervisor) await accounts.endRole(tx, ctx, { userId: id, roleCode: ROLES.CHECKING_SUPERVISOR, reason: `Account deactivated: ${reason}` });
  return shape(await load(tx, id));
}

async function grant(tx, ctx, userId, perms, reason) {
  for (const perm of perms) {
    await tx.query('INSERT INTO ums_user_permissions (up_user_id, up_perm_code, up_reason, up_granted_by) VALUES ($1,$2,$3,$4)',
      [userId, perm, reason, ctx.actor.userId]);
  }
}

/** Replaces the member's responsibilities with `wanted` (a subset of RESPONSIBILITIES); audits old and new sets. */
async function setResponsibilities(tx, ctx, id, wanted, reason) {
  notSelf(ctx, id, 'responsibilities');
  const r = await load(tx, id, { lock: true });
  if (r.ap_status !== 'ACTIVE') throw conflict('Responsibilities can only be assigned to active staff');
  if (wanted.some((w) => !RESPONSIBILITIES.includes(w))) throw conflict('Unknown responsibility');
  const current = r.responsibilities;
  const add = wanted.filter((w) => !current.includes(w));
  const remove = current.filter((c) => !wanted.includes(c));
  if (remove.length) {
    await tx.query(
      `UPDATE ums_user_permissions SET up_revoked_at = now(), up_revoked_by = $3, up_revoke_reason = $4
        WHERE up_user_id = $1 AND up_perm_code = ANY($2::varchar[]) AND up_revoked_at IS NULL`, [id, remove, ctx.actor.userId, reason]);
  }
  await grant(tx, ctx, id, add, reason);
  if (add.length || remove.length) {
    await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'STAFF_RESPONSIBILITIES_CHANGED', entityType: 'ACCOUNT', entityId: id, reason,
      oldValues: { responsibilities: current }, newValues: { responsibilities: [...wanted].sort() } });
  }
  return shape(await load(tx, id));
}

/** Makes `id` the (single) Checking Team Supervisor; the previous supervisor, if any, loses the role. */
async function assignSupervisor(tx, ctx, id, reason) {
  notSelf(ctx, id, 'supervisor assignment');
  const r = await load(tx, id, { lock: true });
  if (r.ap_status !== 'ACTIVE') throw conflict('Only active staff can be supervisor');
  if (r.is_supervisor) throw conflict('This staff member is already the supervisor');
  const prev = (await tx.query(
    `SELECT ur_user_id FROM ums_user_roles WHERE ur_role_code = 'CHECKING_SUPERVISOR' AND ur_ended_at IS NULL FOR UPDATE`)).rows[0];
  if (prev) await accounts.endRole(tx, ctx, { userId: prev.ur_user_id, roleCode: ROLES.CHECKING_SUPERVISOR, reason: `Replaced as supervisor: ${reason}` });
  await accounts.assignRole(tx, ctx, { userId: id, roleCode: ROLES.CHECKING_SUPERVISOR, scopeType: SCOPE.PLATFORM, scopeId: null, reason });
  return shape(await load(tx, id));
}

/** Activity of one staff member: audited actions, reported/assigned incidents and a summary. */
async function activity(id, page) {
  const s = await load(pool, id);
  const [actions, counts] = await Promise.all([
    auditService.list({ actorId: id }, page),
    pool.query(
      `SELECT count(*) FILTER (WHERE inc_reported_by = $1)::int AS reported,
              count(*) FILTER (WHERE inc_assigned_to = $1)::int AS assigned,
              count(*) FILTER (WHERE inc_assigned_to = $1 AND inc_status NOT IN ('RESOLVED','CLOSED'))::int AS assigned_open
         FROM ums_incidents WHERE inc_reported_by = $1 OR inc_assigned_to = $1`, [id])]);
  const incidents = (await pool.query(
    `SELECT inc_id, inc_title, inc_status, inc_category, inc_reported_by, inc_assigned_to, inc_created_at
       FROM ums_incidents WHERE inc_reported_by = $1 OR inc_assigned_to = $1 ORDER BY inc_id DESC LIMIT 50`, [id])).rows;
  return {
    staff: shape(s), incident_summary: counts.rows[0],
    incidents: incidents.map((i) => ({
      id: i.inc_id, title: i.inc_title, status: i.inc_status, category: i.inc_category, created_at: i.inc_created_at,
      involvement: [i.inc_reported_by === id ? 'REPORTER' : null, i.inc_assigned_to === id ? 'ASSIGNED_REVIEWER' : null].filter(Boolean) })),
    actions };
}

module.exports = { create, list, get, update, setActive, setResponsibilities, assignSupervisor, activity, P };
