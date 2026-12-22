'use strict';
/**
 * Household registration and household members: one implementation for the JSON API (/api/v1/households) and the
 * legacy Isibo / Umudugudu forms, so both apply the same rules:
 *   - the registrar (Isibo, village leader, SystemAdmin) acts only inside their jurisdiction;
 *   - the household is placed in the village of its isibo (never a fixed village);
 *   - login account, household and head resident are created together or not at all (transaction);
 *   - usernames and heads' national IDs are unique; a 16-digit NID is optional for members (children have none) and
 *     unique (database trigger); an empty NID is stored as "no NID" (NULL).
 * Errors are HttpErrors (400 / 403 / 409) with per-field details.
 */
const { hash } = require('../models/passwords');
const { canAccessHousehold, unitByLevelCode, isWithin, audit } = require('../lib/auth');
const { pool, tx, one } = require('../api/db');
const { validate, forbidden, bad, conflict } = require('../api/http');

const NID = { type: 'string', pattern: /^\d{16}$/, message: 'national ID must have 16 digits' };
const PHONE = { type: 'string', max: 20, pattern: /^\+?\d{9,15}$/, message: 'invalid phone number' };
const REGISTRARS = ['Isibo', 'Admin', 'SystemAdmin'];

/** turns the NID trigger's error into a 409 with the existing resident number */
const nidConflict = (e) => (e.code === 'P0001' && /already registered/.test(e.message) ? conflict(e.message.replace(/^UMS:\s*/, '')) : e);

/** register a household: family login + household (ums_leaders) + head resident, in the registrar's jurisdiction */
async function registerHousehold(req, user, input) {
  if (!REGISTRARS.includes(user.role)) throw forbidden();
  const v = validate(input, {
    isibo_code: { type: 'int', required: true }, house: { type: 'string', required: true, max: 20 },
    category_code: { type: 'int', required: true }, insurance_id: { type: 'int', required: true },
    firstname: { type: 'string', required: true, max: 20 }, lastname: { type: 'string', required: true, max: 20 },
    gender: { type: 'enum', required: true, values: ['male', 'female'] }, dob: { type: 'date', required: true },
    nid: { ...NID, required: true }, phone: { ...PHONE, required: true }, email: { type: 'string', max: 50, default: '' },
    username: { type: 'string', required: true, max: 100, pattern: /^[A-Za-z0-9._-]{3,}$/, message: 'letters, digits, . _ - (min 3)' },
    password: { type: 'string', required: true, max: 100, pattern: /^.{8,}$/, message: 'at least 8 characters' } });
  const isiboUnit = await unitByLevelCode('isibo', v.isibo_code);
  if (!isiboUnit || !(await isWithin(isiboUnit, user.unitId))) throw forbidden('That isibo is outside your jurisdiction');
  const isibo = await one(pool, 'SELECT isibo_village_code FROM ums_isibo WHERE isibo_code = $1', [v.isibo_code]);
  if (!(await one(pool, 'SELECT 1 FROM ums_category WHERE cat_cotegory_code = $1', [v.category_code]))) throw bad('Unknown category', { category_code: 'unknown' });
  if (!(await one(pool, 'SELECT 1 FROM ums_ubwishingizi WHERE ubw_id = $1', [v.insurance_id]))) throw bad('Unknown insurance', { insurance_id: 'unknown' });
  if (await one(pool, 'SELECT 1 FROM ums_users WHERE usr_username = $1', [v.username])) throw conflict('That username is taken', { username: 'taken' });
  const headNid = await one(pool, `SELECT ldr_leader_id FROM ums_leaders WHERE ldr_nid COLLATE "C" = $1`, [v.nid]);
  if (headNid) throw conflict(`This person already heads household ${headNid.ldr_leader_id}`, { nid: 'already heads a household' });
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
}

/** add a member to a household the registrar may access */
async function addMember(req, user, householdId, input) {
  if (!REGISTRARS.includes(user.role) || !(await canAccessHousehold(user, householdId))) throw forbidden();
  const v = validate(input, {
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
    [v.firstname, v.lastname, v.phone || '', v.nid || null, v.email || '', v.dob, v.relationship, v.gender, householdId, v.insurance_id]);
    await audit(req, 'resident.create', 'resident', r.mbr_resident_no, { household: Number(householdId) });
    return { resident_no: r.mbr_resident_no, household_id: Number(householdId), adult_without_nid: !v.nid && age >= 16 };
  } catch (e) { throw nidConflict(e); }
}

module.exports = { registerHousehold, addMember, nidConflict, REGISTRARS, NID, PHONE };
