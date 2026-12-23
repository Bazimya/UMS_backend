'use strict';
// Account lifecycle shared by Admin, leader and Checking Team accounts: credentials live in ums_users (existing table,
// bcrypt like the rest of the system), identity + status in ums_account_profiles, authorization in ums_user_roles.
const bcrypt = require('bcryptjs');
const { pool } = require('../../db');
const audit = require('../../lib/audit');
const { conflict, notFound, v } = require('../../lib/http');
const { LEGACY_LOGIN_ROLE } = require('../../lib/authz/permissions');

/* ------------------------------------------------------------------ shared field rules */
const rules = {
  username: v.str({ min: 3, max: 50, pattern: /^[A-Za-z0-9._-]+$/, patternMessage: 'may only contain letters, digits, dot, underscore and dash' }),
  password: v.str({ min: 10, max: 72, trim: false, pattern: /^(?=.*[A-Za-z])(?=.*\d).+$/, patternMessage: 'must contain at least one letter and one digit' }),
  firstName: v.str({ min: 1, max: 100 }),
  lastName: v.str({ min: 1, max: 100 }),
  phone: v.str({ min: 9, max: 16, pattern: /^\+?\d{9,15}$/, patternMessage: 'must be a phone number (digits, optional leading +)' }),
  email: v.str({ min: 3, max: 100, pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/, patternMessage: 'must be a valid e-mail address' }),
  nationalId: v.str({ min: 16, max: 16, pattern: /^\d{16}$/, patternMessage: 'must be 16 digits' }),
};

const maskNid = (nid) => (nid ? `${'*'.repeat(nid.length - 4)}${nid.slice(-4)}` : null);

/** Public shape of an account (never contains credentials; national ID is masked). */
function publicAccount(row, roles) {
  return {
    user_id: row.ap_user_id, username: row.usr_username,
    first_name: row.ap_first_name, last_name: row.ap_last_name, phone: row.ap_phone, email: row.ap_email,
    national_id: maskNid(row.ap_national_id),
    status: row.ap_status, status_reason: row.ap_status_reason, status_changed_at: row.ap_status_changed_at,
    created_at: row.ap_created_at, updated_at: row.ap_updated_at,
    ...(roles ? { roles: roles.map((r) => ({ role: r.ur_role_code, scope_type: r.ur_scope_type, scope_id: r.ur_scope_id })) } : {}) };
}

async function ensureLoginRole(tx, name) {
  const found = (await tx.query('SELECT roles_id FROM ums_roles WHERE roles_name = $1 ORDER BY roles_id LIMIT 1', [name])).rows[0];
  if (found) return found.roles_id;
  return (await tx.query('INSERT INTO ums_roles (roles_name) VALUES ($1) RETURNING roles_id', [name])).rows[0].roles_id;
}

const hashPassword = (plain) => bcrypt.hash(String(plain), 10);

/** Loads profile + username (+ active roles) or null. `lock` adds FOR UPDATE on the profile row. */
async function findAccount(db, userId, { lock = false } = {}) {
  const row = (await db.query(
    `SELECT p.*, u.usr_username FROM ums_account_profiles p JOIN ums_users u ON u.usr_id = p.ap_user_id
      WHERE p.ap_user_id = $1 ${lock ? 'FOR UPDATE OF p' : ''}`, [userId])).rows[0];
  if (!row) return null;
  const roles = (await db.query(
    'SELECT ur_role_code, ur_scope_type, ur_scope_id FROM ums_user_roles WHERE ur_user_id = $1 AND ur_ended_at IS NULL ORDER BY ur_id', [userId])).rows;
  return { row, roles };
}
async function requireAccount(db, userId, opts) {
  const a = await findAccount(db, userId, opts);
  if (!a) throw notFound('Account not found');
  return a;
}

/**
 * Creates user + profile + role assignment in the caller's transaction and audits it.
 * ctx = { actor, ip } (actor null for the bootstrap script).
 */
