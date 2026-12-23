'use strict';
// Port of application/models/Mod_Umudugudu.php
const { pool, rows, rowsOrFalse, insert, AGE_YEARS, AGE_MONTHS, AGE_DAYS } = require('../db');
const { gmdate } = require('../lib/php');
const { hash } = require('./passwords');

const orNull = (r) => (r.length ? r : null);

/** getIgiceriPayed / getIsukuPayed / getUmutekanoPayed share one algorithm (identical in the original).
 *  NOTE: the original overwrites $payed / $notPayed on every iteration (only the last leader's result
 *  survives) - that behaviour is preserved on purpose. */
async function getPayed(cfg, village_id, year, month) {
  const leaders = await rows('SELECT * FROM ums_leaders WHERE ldr_village_code = $1 ORDER BY ldr_leader_id', [village_id]);
  let payed = [];
  let notPayed = [];
  for (const row of leaders) {
    const res = await rows(
      `SELECT * FROM ${cfg.table} JOIN ums_leaders ON ${cfg.leader} = ldr_leader_id
        WHERE ${cfg.leader} = $1 AND ${cfg.year} = $2 AND ${cfg.months} LIKE $3`,
      [row.ldr_leader_id, year, '%' + String(month).replace(/[\\%_]/g, '\\$&') + '%']);
    if (res.length > 0) payed = res;
    else notPayed = await rows('SELECT * FROM ums_leaders WHERE ldr_leader_id = $1', [row.ldr_leader_id]);
  }
  return [payed, notPayed];
}

