'use strict';
/**
 * Leadership: appointment, verification by a higher level (two-person rule), ending a term, and public verification.
 *
 * Rules
 * - A position belongs to one level: Isibo -> isibo; Admin / Imibereho / Iterambere / Umutekano -> village;
 *   Akagari -> cell; Sector -> sector; District -> district.
 * - Appoint: an official whose jurisdiction is strictly above the unit (a village leader may also appoint its own
 *   committee). The new account stays suspended until verified.
 * - Verify: an official strictly above the unit, who is neither the appointee nor the appointer (SystemAdmin exempt
 *   from the appointer rule). Existing leaders migrated with source 'legacy' are active but unverified until verified.
 * - Only one active leader per unit and position; replacing one goes through a handover (handovers.js).
 */
const express = require('express');
const { hash } = require('../models/passwords');
const { isWithin } = require('../lib/auth');
const { villageLeaderEnabled } = require('../lib/settings');
const { pool, tx, one } = require('./db');
const { h, validate, forbidden, notFound, bad, conflict, audit } = require('./http');

const router = express.Router();
const POSITION_LEVEL = { Isibo: 'isibo', Admin: 'village', Imibereho: 'village', Iterambere: 'village', Umutekano: 'village',
  Akagari: 'cell', Sector: 'sector', District: 'district' };
const COMMITTEE = ['Imibereho', 'Iterambere', 'Umutekano'];
const LINE_ROLES = ['Admin', 'Akagari', 'Sector', 'District', 'SystemAdmin'];

const unitRow = (q, id) => one(q, 'SELECT * FROM ums_admin_units WHERE unit_id = $1', [id]);
async function strictlyAbove(user, unitId) {
  return Number(unitId) !== Number(user.unitId) && isWithin(unitId, user.unitId);
}
/** VIL-14 / OD-03: village-level leadership powers stay off until the Village Leader role is decided */
const lineRole = async (user) => LINE_ROLES.includes(user.role) && (user.role !== 'Admin' || villageLeaderEnabled());
async function canAppoint(user, unitId, position) {
  if (!(await lineRole(user))) return false;
  if (user.role === 'SystemAdmin') return true;
  if (await strictlyAbove(user, unitId)) return true;
  return user.role === 'Admin' && COMMITTEE.includes(position) && Number(unitId) === Number(user.unitId);
}
async function canVerify(user, unitId) {
  return (await lineRole(user)) && (user.role === 'SystemAdmin' || strictlyAbove(user, unitId));
}

const ASSIGNMENT_SELECT = `SELECT la.*, a.adm_firstname AS firstname, a.adm_lastname AS lastname, a.adm_phone AS phone,
    u.usr_username AS username, u.usr_status AS account_status, au.name AS unit_name, au.level AS unit_level, au.code AS unit_code
  FROM ums_leadership_assignments la JOIN ums_users u ON u.usr_id = la.user_id
  LEFT JOIN ums_admin a ON a.adm_user_id = la.user_id JOIN ums_admin_units au ON au.unit_id = la.unit_id`;
const out = (r) => ({
  assignment_id: r.assignment_id, position: r.position, status: r.status, source: r.source, verified: Boolean(r.verified_at),
  verified_at: r.verified_at, verification_note: r.verification_note, start_date: r.start_date, end_date: r.end_date,
  end_reason: r.end_reason, appointed_at: r.appointed_at, appointed_by: r.appointed_by, verified_by: r.verified_by,
  handover_id: r.handover_id, user_id: r.user_id, username: r.username, account_status: r.account_status,
  firstname: r.firstname, lastname: r.lastname, phone: r.phone,
  unit: { unit_id: r.unit_id, name: r.unit_name, level: r.unit_level, code: r.unit_code } });

/** first village (and its first isibo) at or below a unit: legacy pages need a village code and an isibo code */
async function legacyAnchor(q, unit) {
  if (unit.level === 'isibo') {
    const i = await one(q, 'SELECT isibo_code, isibo_village_code FROM ums_isibo WHERE isibo_code = $1', [unit.code]);
    return i ? { village: i.isibo_village_code, isibo: i.isibo_code } : null;
  }
  const v = await one(q, `WITH RECURSIVE sub AS (SELECT unit_id, level, code FROM ums_admin_units WHERE unit_id = $1
      UNION ALL SELECT c.unit_id, c.level, c.code FROM ums_admin_units c JOIN sub ON c.parent_id = sub.unit_id)
    SELECT v.village_code FROM sub JOIN ums_village v ON sub.level = 'village' AND v.village_code = sub.code ORDER BY v.village_code LIMIT 1`, [unit.unit_id]);
  if (!v) return null;
  const i = await one(q, 'SELECT isibo_code FROM ums_isibo WHERE isibo_village_code = $1 ORDER BY isibo_code LIMIT 1', [v.village_code]);
  return { village: v.village_code, isibo: i ? i.isibo_code : 0 };
}

