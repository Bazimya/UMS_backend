'use strict';
/**
 * Authentication and role + jurisdiction authorization, shared by the legacy page routes and the /api/v1 API.
 *
 * The principal is re-read from the database on every request (not trusted from the cookie), so suspending an
 * account or changing a role takes effect immediately.
 *
 * Jurisdiction = the administrative unit (ums_admin_units) a user acts for:
 *   Family -> the isibo of the household (and only its own household for household data)
 *   Isibo -> its isibo        Admin / Imibereho / Iterambere / Umutekano -> its village
 *   Akagari -> the cell of its village   Sector / District -> the ancestor at that level   SystemAdmin -> the country
 * Phase 3 adds verified leadership assignments, which take precedence over these legacy-derived units.
 */
const { pool } = require('../db');

const ROLE_LEVEL = {
  Family: 'isibo', Isibo: 'isibo', Admin: 'village', Imibereho: 'village', Iterambere: 'village', Umutekano: 'village',
  Akagari: 'cell', Sector: 'sector', District: 'district', SystemAdmin: 'country',
};
const STAFF = ['Isibo', 'Admin', 'Imibereho', 'Iterambere', 'Umutekano', 'Akagari', 'Sector', 'District', 'SystemAdmin'];

/** home page of each role in the legacy UI (matches Login::index redirects) */
const HOME = { Family: '/', Admin: '/Umudugudu', Isibo: '/Isibo', Akagari: '/Akagari', Imibereho: '/Imibereho',
  Iterambere: '/Iterambere', Umutekano: '/Umutekano', Sector: '/app', District: '/app', SystemAdmin: '/app' };

async function unitByLevelCode(level, code) {
  if (code == null) return null;
  const r = await pool.query('SELECT unit_id FROM ums_admin_units WHERE level = $1 AND code = $2', [level, code]);
  return r.rows[0] ? r.rows[0].unit_id : null;
}

async function ancestorAt(unitId, level) {
  if (unitId == null) return null;
  const r = await pool.query(`
    WITH RECURSIVE up AS (
      SELECT unit_id, parent_id, level FROM ums_admin_units WHERE unit_id = $1
      UNION ALL SELECT u.unit_id, u.parent_id, u.level FROM ums_admin_units u JOIN up ON u.unit_id = up.parent_id)
    SELECT unit_id FROM up WHERE level = $2 LIMIT 1`, [unitId, level]);
  return r.rows[0] ? r.rows[0].unit_id : null;
}

/** true when unitId is ancestorId or lies below it */
async function isWithin(unitId, ancestorId) {
  if (unitId == null || ancestorId == null) return false;
  if (Number(unitId) === Number(ancestorId)) return true;
  const r = await pool.query(`
    WITH RECURSIVE up AS (
      SELECT unit_id, parent_id FROM ums_admin_units WHERE unit_id = $1
      UNION ALL SELECT u.unit_id, u.parent_id FROM ums_admin_units u JOIN up ON u.unit_id = up.parent_id)
    SELECT 1 FROM up WHERE unit_id = $2 LIMIT 1`, [unitId, ancestorId]);
  return r.rowCount > 0;
}

/** CodeIgniter sess_expiration: a session unused for this long is refused (the cookie's own maxAge only tells the browser) */
const IDLE_MS = 7200 * 1000;
const tableExists = async (name) => (await pool.query('SELECT to_regclass($1) AS t', [name])).rows[0].t != null;

/** Starts a session for a user who has just proved who they are. iat comes from the database clock, the same clock as
 *  usr_password_changed_at, so a session started right after a password change is not mistaken for an older one. */
function startSession(sess, iatDate) {
  sess.sid = require('crypto').randomBytes(24).toString('hex');
  sess.iat = new Date(iatDate).getTime();
  sess.t = Date.now();
}

/** Logout: the cookie stays valid by signature, so its sid is recorded as revoked until it would have expired anyway. */
async function revokeSession(sess) {
  if (!sess || !sess.sid || !(await tableExists('ums_revoked_sessions'))) return;
  await pool.query('DELETE FROM ums_revoked_sessions WHERE expires_at < now()');
  await pool.query(`INSERT INTO ums_revoked_sessions (sid, user_id, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3))
    ON CONFLICT (sid) DO NOTHING`, [sess.sid, sess.userid || null, IDLE_MS / 1000]);
}

/** Whether a session cookie may still be used: not idle too long, not logged out, not older than the last password change. */
async function sessionUsable(sess, passwordChangedAt) {
  if (!sess.t || Date.now() - Number(sess.t) > IDLE_MS) return false;
  if (passwordChangedAt && !(Number(sess.iat) >= new Date(passwordChangedAt).getTime())) return false;
  if (sess.sid && await tableExists('ums_revoked_sessions')
      && (await pool.query('SELECT 1 FROM ums_revoked_sessions WHERE sid = $1', [sess.sid])).rowCount) return false;
  return true;
}

/** Loads the logged-in principal, or null. Cached on req.
 *  opts.internal: req is not a browser request but a lookup of another user's principal (no session checks). */
