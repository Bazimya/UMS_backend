'use strict';
// Platform Admin / Senior Admin accounts (Admin module section A).
const { pool } = require('../../db');
const { ROLES, SCOPE } = require('../../lib/authz/permissions');
const { conflict, forbidden, notFound, pageResult } = require('../../lib/http');
const accounts = require('./accountService');

const BASE = `
  FROM ums_user_roles ur
  JOIN ums_account_profiles p ON p.ap_user_id = ur.ur_user_id
  JOIN ums_users u ON u.usr_id = ur.ur_user_id
 WHERE ur.ur_role_code IN ('ADMIN', 'SENIOR_ADMIN') AND ur.ur_ended_at IS NULL`;
const shape = (r) => ({ ...accounts.publicAccount(r), role: r.ur_role_code });

async function load(db, id, { lock = false } = {}) {
  const r = (await db.query(`SELECT p.*, u.usr_username, ur.ur_role_code ${BASE} AND ur.ur_user_id = $1 ${lock ? 'FOR UPDATE OF p' : ''}`, [id])).rows[0];
  if (!r) throw notFound('Admin account not found');
  return r;
}

async function list(f, page) {
  const params = [];
  const where = [];
  if (f.status) { params.push(f.status); where.push(`p.ap_status = $${params.length}`); }
  if (f.role) { params.push(f.role); where.push(`ur.ur_role_code = $${params.length}`); }
  const w = where.length ? ` AND ${where.join(' AND ')}` : '';
  const total = (await pool.query(`SELECT count(*)::int AS n ${BASE}${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(
    `SELECT p.*, u.usr_username, ur.ur_role_code ${BASE}${w} ORDER BY ur.ur_user_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows.map(shape), total, page);
}

const get = async (id) => shape(await load(pool, id));

async function create(tx, ctx, input) {
  const userId = await accounts.createAccount(tx, ctx, {
    username: input.username, password: input.password, firstName: input.first_name, lastName: input.last_name, phone: input.phone,
    email: input.email, nationalId: input.national_id, roleCode: input.role, scopeType: SCOPE.PLATFORM, scopeId: null,
    reason: input.reason, auditAction: 'ADMIN_CREATED' });
  return shape(await load(tx, userId));
}

async function setStatus(tx, ctx, id, to, reason) {
  if (ctx.actor.userId === id) throw forbidden('You cannot change the status of your own account');
  const r = await load(tx, id, { lock: true });
  if (r.ap_status === to) throw conflict(`The account is already ${to.toLowerCase()}`);
  if (r.ur_role_code === ROLES.SENIOR_ADMIN && to !== 'ACTIVE') {
    // never lock the platform out of its Senior Admin decisions
    const others = (await tx.query(
      `SELECT count(*)::int AS n FROM ums_user_roles ur JOIN ums_account_profiles p ON p.ap_user_id = ur.ur_user_id
        WHERE ur.ur_role_code = 'SENIOR_ADMIN' AND ur.ur_ended_at IS NULL AND p.ap_status = 'ACTIVE' AND ur.ur_user_id <> $1`, [id])).rows[0].n;
    if (!others) throw conflict('This is the last active Senior Admin; it cannot be deactivated or suspended');
  }
  await accounts.setStatus(tx, ctx, { userId: id, to, reason, action: `ADMIN_STATUS_${to}` });
  return shape(await load(tx, id));
}

/** First-admin bootstrap (scripts/create-admin.js and tests): creates a Senior Admin without an acting user. */
async function bootstrap(tx, input) {
  const userId = await accounts.createAccount(tx, { actor: null, ip: null }, {
    username: input.username, password: input.password, firstName: input.first_name, lastName: input.last_name, phone: input.phone,
    email: input.email, roleCode: ROLES.SENIOR_ADMIN, scopeType: SCOPE.PLATFORM, scopeId: null,
    reason: 'Initial Senior Admin created from the command line', auditAction: 'ADMIN_BOOTSTRAPPED' });
  return shape(await load(tx, userId));
}

module.exports = { list, get, create, setStatus, bootstrap };