/** deactivate an account that no longer holds any active position */
async function deactivateIfIdle(q, userId) {
  const left = await one(q, `SELECT count(*)::int n FROM ums_leadership_assignments WHERE user_id = $1 AND status = 'active'`, [userId]);
  if (left.n === 0) await q.query(`UPDATE ums_users SET usr_status = 'deactivated' WHERE usr_id = $1`, [userId]);
}

router.get('/leadership', h(async (req) => {
  if (!req.user.isStaff) throw forbidden();
  const q = validate(req.query, { unit_id: { type: 'int' }, status: { type: 'enum', values: ['pending', 'active', 'rejected', 'ended', 'revoked'] },
    unverified: { type: 'bool' } });
  const unit = q.unit_id || req.user.unitId;
  if (!(await isWithin(unit, req.user.unitId))) throw forbidden('That unit is outside your jurisdiction');
  const params = [unit]; let where = `la.unit_id IN (WITH RECURSIVE sub AS (SELECT unit_id FROM ums_admin_units WHERE unit_id = $1
      UNION ALL SELECT c.unit_id FROM ums_admin_units c JOIN sub ON c.parent_id = sub.unit_id) SELECT unit_id FROM sub)`;
  if (q.status) { params.push(q.status); where += ` AND la.status = $${params.length}`; }
  if (q.unverified) where += ` AND la.status = 'active' AND la.verified_at IS NULL`;
  return (await pool.query(`${ASSIGNMENT_SELECT} WHERE ${where} ORDER BY au.level, au.name, la.position, la.assignment_id DESC`, params)).rows.map(out);
}));

/** institutional identity: anyone can check who their verified leaders are (no private data) */
router.get('/leadership/my-leaders', h(async (req) => {
  const rows = (await pool.query(`WITH RECURSIVE up AS (SELECT unit_id, parent_id FROM ums_admin_units WHERE unit_id = $1
      UNION ALL SELECT u.unit_id, u.parent_id FROM ums_admin_units u JOIN up ON u.unit_id = up.parent_id)
    ${ASSIGNMENT_SELECT} WHERE la.status = 'active' AND la.unit_id IN (SELECT unit_id FROM up) ORDER BY au.unit_id DESC, la.position`, [req.user.unitId])).rows;
  return rows.map((r) => ({ position: r.position, firstname: r.firstname, lastname: r.lastname, verified: Boolean(r.verified_at),
    verified_at: r.verified_at, since: r.start_date, unit: { name: r.unit_name, level: r.unit_level } }));
}));

router.get('/leadership/:id', h(async (req) => {
  const r = await one(pool, `${ASSIGNMENT_SELECT} WHERE la.assignment_id = $1`, [req.params.id]);
  if (!r || !(r.user_id === req.user.userId || (req.user.isStaff && await isWithin(r.unit_id, req.user.unitId)))) throw notFound('Assignment');
  return out(r);
}));

