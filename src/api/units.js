'use strict';
// Administrative hierarchy: levels, units, tree navigation and creation within the caller's jurisdiction.
const express = require('express');
const { pool } = require('../db');
const bcrypt = require('bcryptjs');
const { isWithin } = require('../lib/auth');
const { hash } = require('../models/passwords');
const { holdsLeadershipLine } = require('../lib/settings');
const { h, validate, forbidden, notFound, bad, conflict, requireRole, audit } = require('./http');

const router = express.Router();

/** legacy levels are written to their legacy table (so the legacy pages see them); the trigger mirrors them */
const LEGACY_INSERT = {
  province: (code, name) => ['INSERT INTO ums_province (province_code, province_name) VALUES ($1, $2)', [code, name]],
  district: (code, name, pcode) => ['INSERT INTO ums_district (d_code, d_province_code, d_district_name) VALUES ($1, $3, $2)', [code, name, pcode]],
  sector: (code, name, pcode) => ['INSERT INTO ums_sector (sector_code, district_code, sector_name) VALUES ($1, $3, $2)', [code, name, pcode]],
  cell: (code, name, pcode) => ['INSERT INTO ums_cell (c_cell_code, c_sector_code, c_cell_name) VALUES ($1, $3, $2)', [code, name, pcode]],
  village: (code, name, pcode) => ['INSERT INTO ums_village (village_code, cell_code, village_name) VALUES ($1, $3, $2)', [code, name, pcode]],
  isibo: (code, name, pcode) => ['INSERT INTO ums_isibo (isibo_code, isibo_village_code, isibo_name) VALUES ($1, $3, $2)', [code, name, pcode]],
};
const LEGACY_NAME_MAX = { province: 10, district: 20, sector: 20, cell: 20, village: 20, isibo: 20 };
const LEGACY_PARENT = { province: 'country', district: 'province', sector: 'district', cell: 'sector', village: 'cell', isibo: 'village' };

async function unitPath(unitId) {
  const r = await pool.query(`
    WITH RECURSIVE up AS (
      SELECT u.*, 0 AS depth FROM ums_admin_units u WHERE unit_id = $1
      UNION ALL SELECT p.*, up.depth + 1 FROM ums_admin_units p JOIN up ON p.unit_id = up.parent_id)
    SELECT up.unit_id, up.level, up.code, up.name, l.name_rw, l.name_en FROM up JOIN ums_unit_levels l USING (level)
     ORDER BY depth DESC`, [unitId]);
  return r.rows;
}

/** a caller may read a unit inside their jurisdiction, or one of their own ancestors (to show "where am I") */
async function canRead(user, unitId) {
  return (await isWithin(unitId, user.unitId)) || (await isWithin(user.unitId, unitId));
}

router.get('/me', h(async (req) => ({
  userId: req.user.userId, username: req.user.username, role: req.user.role, isStaff: req.user.isStaff,
  leaderId: req.user.leaderId || null, unit: req.user.unitId ? await unitPath(req.user.unitId) : [],
  assignment: req.user.assignment,
  can_lead: await holdsLeadershipLine(req.user),   // may appoint / verify / end leaders (OD-03 aware)
})));

/**
 * change one's own password: the current password is required; wrong attempts count toward the login lockout
 * (5 failures -> 15 minutes), so this cannot be used to guess the password of an open session
 */
router.post('/me/password', h(async (req) => {
  const v = validate(req.body, {
    current_password: { type: 'string', required: true, max: 200 },
    new_password: { type: 'string', required: true, max: 100, pattern: /^.{8,}$/, message: 'at least 8 characters' },
    confirm_password: { type: 'string', required: true, max: 100 } });
  if (v.new_password !== v.confirm_password) throw bad('The passwords do not match', { confirm_password: 'does not match' });
  const u = (await pool.query('SELECT usr_password, usr_locked_until > now() AS locked FROM ums_users WHERE usr_id = $1', [req.user.userId])).rows[0];
  if (u.locked) throw forbidden('Too many wrong attempts; try again in 15 minutes');
  const stored = String(u.usr_password);
  if (!/^\$2[aby]\$/.test(stored) || !(await bcrypt.compare(v.current_password, stored))) {
    await pool.query(`UPDATE ums_users SET usr_failed_logins = usr_failed_logins + 1,
        usr_locked_until = CASE WHEN usr_failed_logins + 1 >= 5 THEN now() + interval '15 minutes' ELSE usr_locked_until END WHERE usr_id = $1`,
    [req.user.userId]);
    await audit(req, 'password.change_failed', 'user', req.user.userId);
    throw bad('The current password is wrong', { current_password: 'wrong password' });
  }
  if (v.new_password === v.current_password) throw bad('Choose a new password', { new_password: 'same as the current password' });
  const { usr_password_changed_at: at } = (await pool.query(`UPDATE ums_users SET usr_password = $2, usr_password_changed_at = now(), usr_failed_logins = 0,
       usr_locked_until = NULL WHERE usr_id = $1 RETURNING usr_password_changed_at`, [req.user.userId, hash(v.new_password)])).rows[0];
  req.session.iat = at.getTime();   // every other session of this account ends; the one that changed it stays
  await audit(req, 'password.change', 'user', req.user.userId);
  return { changed: true };
}));