module.exports = {
  // Jurisdiction (2026-12-22): every list below is limited to the leader's village. The original used an undefined
  // $village_id here ("ldr_village_code IS NULL", always empty) and returned every row of the database elsewhere.
  abaturage: (village) => rowsOrFalse(
    `SELECT *, ${AGE_YEARS('ldr_dob')} AS age, ${AGE_MONTHS('ldr_dob')} AS mnth, ${AGE_DAYS('ldr_dob')} AS dy
       FROM ums_leaders JOIN ums_category ON ldr_category_code = cat_cotegory_code WHERE ldr_village_code = $1 ORDER BY ldr_leader_id`, [village]),
  // announcements (ums_amatangazo) belong to an Isibo; a leader sees those of the Isibo of their own village only
  amatangazoAll: (village) => rowsOrFalse(
    `SELECT a.* FROM ums_amatangazo a JOIN ums_isibo i ON i.isibo_code = a.ama_isibo WHERE i.isibo_village_code = $1 ORDER BY a.ama_id DESC`, [village]),
  amatangazoOne: (id, village) => rowsOrFalse(
    `SELECT * FROM ums_amatangazo a JOIN ums_admin ON a.ama_created_by = adm_user_id JOIN ums_isibo i ON i.isibo_code = a.ama_isibo
      WHERE a.ama_id = $1 AND i.isibo_village_code = $2`, [id, village]),
  abashyitsi: (village) => rowsOrFalse('SELECT * FROM ums_guests JOIN ums_leaders ON gue_ldr_id = ldr_leader_id WHERE ldr_village_code = $1 ORDER BY gue_id', [village]),
  selectIbyaranzwe: (id) => rowsOrFalse(
    `SELECT * FROM ums_amatangazo JOIN ums_admin ON ama_created_by = adm_id JOIN ums_isibo ON ama_isibo = isibo_code
      WHERE isibo_code = $1 AND ama_category = 'ayaleta' ORDER BY ama_id DESC`, [id]),
  // reports (kuranga) of the households of this village only, without the reporters' personal data (was: all, SELECT *)
  selectAmatangazo: (village) => rowsOrFalse(
    'SELECT ann_id, ann_title, ann_body, ann_pic, ann_created_date, ldr_firstname, ldr_lastname FROM ums_announcement JOIN ums_leaders ON ann_leader_id = ldr_leader_id WHERE ldr_village_code = $1 ORDER BY ann_id DESC', [village]),
  selectAdmin: (village_id) => rowsOrFalse(
    `SELECT * FROM ums_admin JOIN ums_users ON adm_user_id = usr_id JOIN ums_isibo ON usr_isibo = isibo_code
       JOIN ums_roles ON usr_roles_id = roles_id WHERE adm_village_code = $1 ORDER BY adm_id`, [village_id]),
  selectUmuganda: (village) => rowsOrFalse('SELECT * FROM ums_umuganda WHERE umg_village = $1 ORDER BY umg_id', [village]),
  itangazo(t, b, p, isibo, owner) {
    return insert('ums_amatangazo', {
      ama_title: t, ama_desc: b, ama_file: p, ama_category: 'ayaleta', ama_isibo: isibo, ama_created_by: owner,
      ama_created_on: gmdate('l jFY h:i:s A') });
  },
  async selectForAnn(id = 12) {
    const r = await rows(
      `SELECT * FROM ums_admin JOIN ums_users ON adm_user_id = usr_id JOIN ums_isibo ON usr_isibo = isibo_code WHERE usr_id = $1`, [id]);
    return r.length ? r : false;
  },
  viewAdmin: (id) => rowsOrFalse('SELECT * FROM ums_admin JOIN ums_users ON adm_user_id = usr_id WHERE adm_id = $1', [id]),
  async insertAdmin(village_id, firstname, lastname, nid, phone, isibo) {
    const userId = await insert('ums_users', {
      usr_username: nid, usr_password: hash(123), usr_roles_id: 3, usr_isibo: isibo }, 'usr_id');
    await insert('ums_admin', {
      adm_firstname: firstname, adm_lastname: lastname, adm_nid: nid, adm_phone: phone,
      adm_village_code: parseInt(village_id, 10), adm_user_id: userId });
  },
  insertAkagoroba: (village_id, title, desc, participant) => insert('ums_parent_evening', {
    pare_title: title, pare_descrption: desc, pare_participant: participant, pare_italiki: new Date().toISOString().slice(0, 10), pare_file: '',
    village_code: village_id }),
  // original hard-coded isibo_village_code 1: the isibo now belongs to the leader's own village
  insertIsibo: (isibo_name, isibo_code, village) => insert('ums_isibo', {
    isibo_code, isibo_name, isibo_village_code: village }),
  // the original saved every record in village 1 (so the leader of village 1 saw everybody's): it belongs to the leader's own village
  insertUmuganda: (village, title, description, itariki, abitabiriye, abagore, abagabo, urubyiruko, agaciro) => insert('ums_umuganda', {
    umg_title: title, umg_description: description, umg_date: itariki, umg_participant: abitabiriye, umg_abagore: abagore,
    umg_abagabo: abagabo, umg_urubyiruko: urubyiruko, umg_agaciro: agaciro, umg_amafoto: 1, umg_village: village }),
  async updateAdmin(firstname, lastname, nid, phone, id, isibo, user) {
    await pool.query('UPDATE ums_admin SET adm_firstname=$1, adm_lastname=$2, adm_nid=$3, adm_phone=$4 WHERE adm_id=$5',
      [firstname, lastname, nid, phone, id]);
    await pool.query('UPDATE ums_users SET usr_isibo=$1 WHERE usr_id=$2', [isibo, user]);
  },
  // The PHP original had its WHERE clause commented out (changed every user's password and reset every usr_isibo to 1).
  // Fixed: only the given user's password changes. Returns the change time (sessions issued before it end), or null
  // when that user does not exist.
  async updatePassword(userId, password) {
    if (userId == null || userId === '') throw new Error('updatePassword: no user id');
    const r = await pool.query('UPDATE ums_users SET usr_password=$1, usr_password_changed_at = now() WHERE usr_id=$2 RETURNING usr_password_changed_at',
      [hash(password), userId]);
    return r.rowCount === 1 ? r.rows[0].usr_password_changed_at : null;
  },
  selectCategory: () => rowsOrFalse('SELECT * FROM ums_category ORDER BY cat_cotegory_code'),
  selectInsurance: () => rowsOrFalse('SELECT * FROM ums_ubwishingizi ORDER BY ubw_id'),
  selectFamily: (village) => rowsOrFalse('SELECT * FROM ums_leaders WHERE ldr_village_code = $1 ORDER BY ldr_leader_id', [village]),
  selectAkagoroba: (village) => rowsOrFalse('SELECT * FROM ums_parent_evening WHERE village_code = $1 ORDER BY pare_id', [village]),
  selectFamily1: (id) => rowsOrFalse('SELECT * FROM ums_leaders WHERE ldr_leader_id = $1', [id]),
  selectFamilyDetails: (id) => rowsOrFalse(
    'SELECT * FROM ums_members JOIN ums_leaders ON mbr_leader_id = ldr_leader_id WHERE mbr_leader_id = $1 ORDER BY mbr_member_id', [id]),
  selectPeople: (g, village) => rowsOrFalse('SELECT * FROM ums_leaders WHERE ldr_gender = $1 AND ldr_village_code = $2 ORDER BY ldr_leader_id', [g, village]),
  selectYouth: (village) => rowsOrFalse(`SELECT *, ${AGE_YEARS('ldr_dob')} AS age FROM ums_leaders WHERE ldr_village_code = $1 ORDER BY ldr_leader_id`, [village]),
  /** is this ums_admin row (committee member) in the given village? */
  adminInVillage: async (adm_id, village) => (await rows('SELECT 1 FROM ums_admin WHERE adm_id = $1 AND adm_village_code = $2', [adm_id, village])).length > 0,
  async selectAmasibo(village_id) {
    return orNull(await rows('SELECT * FROM ums_isibo WHERE isibo_village_code = $1 ORDER BY isibo_code', [village_id]));
  },
  getIgiceriPayed: (v, y, m) => getPayed({ table: 'ums_igiceri', leader: 'igiceri_leader_id', year: 'igiceri_year', months: 'igiceri_months' }, v, y, m),
  getIsukuPayed: (v, y, m) => getPayed({ table: 'ums_isuku', leader: 'isuku_leader_id', year: 'isuku_year', months: 'isuku_months' }, v, y, m),
  getUmutekanoPayed: (v, y, m) => getPayed({ table: 'ums_umutekano', leader: 'umt_leader_id', year: 'umt_year', months: 'umt_months' }, v, y, m),
  saveFile: (pic) => insert('test', { file: pic }),
};
