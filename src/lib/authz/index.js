'use strict';
/**
 * Shared authorization foundation (Admin now; Akagali Leader and Isibo Leader modules later).
 *
 *   authenticate            Express middleware: loads the signed-in account from the database on EVERY request, so
 *                           suspension / deactivation / role changes take effect immediately.
 *   requireAny(...perms)    Express middleware: the actor must hold at least one of the permissions (any jurisdiction).
 *   actor.covers(p, juris)  Jurisdiction check: does a grant of permission p cover this jurisdiction?
 *   scopeSql(...)           Same rule expressed as a SQL fragment for list queries.
 *
 * Jurisdiction rules (never taken from the request - IDs from clients are only ever looked up and then checked):
 *   PLATFORM grant   covers everything.
 *   AKAGALI grant    covers its own Akagali, and every Isibo that belongs to it.
 *   ISIBO grant      covers exactly its own Isibo.
 * A request whose required scope is PLATFORM can only be satisfied by a PLATFORM grant.
 */
const { pool } = require('../../db');
const { SCOPE } = require('./permissions');
const { unauthorized, forbidden } = require('../http');

class Actor {
  constructor({ userId, username, profile, roles, grants, home = null }) {
    this.home = home;                   // { isibo, akagali } of a resident's household, else null
    this.userId = userId;
    this.username = username;
    this.profile = profile;
    this.roles = roles;                 // [{ roleCode, scopeType, scopeId }]
    this.grants = grants;               // Map<permCode, [{ scopeType, scopeId }]>
  }
  grantsFor(perm) { return this.grants.get(perm) || []; }
  has(perm) { return this.grants.has(perm); }
  hasAny(...perms) { return perms.some((p) => this.grants.has(p)); }
  hasRole(roleCode) { return this.roles.some((r) => r.roleCode === roleCode); }
  /**
   * jurisdiction: { scopeType: 'PLATFORM' } | { scopeType: 'AKAGALI', scopeId } | { scopeType: 'ISIBO', scopeId, akagaliId, householdId? }
   * A HOUSEHOLD grant (a resident's own household) covers only resources carrying that householdId.
   */
  covers(perm, jurisdiction) {
    return this.grantsFor(perm).some((g) => {
      if (g.scopeType === SCOPE.PLATFORM) return true;
      if (jurisdiction.scopeType === SCOPE.PLATFORM) return false;
      if (g.scopeType === SCOPE.HOUSEHOLD) return jurisdiction.householdId !== undefined && jurisdiction.householdId === g.scopeId;
      if (g.scopeType === SCOPE.AKAGALI) {
        return (jurisdiction.scopeType === SCOPE.AKAGALI && jurisdiction.scopeId === g.scopeId) ||
          (jurisdiction.scopeType === SCOPE.ISIBO && jurisdiction.akagaliId === g.scopeId);
      }
      return g.scopeType === SCOPE.ISIBO && jurisdiction.scopeType === SCOPE.ISIBO && jurisdiction.scopeId === g.scopeId;
    });
  }
  /** The household this account belongs to (HOUSEHOLD grants), or null. */
  get householdId() {
    const r = this.roles.find((x) => x.scopeType === SCOPE.HOUSEHOLD);
    return r ? r.scopeId : null;
  }
  /** Public, secret-free description (used by GET /api/auth/me). */
  describe() {
    return {
      user_id: this.userId, username: this.username,
      first_name: this.profile.ap_first_name, last_name: this.profile.ap_last_name, phone: this.profile.ap_phone,
      email: this.profile.ap_email, status: this.profile.ap_status, must_change_password: this.profile.ap_must_change_password,
      roles: this.roles.map((r) => ({ role: r.roleCode, scope_type: r.scopeType, scope_id: r.scopeId })),
      permissions: [...this.grants.keys()].sort() };
  }
}