async function loadPrincipal(req, opts = {}) {
  if (req._principal !== undefined) return req._principal;
  const uid = req.session && req.session.userid;
  if (uid == null || uid === '') { req._principal = null; return null; }
  const r = await pool.query(`
    SELECT u.usr_id, u.usr_username, u.usr_isibo, u.usr_status, u.usr_password_changed_at, r.roles_name,
           a.adm_id, a.adm_village_code, l.ldr_leader_id, l.ldr_village_code
      FROM ums_users u JOIN ums_roles r ON r.roles_id = u.usr_roles_id
      LEFT JOIN ums_admin a ON a.adm_user_id = u.usr_id
      LEFT JOIN ums_leaders l ON l.ldr_used_id = u.usr_id
     WHERE u.usr_id = $1 LIMIT 1`, [uid]);
  const row = r.rows[0];
  if (!row || row.usr_status !== 'active') { req._principal = null; return null; }
  if (!opts.internal) {
    if (!(await sessionUsable(req.session, row.usr_password_changed_at))) { req._principal = null; return null; }
    req.session.t = Date.now();   // activity, for the idle limit (the legacy page route did this already)
  }
  const role = row.roles_name;
  const level = ROLE_LEVEL[role] || 'village';
  let unitId = null;
  let assignment = null;
  // verified leadership assignment (Phase 3) wins over the legacy-derived unit
  const asg = await pool.query(`SELECT to_regclass('ums_leadership_assignments') AS t`);
  if (asg.rows[0].t) {
    const a = await pool.query(`
      SELECT la.assignment_id, la.unit_id, la.position FROM ums_leadership_assignments la
       WHERE la.user_id = $1 AND la.status = 'active' ORDER BY la.assignment_id DESC LIMIT 1`, [row.usr_id]);
    if (a.rows[0]) { assignment = a.rows[0]; unitId = a.rows[0].unit_id; }
  }
  if (unitId == null) {
    if (role === 'SystemAdmin') unitId = await unitByLevelCode('country', 1);
    else if (level === 'isibo') unitId = await unitByLevelCode('isibo', row.usr_isibo);
    else {
      const villageCode = row.adm_village_code != null ? row.adm_village_code : row.ldr_village_code;
      const village = await unitByLevelCode('village', villageCode);
      unitId = level === 'village' ? village : await ancestorAt(village, level);
    }
  }
  req._principal = {
    userId: row.usr_id, username: row.usr_username, role, level, unitId, assignment,
    isStaff: STAFF.includes(role), leaderId: row.ldr_leader_id, adminId: row.adm_id,
    villageCode: row.adm_village_code != null ? row.adm_village_code : row.ldr_village_code, isiboCode: row.usr_isibo,
  };
  return req._principal;
}

/**
 * SQL returning the ids (ldr_leader_id) of households inside unit $1: a household belongs to the isibo of its head's
 * account, and to the village in ums_leaders.ldr_village_code. Used for lists AND single-record checks so they agree.
 */
const HOUSEHOLDS_IN_UNIT = `
  WITH RECURSIVE sub AS (
    SELECT unit_id, level, code FROM ums_admin_units WHERE unit_id = $1
    UNION ALL SELECT c.unit_id, c.level, c.code FROM ums_admin_units c JOIN sub ON c.parent_id = sub.unit_id)
  SELECT l.ldr_leader_id FROM ums_leaders l LEFT JOIN ums_users hu ON hu.usr_id = l.ldr_used_id
   WHERE EXISTS (SELECT 1 FROM sub WHERE (sub.level = 'isibo' AND sub.code = hu.usr_isibo)
                                    OR (sub.level = 'village' AND sub.code = l.ldr_village_code))`;

/** Unit (ums_admin_units.unit_id) of a household, via the isibo of its head's user account, else its village. */
async function householdUnit(leaderId) {
  const r = await pool.query(`
    SELECT COALESCE(i.unit_id, v.unit_id) AS unit_id
      FROM ums_leaders l LEFT JOIN ums_users u ON u.usr_id = l.ldr_used_id
      LEFT JOIN ums_admin_units i ON i.level = 'isibo' AND i.code = u.usr_isibo
      LEFT JOIN ums_admin_units v ON v.level = 'village' AND v.code = l.ldr_village_code
     WHERE l.ldr_leader_id = $1`, [leaderId]);
  return r.rows[0] ? r.rows[0].unit_id : null;
}

/** May the principal see this household? Family: only its own. Staff: households inside their jurisdiction. */
async function canAccessHousehold(p, leaderId) {
  if (!p || leaderId == null || leaderId === '') return false;
  if (p.role === 'Family') return Number(p.leaderId) === Number(leaderId);
  if (p.role === 'SystemAdmin') return true;
  if (!p.isStaff || p.unitId == null) return false;
  const r = await pool.query(`SELECT 1 FROM (${HOUSEHOLDS_IN_UNIT}) h WHERE h.ldr_leader_id = $2`, [p.unitId, leaderId]);
  return r.rowCount > 0;
}

async function audit(req, action, entity, entityId, details, unitId) {
  try {
    const p = req && req._principal;
    await pool.query(
      'INSERT INTO ums_audit_log (actor_id, action, entity, entity_id, unit_id, details, ip) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [p ? p.userId : (req && req.session && req.session.userid) || null, action, entity || null,
        entityId == null ? null : String(entityId), unitId == null ? (p ? p.unitId : null) : unitId,
        details ? JSON.stringify(details) : null, req ? String(req.ip || '').slice(0, 45) : null]);
  } catch (e) { console.error('audit failed', e.message); }
}

module.exports = { ROLE_LEVEL, STAFF, HOME, HOUSEHOLDS_IN_UNIT, loadPrincipal, startSession, revokeSession, sessionUsable, IDLE_MS, isWithin, ancestorAt, unitByLevelCode, householdUnit,
  canAccessHousehold, audit };
