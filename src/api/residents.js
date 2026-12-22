'use strict';
/**
 * Residents and households (unique resident identity).
 * - Every resident has a permanent UMS number (mbr_resident_no). A 16-digit NID is optional and unique (DB trigger).
 * - Staff see residents of households inside their jurisdiction; a family sees its own household.
 * - NIDs are masked for anyone who is not staff of that jurisdiction (privacy).
 */
const express = require('express');
const { registerHousehold, addMember, nidConflict, REGISTRARS, NID, PHONE } = require('../services/households');
const { HOUSEHOLDS_IN_UNIT, canAccessHousehold, isWithin } = require('../lib/auth');
const { pool, one } = require('./db');
const { h, validate, forbidden, notFound, bad, audit } = require('./http');

const router = express.Router();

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
router.post('/households', h(async (req) => registerHousehold(req, req.user, req.body)));

router.post('/households/:id/members', h(async (req) => addMember(req, req.user, req.params.id, req.body)));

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