/** Loads an ACTIVE account with its roles and permissions; returns null for unknown / inactive / suspended accounts. */
async function loadActor(userId, db = pool) {
  if (!Number.isInteger(userId)) return null;
  const prof = (await db.query(
    `SELECT p.*, u.usr_username FROM ums_account_profiles p JOIN ums_users u ON u.usr_id = p.ap_user_id
      WHERE p.ap_user_id = $1`, [userId])).rows[0];
  if (!prof || prof.ap_status !== 'ACTIVE') return null;
  const roleRows = (await db.query(
    `SELECT ur_role_code, ur_scope_type, ur_scope_id FROM ums_user_roles WHERE ur_user_id = $1 AND ur_ended_at IS NULL`, [userId])).rows;
  const grantRows = (await db.query(
    `SELECT rp.perm_code, ur.ur_scope_type AS scope_type, ur.ur_scope_id AS scope_id
       FROM ums_user_roles ur JOIN ums_authz_role_permissions rp ON rp.role_code = ur.ur_role_code
      WHERE ur.ur_user_id = $1 AND ur.ur_ended_at IS NULL
     UNION
     SELECT up_perm_code, 'PLATFORM', NULL FROM ums_user_permissions WHERE up_user_id = $1 AND up_revoked_at IS NULL`, [userId])).rows;
  const grants = new Map();
  for (const g of grantRows) {
    if (!grants.has(g.perm_code)) grants.set(g.perm_code, []);
    grants.get(g.perm_code).push({ scopeType: g.scope_type, scopeId: g.scope_id });
  }
  const hhRole = roleRows.find((r) => r.ur_scope_type === SCOPE.HOUSEHOLD);
  let home = null;
  if (hhRole) {
    const h = (await db.query(
      `SELECT hh.hh_isibo_code, v.cell_code FROM ums_households hh JOIN ums_isibo i ON i.isibo_code = hh.hh_isibo_code
         JOIN ums_village v ON v.village_code = i.isibo_village_code WHERE hh.hh_id = $1`, [hhRole.ur_scope_id])).rows[0];
    if (h) home = { isibo: h.hh_isibo_code, akagali: h.cell_code };
  }
  return new Actor({
    userId, username: prof.usr_username, profile: prof, grants, home,
    roles: roleRows.map((r) => ({ roleCode: r.ur_role_code, scopeType: r.ur_scope_type, scopeId: r.ur_scope_id })) });
}

/* ------------------------------------------------------------------ jurisdiction lookups (always server side) */
async function isiboJurisdiction(isiboCode, db = pool) {
  const r = (await db.query(
    `SELECT i.isibo_code, i.isibo_name, v.village_code, v.village_name, c.c_cell_code, c.c_cell_name
       FROM ums_isibo i JOIN ums_village v ON v.village_code = i.isibo_village_code JOIN ums_cell c ON c.c_cell_code = v.cell_code
      WHERE i.isibo_code = $1`, [isiboCode])).rows[0];
  return r ? { scopeType: SCOPE.ISIBO, scopeId: r.isibo_code, akagaliId: r.c_cell_code, name: r.isibo_name, village: r.village_name, akagali: r.c_cell_name } : null;
}
async function akagaliJurisdiction(cellCode, db = pool) {
  const r = (await db.query('SELECT c_cell_code, c_cell_name FROM ums_cell WHERE c_cell_code = $1', [cellCode])).rows[0];
  return r ? { scopeType: SCOPE.AKAGALI, scopeId: r.c_cell_code, name: r.c_cell_name } : null;
}

/**
 * Row scope for content every resident of a unit may read (activities, infrastructure, posts): the leaders' grants of `perm`
 * OR (residents holding community.read) the rows of their own Isibo - or, with level 'akagali', of their own Akagali.
 */
function communityScopeSql(actor, perm, cols, params, level = 'isibo') {
  const parts = [rowScopeSql(actor, perm, cols, params)];
  if (actor.home && actor.hasAny('community.read')) {
    const col = level === 'akagali' ? cols.cell : cols.isibo;
    params.push(level === 'akagali' ? actor.home.akagali : actor.home.isibo);
    parts.push(`${col} = $${params.length}`);
  }
  return `(${parts.join(' OR ')})`;
}

