'use strict';
/**
 * Residents and households (unique resident identity).
 * - Every resident has a permanent UMS number (mbr_resident_no). A 16-digit NID is optional and unique (DB trigger).
 * - Staff see residents of households inside their jurisdiction; a family sees its own household.
 * - NIDs are masked for anyone who is not staff of that jurisdiction (privacy).
 */
const express = require('express');
const { hash } = require('../models/passwords');
const { HOUSEHOLDS_IN_UNIT, canAccessHousehold, unitByLevelCode, isWithin } = require('../lib/auth');
const { pool, tx, one } = require('./db');
const { h, validate, forbidden, notFound, bad, conflict, audit } = require('./http');

const router = express.Router();
const NID = { type: 'string', pattern: /^\d{16}$/, message: 'national ID must have 16 digits' };
const PHONE = { type: 'string', max: 20, pattern: /^\+?\d{9,15}$/, message: 'invalid phone number' };
const REGISTRARS = ['Isibo', 'Admin', 'SystemAdmin'];

const mask = (nid) => (nid && /^\d{16}$/.test(nid) ? '************' + nid.slice(-4) : nid || null);
function residentOut(r, fullNid) {
  return {
    resident_no: r.mbr_resident_no, firstname: r.mbr_firstname, lastname: r.mbr_lastname, gender: r.mbr_gender,
    dob: r.mbr_dob, nid: fullNid ? (r.mbr_nid || null) : mask(r.mbr_nid), phone: r.mbr_phone || null, email: r.mbr_email || null,
    relationship: r.mbr_relationship, status: r.mbr_status, household_id: r.mbr_leader_id, insurance_id: r.mbr_insurance,
    insurance: r.ubw_name || null, village_code: r.ldr_village_code, isibo_code: r.usr_isibo == null ? null : r.usr_isibo,
  };
}
const RESIDENT_SELECT = `SELECT m.*, l.ldr_village_code, hu.usr_isibo, w.ubw_name FROM ums_members m
  JOIN ums_leaders l ON l.ldr_leader_id = m.mbr_leader_id LEFT JOIN ums_users hu ON hu.usr_id = l.ldr_used_id
  LEFT JOIN ums_ubwishingizi w ON w.ubw_id = m.mbr_insurance`;

/** turns the NID trigger's error into a 409 with the existing resident number */
const nidConflict = (e) => (e.code === 'P0001' && /already registered/.test(e.message) ? conflict(e.message.replace(/^UMS:\s*/, '')) : e);

/** reference lists for forms */
router.get('/reference', h(async () => ({
  categories: (await pool.query('SELECT cat_cotegory_code AS code, cat_category_name AS name FROM ums_category ORDER BY cat_cotegory_code')).rows,
  insurances: (await pool.query('SELECT ubw_id AS id, ubw_name AS name FROM ums_ubwishingizi ORDER BY ubw_id')).rows,
})));