router.get('/unit-levels', h(async () => (await pool.query('SELECT level, rank, name_rw, name_en, legacy_table IS NOT NULL AS legacy FROM ums_unit_levels ORDER BY rank')).rows));

router.post('/unit-levels', requireRole('SystemAdmin'), h(async (req) => {
  const v = validate(req.body, {
    level: { type: 'string', required: true, max: 30, pattern: /^[a-z_]+$/, message: 'lower-case letters and _ only' },
    rank: { type: 'int', required: true, min: 1, max: 1000 },
    name_rw: { type: 'string', required: true, max: 60 }, name_en: { type: 'string', required: true, max: 60 } });
  const r = await pool.query('INSERT INTO ums_unit_levels (level, rank, name_rw, name_en) VALUES ($1,$2,$3,$4) RETURNING *',
    [v.level, v.rank, v.name_rw, v.name_en]);
  await audit(req, 'unit_level.create', 'unit_level', v.level, v);
  return r.rows[0];
}));

router.get('/units/:id', h(async (req) => {
  const id = Number(req.params.id);
  if (!(await canRead(req.user, id))) throw forbidden();
  const path = await unitPath(id);
  if (!path.length) throw notFound('Unit');
  return { ...path[path.length - 1], path };
}));

router.get('/units/:id/children', h(async (req) => {
  const id = Number(req.params.id);
  if (!(await isWithin(id, req.user.unitId))) throw forbidden();
  return (await pool.query(`SELECT u.unit_id, u.level, u.code, u.name, l.name_rw, l.name_en,
      (SELECT count(*)::int FROM ums_admin_units c WHERE c.parent_id = u.unit_id) AS children
      FROM ums_admin_units u JOIN ums_unit_levels l USING (level) WHERE u.parent_id = $1 ORDER BY l.rank, u.name`, [id])).rows;
}));

/** create a unit under a parent inside the caller's jurisdiction; the new level must rank below the parent's */
router.post('/units', h(async (req) => {
  if (!req.user.isStaff || ['Isibo', 'Imibereho', 'Iterambere', 'Umutekano'].includes(req.user.role)) throw forbidden();
  const v = validate(req.body, {
    parent_id: { type: 'int', required: true }, level: { type: 'string', required: true, max: 30 },
    code: { type: 'int', required: true, min: 1 }, name: { type: 'string', required: true, max: 100 } });
  // villages are managed by the Village module: controlled creation, history, approval (VIL-07)
  if (v.level === 'village') throw forbidden('Create villages through /villages (or a village request)');
  if (!(await isWithin(v.parent_id, req.user.unitId))) throw forbidden('The parent unit is outside your jurisdiction');
  const parent = (await pool.query(`SELECT u.*, l.rank FROM ums_admin_units u JOIN ums_unit_levels l USING (level) WHERE unit_id = $1`, [v.parent_id])).rows[0];
  if (!parent) throw notFound('Parent unit');
  const lvl = (await pool.query('SELECT * FROM ums_unit_levels WHERE level = $1', [v.level])).rows[0];
  if (!lvl) throw bad('Unknown level', { level: 'unknown' });
  if (lvl.rank <= parent.rank) throw bad(`A ${v.level} cannot be placed under a ${parent.level}`, { level: 'must rank below the parent' });
  const exists = (await pool.query('SELECT 1 FROM ums_admin_units WHERE level = $1 AND code = $2', [v.level, v.code])).rowCount;
  if (exists) throw conflict(`A ${v.level} with code ${v.code} already exists`);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let unitId;
    if (LEGACY_INSERT[v.level]) {
      if (parent.level !== LEGACY_PARENT[v.level]) throw bad(`A ${v.level} must be placed directly under a ${LEGACY_PARENT[v.level]}`, { parent_id: 'wrong level' });
      if (v.name.length > LEGACY_NAME_MAX[v.level]) throw bad('Name too long', { name: `at most ${LEGACY_NAME_MAX[v.level]} characters` });
      if (v.code > 2147483647) throw bad('Code too large', { code: 'too large' });
      const [sql, params] = LEGACY_INSERT[v.level](v.code, v.name, Number(parent.code));
      await client.query(sql, params);
      // the trigger links the parent by legacy code; when the parent is a new-style unit, link it explicitly
      unitId = (await client.query('UPDATE ums_admin_units SET parent_id = $1 WHERE level = $2 AND code = $3 RETURNING unit_id',
        [parent.unit_id, v.level, v.code])).rows[0].unit_id;
    } else {
      unitId = (await client.query('INSERT INTO ums_admin_units (level, code, name, parent_id) VALUES ($1,$2,$3,$4) RETURNING unit_id',
        [v.level, v.code, v.name, parent.unit_id])).rows[0].unit_id;
    }
    await client.query('COMMIT');
    await audit(req, 'unit.create', 'unit', unitId, v, unitId);
    return { unit_id: unitId, ...v };
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}));

module.exports = router;
module.exports.unitPath = unitPath;