/** Jurisdiction of a household (its current Isibo and Akagali), or null if it does not exist. */
async function householdJurisdiction(householdId, db = pool) {
  const r = (await db.query(
    `SELECT h.hh_id, h.hh_isibo_code, v.cell_code FROM ums_households h JOIN ums_isibo i ON i.isibo_code = h.hh_isibo_code
       JOIN ums_village v ON v.village_code = i.isibo_village_code WHERE h.hh_id = $1`, [householdId])).rows[0];
  return r ? { scopeType: SCOPE.ISIBO, scopeId: r.hh_isibo_code, akagaliId: r.cell_code, householdId: r.hh_id } : null;
}

/**
 * Same rule as covers() for list queries over rows that carry an Isibo, its Akagali and/or a household:
 *   cols = { isibo: 'h.hh_isibo_code', cell: 'v.cell_code', household: 'h.hh_id' }   (household optional)
 */
function rowScopeSql(actor, perm, cols, params) {
  const grants = actor.grantsFor(perm);
  if (!grants.length) return 'FALSE';
  if (grants.some((g) => g.scopeType === SCOPE.PLATFORM)) return 'TRUE';
  const ids = (t) => [...new Set(grants.filter((g) => g.scopeType === t).map((g) => g.scopeId))];
  const parts = [];
  const add = (col, list) => { if (list.length && col) { params.push(list); parts.push(`${col} = ANY($${params.length}::int[])`); } };
  add(cols.cell, ids(SCOPE.AKAGALI));
  add(cols.isibo, ids(SCOPE.ISIBO));
  add(cols.household, ids(SCOPE.HOUSEHOLD));
  return parts.length ? `(${parts.join(' OR ')})` : 'FALSE';
}

/**
 * SQL fragment restricting a list to what the actor's grants of `perm` cover.
 *   typeCol / idCol : columns holding the row's scope (e.g. ur.ur_scope_type, ur.ur_scope_id)
 *   cellExpr        : SQL expression giving the Akagali of an ISIBO-scoped row (omit if rows are never ISIBO-scoped)
 * Pushes its values onto `params` (positional $n) and returns the fragment.
 */
function scopeSql(actor, perm, { typeCol, idCol, cellExpr }, params) {
  const grants = actor.grantsFor(perm);
  if (!grants.length) return 'FALSE';
  if (grants.some((g) => g.scopeType === SCOPE.PLATFORM)) return 'TRUE';
  const cells = [...new Set(grants.filter((g) => g.scopeType === SCOPE.AKAGALI).map((g) => g.scopeId))];
  const isibos = [...new Set(grants.filter((g) => g.scopeType === SCOPE.ISIBO).map((g) => g.scopeId))];
  const parts = [];
  if (cells.length) {
    params.push(cells);
    parts.push(`(${typeCol} = 'AKAGALI' AND ${idCol} = ANY($${params.length}::int[]))`);
    if (cellExpr) parts.push(`(${typeCol} = 'ISIBO' AND ${cellExpr} = ANY($${params.length}::int[]))`);
  }
  if (isibos.length) {
    params.push(isibos);
    parts.push(`(${typeCol} = 'ISIBO' AND ${idCol} = ANY($${params.length}::int[]))`);
  }
  return `(${parts.join(' OR ')})`;
}

/* ------------------------------------------------------------------ middleware */
const SESSION_KEY = 'auth_user';   // dedicated key: legacy pages only look at `userid`, so new accounts do not gain legacy page access

async function authenticate(req, res, next) {
  try {
    const actor = await loadActor(req.session ? req.session[SESSION_KEY] : undefined);
    if (!actor) {
      if (req.session) delete req.session[SESSION_KEY];
      return next(unauthorized());
    }
    req.actor = actor;
    return next();
  } catch (e) { return next(e); }
}

const requireAny = (...perms) => (req, res, next) => {
  if (!req.actor) return next(unauthorized());
  return req.actor.hasAny(...perms) ? next() : next(forbidden());
};

module.exports = { Actor, loadActor, isiboJurisdiction, akagaliJurisdiction, householdJurisdiction, rowScopeSql, communityScopeSql, scopeSql, authenticate, requireAny, SESSION_KEY };