router.post('/leadership/appointments', h(async (req) => {
  const v = validate(req.body, {
    unit_id: { type: 'int', required: true }, position: { type: 'enum', required: true, values: Object.keys(POSITION_LEVEL) },
    firstname: { type: 'string', required: true, max: 100 }, lastname: { type: 'string', required: true, max: 100 },
    nid: { type: 'string', required: true, pattern: /^\d{16}$/, message: 'national ID must have 16 digits' },
    phone: { type: 'string', required: true, pattern: /^\+?\d{9,15}$/, message: 'invalid phone number' },
    username: { type: 'string', required: true, max: 100, pattern: /^[A-Za-z0-9._-]{3,}$/, message: 'letters, digits, . _ - (min 3)' },
    password: { type: 'string', required: true, max: 100, pattern: /^.{8,}$/, message: 'at least 8 characters' },
    handover_id: { type: 'int' }, note: { type: 'string', max: 1000 } });
  const unit = await unitRow(pool, v.unit_id);
  if (!unit) throw notFound('Unit');
  if (v.position === 'Admin' && !(await villageLeaderEnabled())) {
    throw forbidden('The Village Leader role is not active (open decision OD-03)');
  }
  if (POSITION_LEVEL[v.position] !== unit.level) throw bad(`${v.position} is a ${POSITION_LEVEL[v.position]}-level position`, { position: 'wrong level for this unit' });
  if (!(await canAppoint(req.user, unit.unit_id, v.position))) throw forbidden('You cannot appoint leaders for this unit');
  if (await one(pool, 'SELECT 1 FROM ums_users WHERE usr_username = $1', [v.username])) throw conflict('That username is taken');
  if (await one(pool, `SELECT 1 FROM ums_admin a JOIN ums_leadership_assignments la ON la.user_id = a.adm_user_id
      WHERE a.adm_nid COLLATE "C" = $1 AND la.status IN ('pending', 'active')`, [v.nid])) {
    throw conflict('This person already holds or awaits a position');
  }
  const pending = await one(pool, `SELECT assignment_id FROM ums_leadership_assignments WHERE unit_id = $1 AND position = $2 AND status = 'pending'`, [unit.unit_id, v.position]);
  if (pending) throw conflict(`Appointment ${pending.assignment_id} for this position is already awaiting verification`);
  const active = await one(pool, `SELECT assignment_id FROM ums_leadership_assignments WHERE unit_id = $1 AND position = $2 AND status = 'active'`, [unit.unit_id, v.position]);
  if (v.handover_id) {
    const ho = await one(pool, 'SELECT * FROM ums_handovers WHERE handover_id = $1', [v.handover_id]);
    if (!ho || ho.unit_id !== unit.unit_id || ho.position !== v.position) throw bad('The handover is for another unit or position', { handover_id: 'mismatch' });
    if (ho.status !== 'submitted') throw conflict('The outgoing leader must submit the handover report first');
  } else if (active) {
    throw conflict(`This position is held (assignment ${active.assignment_id}); replace the leader through a handover`);
  }
  const anchor = await legacyAnchor(pool, unit);
  if (!anchor) throw bad('Create at least one village under this unit before appointing its leaders');
  const res = await tx(async (c) => {
    const role = await one(c, 'SELECT roles_id FROM ums_roles WHERE roles_name = $1', [v.position]);
    const userId = (await one(c, `INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo, usr_status, usr_password_changed_at)
      VALUES ($1,$2,$3,$4,'suspended', now()) RETURNING usr_id`, [v.username, hash(v.password), role.roles_id, anchor.isibo])).usr_id;
    await c.query(`INSERT INTO ums_admin (adm_firstname, adm_lastname, adm_nid, adm_phone, adm_village_code, adm_user_id)
      VALUES ($1,$2,$3,$4,$5,$6)`, [v.firstname, v.lastname, v.nid, v.phone, anchor.village, userId]);
    const a = await one(c, `INSERT INTO ums_leadership_assignments (user_id, unit_id, position, status, source, appointed_by, handover_id, verification_note)
      VALUES ($1,$2,$3,'pending',$4,$5,$6,$7) RETURNING assignment_id`,
    [userId, unit.unit_id, v.position, v.handover_id ? 'handover' : 'appointment', req.user.userId, v.handover_id || null, v.note || null]);
    return { assignment_id: a.assignment_id, user_id: userId, status: 'pending' };
  });
  await audit(req, 'leadership.appoint', 'assignment', res.assignment_id, { position: v.position, handover: v.handover_id || null }, unit.unit_id);
  return res;
}));