async function createAccount(tx, ctx, a) {
  // usernames are case-insensitive (ums_ci collation); serialise creation so two requests cannot both pass the check
  await tx.query('SELECT pg_advisory_xact_lock(7340001)');
  if ((await tx.query('SELECT 1 FROM ums_users WHERE usr_username = $1 LIMIT 1', [a.username])).rowCount) {
    throw conflict('This username is already in use');
  }
  const loginRole = await ensureLoginRole(tx, LEGACY_LOGIN_ROLE[a.roleCode]);
  const userId = (await tx.query(
    'INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo) VALUES ($1,$2,$3,$4) RETURNING usr_id',
    [a.username, await hashPassword(a.password), loginRole, a.legacyIsibo ?? 0])).rows[0].usr_id;
  const actorId = ctx.actor ? ctx.actor.userId : null;
  await tx.query(
    `INSERT INTO ums_account_profiles (ap_user_id, ap_first_name, ap_last_name, ap_phone, ap_email, ap_national_id, ap_created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [userId, a.firstName, a.lastName, a.phone, a.email ?? null, a.nationalId ?? null, actorId]);
  await assignRole(tx, ctx, { userId, roleCode: a.roleCode, scopeType: a.scopeType, scopeId: a.scopeId ?? null, audited: false });
  const created = await requireAccount(tx, userId);
  await audit.record(tx, {
    actor: ctx.actor, ip: ctx.ip, action: a.auditAction, entityType: 'ACCOUNT', entityId: userId, reason: a.reason,
    newValues: publicAccount(created.row, created.roles) });
  return userId;
}

async function assignRole(tx, ctx, { userId, roleCode, scopeType, scopeId, audited = true, reason }) {
  await tx.query(
    `INSERT INTO ums_user_roles (ur_user_id, ur_role_code, ur_scope_type, ur_scope_id, ur_assigned_by) VALUES ($1,$2,$3,$4,$5)`,
    [userId, roleCode, scopeType, scopeId, ctx.actor ? ctx.actor.userId : null]);
  if (audited) {
    await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'ROLE_ASSIGNED', entityType: 'ACCOUNT', entityId: userId, reason, newValues: { role: roleCode, scope_type: scopeType, scope_id: scopeId } });
  }
}

async function endRole(tx, ctx, { userId, roleCode, reason }) {
  const r = await tx.query(
    `UPDATE ums_user_roles SET ur_ended_at = now(), ur_ended_by = $3, ur_end_reason = $4
      WHERE ur_user_id = $1 AND ur_role_code = $2 AND ur_ended_at IS NULL RETURNING ur_scope_type, ur_scope_id`,
    [userId, roleCode, ctx.actor ? ctx.actor.userId : null, reason]);
  if (r.rowCount) {
    await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'ROLE_ENDED', entityType: 'ACCOUNT', entityId: userId, reason,
      oldValues: { role: roleCode, scope_type: r.rows[0].ur_scope_type, scope_id: r.rows[0].ur_scope_id } });
  }
  return r.rowCount > 0;
}

/** Changes the status of an account (caller has already authorised the transition). Returns the old status. */
async function setStatus(tx, ctx, { userId, to, reason, action, approvalId }) {
  const cur = await requireAccount(tx, userId, { lock: true });
  const from = cur.row.ap_status;
  if (from !== to) {
    await tx.query(
      `UPDATE ums_account_profiles SET ap_status = $2, ap_status_reason = $3, ap_status_changed_at = now(),
              ap_status_changed_by = $4, ap_updated_at = now() WHERE ap_user_id = $1`,
      [userId, to, reason, ctx.actor ? ctx.actor.userId : null]);
  }
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action, entityType: 'ACCOUNT', entityId: userId, reason,
    oldValues: { status: from }, newValues: { status: to }, approvalId });
  return from;
}

/** Updates the permitted profile fields only. `changes` uses column-free keys: first_name, last_name, phone, email. */
async function updateProfile(tx, ctx, { userId, changes, reason, action }) {
  const cur = await requireAccount(tx, userId, { lock: true });
  const map = { first_name: 'ap_first_name', last_name: 'ap_last_name', phone: 'ap_phone', email: 'ap_email' };
  const sets = [];
  const vals = [userId];
  const oldValues = {};
  const newValues = {};
  for (const [k, col] of Object.entries(map)) {
    if (changes[k] === undefined || changes[k] === cur.row[col]) continue;
    vals.push(changes[k]);
    sets.push(`${col} = $${vals.length}`);
    oldValues[k] = cur.row[col];
    newValues[k] = changes[k];
  }
  if (sets.length) {
    await tx.query(`UPDATE ums_account_profiles SET ${sets.join(', ')}, ap_updated_at = now() WHERE ap_user_id = $1`, vals);
    await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action, entityType: 'ACCOUNT', entityId: userId, reason, oldValues, newValues });
  }
  return sets.length > 0;
}

async function changePassword(tx, ctx, { userId, newPassword }) {
  await tx.query('UPDATE ums_users SET usr_password = $2 WHERE usr_id = $1', [userId, await hashPassword(newPassword)]);
  await tx.query('UPDATE ums_account_profiles SET ap_must_change_password = false, ap_updated_at = now() WHERE ap_user_id = $1', [userId]);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'PASSWORD_CHANGED', entityType: 'ACCOUNT', entityId: userId });
}

module.exports = {
  rules, publicAccount, maskNid, findAccount, requireAccount, createAccount, assignRole, endRole, setStatus, updateProfile,
  changePassword, hashPassword, pool };