router.get('/residents', h(async (req) => {
  if (!req.user.isStaff) throw forbidden();
  const q = validate(req.query, {
    q: { type: 'string', max: 60 }, unit_id: { type: 'int' }, status: { type: 'enum', values: ['active', 'moved', 'deceased'] },
    limit: { type: 'int', min: 1, max: 200, default: 50 }, offset: { type: 'int', min: 0, default: 0 } });
  const unit = q.unit_id || req.user.unitId;
  if (!(await isWithin(unit, req.user.unitId))) throw forbidden('That unit is outside your jurisdiction');
  const params = [unit];
  let where = `m.mbr_leader_id IN (${HOUSEHOLDS_IN_UNIT})`;
  if (q.q) {
    params.push('%' + q.q.replace(/[\\%_]/g, '\\$&') + '%');
    const p = `$${params.length}`;
    where += ` AND ((m.mbr_firstname || ' ' || m.mbr_lastname) COLLATE "C" ILIKE ${p} OR m.mbr_resident_no COLLATE "C" ILIKE ${p}
               OR m.mbr_nid COLLATE "C" LIKE ${p} OR m.mbr_phone COLLATE "C" LIKE ${p})`;
  }
  if (q.status) { params.push(q.status); where += ` AND m.mbr_status = $${params.length}`; }
  const total = (await pool.query(`SELECT count(*)::int n FROM ums_members m WHERE ${where}`, params)).rows[0].n;
  const rows = (await pool.query(`${RESIDENT_SELECT} WHERE ${where} ORDER BY m.mbr_lastname, m.mbr_firstname
    LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, q.limit, q.offset])).rows;
  return { total, items: rows.map((r) => residentOut(r, true)) };
}));

router.get('/residents/duplicates', h(async (req) => {
  if (!req.user.isStaff) throw forbidden();
  const rows = (await pool.query(`SELECT d.* FROM ums_identity_duplicates d
     WHERE EXISTS (SELECT 1 FROM unnest(d.households) hh WHERE hh IN (${HOUSEHOLDS_IN_UNIT})) ORDER BY d.nid`, [req.user.unitId])).rows;
  return rows;
}));

router.post('/residents/duplicates/:nid/review', h(async (req) => {
  if (!req.user.isStaff || !REGISTRARS.includes(req.user.role)) throw forbidden();
  const v = validate(req.body, { decision: { type: 'enum', required: true, values: ['different_people', 'same_person', 'data_error'] },
    note: { type: 'string', required: true, max: 1000 } });
  const dup = await one(pool, `SELECT d.* FROM ums_identity_duplicates d WHERE d.nid = $1
     AND EXISTS (SELECT 1 FROM unnest(d.households) hh WHERE hh IN (${HOUSEHOLDS_IN_UNIT.replace(/\$1/g, '$2')}))`, [req.params.nid, req.user.unitId]);
  if (!dup) throw notFound('Duplicate');
  await pool.query(`INSERT INTO ums_identity_reviews (nid, decision, note, reviewed_by) VALUES ($1,$2,$3,$4)
    ON CONFLICT (nid) DO UPDATE SET decision = EXCLUDED.decision, note = EXCLUDED.note, reviewed_by = EXCLUDED.reviewed_by, reviewed_at = now()`,
  [req.params.nid, v.decision, v.note, req.user.userId]);
  await audit(req, 'identity.review', 'nid', mask(req.params.nid), { ...v, residents: dup.resident_nos });
  return { nid: req.params.nid, ...v };
}));

router.get('/residents/:no', h(async (req) => {
  const r = await one(pool, `${RESIDENT_SELECT} WHERE m.mbr_resident_no = $1`, [req.params.no]);
  if (!r || !(await canAccessHousehold(req.user, r.mbr_leader_id))) throw notFound('Resident');
  return residentOut(r, req.user.isStaff || req.user.leaderId === r.mbr_leader_id);
}));

router.get('/households/:id', h(async (req) => {
  if (!(await canAccessHousehold(req.user, req.params.id))) throw notFound('Household');
  const hh = await one(pool, `SELECT l.ldr_leader_id AS household_id, l.ldr_house AS house, l.ldr_village_code AS village_code,
      hu.usr_isibo AS isibo_code, l.ldr_category_code AS category_code, c.cat_category_name AS category
      FROM ums_leaders l LEFT JOIN ums_users hu ON hu.usr_id = l.ldr_used_id
      LEFT JOIN ums_category c ON c.cat_cotegory_code = l.ldr_category_code WHERE l.ldr_leader_id = $1`, [req.params.id]);
  const members = (await pool.query(`${RESIDENT_SELECT} WHERE m.mbr_leader_id = $1 ORDER BY (m.mbr_relationship = 'head') DESC, m.mbr_dob`, [req.params.id])).rows;
  return { ...hh, members: members.map((m) => residentOut(m, true)) };
}));

/** register a household: family login + household (ums_leaders) + head resident, in the registrar's jurisdiction */
router.post('/households', h(async (req) => {
  if (!REGISTRARS.includes(req.user.role)) throw forbidden();
  const v = validate(req.body, {
    isibo_code: { type: 'int', required: true }, house: { type: 'string', required: true, max: 20 },
    category_code: { type: 'int', required: true }, insurance_id: { type: 'int', required: true },
    firstname: { type: 'string', required: true, max: 20 }, lastname: { type: 'string', required: true, max: 20 },
    gender: { type: 'enum', required: true, values: ['male', 'female'] }, dob: { type: 'date', required: true },
    nid: { ...NID, required: true }, phone: { ...PHONE, required: true }, email: { type: 'string', max: 50, default: '' },
    username: { type: 'string', required: true, max: 100, pattern: /^[A-Za-z0-9._-]{3,}$/, message: 'letters, digits, . _ - (min 3)' },
    password: { type: 'string', required: true, max: 100, pattern: /^.{8,}$/, message: 'at least 8 characters' } });
  const isiboUnit = await unitByLevelCode('isibo', v.isibo_code);
  if (!isiboUnit || !(await isWithin(isiboUnit, req.user.unitId))) throw forbidden('That isibo is outside your jurisdiction');
  const isibo = await one(pool, 'SELECT isibo_village_code FROM ums_isibo WHERE isibo_code = $1', [v.isibo_code]);
  if (!(await one(pool, 'SELECT 1 FROM ums_category WHERE cat_cotegory_code = $1', [v.category_code]))) throw bad('Unknown category', { category_code: 'unknown' });
  if (!(await one(pool, 'SELECT 1 FROM ums_ubwishingizi WHERE ubw_id = $1', [v.insurance_id]))) throw bad('Unknown insurance', { insurance_id: 'unknown' });
  if (await one(pool, 'SELECT 1 FROM ums_users WHERE usr_username = $1', [v.username])) throw conflict('That username is taken');
  const headNid = await one(pool, `SELECT ldr_leader_id FROM ums_leaders WHERE ldr_nid COLLATE "C" = $1`, [v.nid]);
  if (headNid) throw conflict(`This person already heads household ${headNid.ldr_leader_id}`);
  try {
    const out = await tx(async (c) => {
      const role = await one(c, `SELECT roles_id FROM ums_roles WHERE roles_name = 'Family'`);
      const userId = (await one(c, `INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo, usr_password_changed_at)
        VALUES ($1,$2,$3,$4, now()) RETURNING usr_id`, [v.username, hash(v.password), role.roles_id, v.isibo_code])).usr_id;
      const leaderId = (await one(c, `INSERT INTO ums_leaders (ldr_firstname, ldr_lastname, ldr_phone, ldr_email, ldr_gender, ldr_dob, ldr_house,
          ldr_nid, ldr_village_code, ldr_used_id, ldr_category_code, ldr_insurance)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ldr_leader_id`,
      [v.firstname, v.lastname, v.phone, v.email, v.gender, v.dob, v.house, v.nid, isibo.isibo_village_code, userId, v.category_code, v.insurance_id])).ldr_leader_id;
      const head = await one(c, `INSERT INTO ums_members (mbr_firstname, mbr_lastname, mbr_phone, mbr_nid, mbr_email, mbr_dob, mbr_relationship,
          mbr_gender, mbr_leader_id, mbr_insurance) VALUES ($1,$2,$3,$4,$5,$6,'head',$7,$8,$9) RETURNING mbr_resident_no`,
      [v.firstname, v.lastname, v.phone, v.nid, v.email, v.dob, v.gender, leaderId, v.insurance_id]);
      return { household_id: leaderId, head_resident_no: head.mbr_resident_no, user_id: userId };
    });
    await audit(req, 'household.create', 'household', out.household_id, { isibo: v.isibo_code, head: out.head_resident_no }, isiboUnit);
    return out;
  } catch (e) { throw nidConflict(e); }
}));

router.post('/households/:id/members', h(async (req) => {
  if (!REGISTRARS.includes(req.user.role) || !(await canAccessHousehold(req.user, req.params.id))) throw forbidden();
  const v = validate(req.body, {
    firstname: { type: 'string', required: true, max: 30 }, lastname: { type: 'string', required: true, max: 50 },
    gender: { type: 'enum', required: true, values: ['male', 'female'] }, dob: { type: 'date', required: true },
    relationship: { type: 'string', required: true, max: 20 }, insurance_id: { type: 'int', required: true },
    nid: NID, phone: { ...PHONE }, email: { type: 'string', max: 50 } });
  if (v.relationship.toLowerCase() === 'head') throw bad('A household has one head', { relationship: 'head already exists' });
  const age = (Date.now() - Date.parse(v.dob)) / (365.25 * 24 * 3600 * 1000);
  if (age < 0) throw bad('Date of birth is in the future', { dob: 'in the future' });
  try {
    const r = await one(pool, `INSERT INTO ums_members (mbr_firstname, mbr_lastname, mbr_phone, mbr_nid, mbr_email, mbr_dob, mbr_relationship,
        mbr_gender, mbr_leader_id, mbr_insurance) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING mbr_resident_no`,
    [v.firstname, v.lastname, v.phone || '', v.nid || null, v.email || '', v.dob, v.relationship, v.gender, req.params.id, v.insurance_id]);
    await audit(req, 'resident.create', 'resident', r.mbr_resident_no, { household: Number(req.params.id) });
    return { resident_no: r.mbr_resident_no, household_id: Number(req.params.id), adult_without_nid: !v.nid && age >= 16 };
  } catch (e) { throw nidConflict(e); }
}));

router.patch('/residents/:no', h(async (req) => {
  const cur = await one(pool, 'SELECT * FROM ums_members WHERE mbr_resident_no = $1', [req.params.no]);
  if (!cur || !REGISTRARS.includes(req.user.role) || !(await canAccessHousehold(req.user, cur.mbr_leader_id))) throw notFound('Resident');
  const v = validate(req.body, {
    firstname: { type: 'string', max: 30 }, lastname: { type: 'string', max: 50 }, gender: { type: 'enum', values: ['male', 'female'] },
    dob: { type: 'date' }, nid: NID, phone: PHONE, email: { type: 'string', max: 50 }, insurance_id: { type: 'int' },
    status: { type: 'enum', values: ['active', 'moved', 'deceased'] }, reason: { type: 'string', max: 500 } });
  const map = { firstname: 'mbr_firstname', lastname: 'mbr_lastname', gender: 'mbr_gender', dob: 'mbr_dob', nid: 'mbr_nid',
    phone: 'mbr_phone', email: 'mbr_email', insurance_id: 'mbr_insurance', status: 'mbr_status' };
  const sets = []; const params = []; const changes = {};
  for (const [k, col] of Object.entries(map)) {
    if (v[k] === undefined) continue;
    params.push(v[k]); sets.push(`${col} = $${params.length}`);
    changes[k] = { from: k === 'nid' ? mask(cur[col]) : cur[col], to: k === 'nid' ? mask(v[k]) : v[k] };
  }
  if (!sets.length) throw bad('Nothing to change');
  if ((v.nid !== undefined || v.status !== undefined) && !v.reason) throw bad('A reason is required to change NID or status', { reason: 'required' });
  params.push(cur.mbr_member_id);
  try {
    await pool.query(`UPDATE ums_members SET ${sets.join(', ')} WHERE mbr_member_id = $${params.length}`, params);
  } catch (e) { throw nidConflict(e); }
  await audit(req, 'resident.update', 'resident', req.params.no, { changes, reason: v.reason || null });
  return { resident_no: req.params.no, changed: Object.keys(changes) };
}));

module.exports = router;
module.exports.mask = mask;