router.post('/leadership/:id/verify', h(async (req) => {
  const v = validate(req.body, { approve: { type: 'bool', required: true }, note: { type: 'string', required: true, max: 1000 } });
  const a = await one(pool, 'SELECT * FROM ums_leadership_assignments WHERE assignment_id = $1', [req.params.id]);
  if (!a) throw notFound('Assignment');
  if (!(await canVerify(req.user, a.unit_id))) throw forbidden('Only an official above this unit can verify it');
  if (a.user_id === req.user.userId) throw forbidden('You cannot verify your own appointment');
  if (a.appointed_by === req.user.userId && req.user.role !== 'SystemAdmin') throw forbidden('The appointment must be verified by someone other than the appointer');
  const isLegacy = a.status === 'active' && !a.verified_at;
  if (a.status !== 'pending' && !isLegacy) throw conflict(`This assignment is ${a.status}${a.verified_at ? ' and already verified' : ''}`);

  const result = await tx(async (c) => {
    if (!v.approve) {
      if (isLegacy) throw bad('To remove a serving leader, end the assignment instead');
      await c.query(`UPDATE ums_leadership_assignments SET status = 'rejected', verified_by = $2, verified_at = now(), verification_note = $3
        WHERE assignment_id = $1`, [a.assignment_id, req.user.userId, v.note]);
      await c.query(`UPDATE ums_users SET usr_status = 'deactivated' WHERE usr_id = $1`, [a.user_id]);
      return { assignment_id: a.assignment_id, status: 'rejected' };
    }
    if (isLegacy) {
      await c.query('UPDATE ums_leadership_assignments SET verified_by = $2, verified_at = now(), verification_note = $3 WHERE assignment_id = $1',
        [a.assignment_id, req.user.userId, v.note]);
      return { assignment_id: a.assignment_id, status: 'active', verified: true };
    }
    let outgoing = null;
    if (a.handover_id) {
      const ho = await one(c, 'SELECT * FROM ums_handovers WHERE handover_id = $1 FOR UPDATE', [a.handover_id]);
      if (ho.status !== 'submitted') throw conflict(`The handover is ${ho.status}`);
      outgoing = await one(c, 'SELECT * FROM ums_leadership_assignments WHERE assignment_id = $1 FOR UPDATE', [ho.outgoing_assignment_id]);
      await c.query(`UPDATE ums_leadership_assignments SET status = 'ended', end_date = CURRENT_DATE, end_reason = $2
        WHERE assignment_id = $1 AND status = 'active'`, [outgoing.assignment_id, `handover #${ho.handover_id}`]);
      await deactivateIfIdle(c, outgoing.user_id);
      await c.query(`UPDATE ums_handovers SET incoming_assignment_id = $2, status = 'awaiting_acknowledgement' WHERE handover_id = $1`,
        [ho.handover_id, a.assignment_id]);
    } else {
      const held = await one(c, `SELECT assignment_id FROM ums_leadership_assignments WHERE unit_id = $1 AND position = $2 AND status = 'active'`, [a.unit_id, a.position]);
      if (held) throw conflict(`This position is held (assignment ${held.assignment_id}); replace the leader through a handover`);
    }
    await c.query(`UPDATE ums_leadership_assignments SET status = 'active', verified_by = $2, verified_at = now(), verification_note =
        COALESCE(verification_note || E'\\n', '') || $3, start_date = CURRENT_DATE WHERE assignment_id = $1`, [a.assignment_id, req.user.userId, v.note]);
    await c.query(`UPDATE ums_users SET usr_status = 'active' WHERE usr_id = $1`, [a.user_id]);
    return { assignment_id: a.assignment_id, status: 'active', verified: true, ended_assignment_id: outgoing ? outgoing.assignment_id : null };
  });
  await audit(req, v.approve ? 'leadership.verify' : 'leadership.reject', 'assignment', a.assignment_id, { note: v.note, ...result }, a.unit_id);
  return result;
}));

router.post('/leadership/:id/end', h(async (req) => {
  const v = validate(req.body, { reason: { type: 'string', required: true, max: 1000 } });
  const a = await one(pool, 'SELECT * FROM ums_leadership_assignments WHERE assignment_id = $1', [req.params.id]);
  if (!a) throw notFound('Assignment');
  if (!(await canVerify(req.user, a.unit_id))) throw forbidden('Only an official above this unit can end this term');
  if (a.status !== 'active') throw conflict(`This assignment is ${a.status}`);
  await tx(async (c) => {
    await c.query(`UPDATE ums_leadership_assignments SET status = 'revoked', end_date = CURRENT_DATE, end_reason = $2 WHERE assignment_id = $1`,
      [a.assignment_id, v.reason]);
    await deactivateIfIdle(c, a.user_id);
  });
  await audit(req, 'leadership.revoke', 'assignment', a.assignment_id, v, a.unit_id);
  return { assignment_id: a.assignment_id, status: 'revoked' };
}));

module.exports = router;
module.exports.helpers = { canVerify, strictlyAbove, ASSIGNMENT_SELECT, out };
