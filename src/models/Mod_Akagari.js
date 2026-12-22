'use strict';
// Port of application/models/Mod_Akagari.php
const { rows, rowsOrFalse, insert, AGE_YEARS, AGE_MONTHS, AGE_DAYS } = require('../db');
const { hash } = require('./passwords');

const AGES = `${AGE_YEARS('ldr_dob')} AS age, ${AGE_MONTHS('ldr_dob')} AS mnth, ${AGE_DAYS('ldr_dob')} AS dy`;
const MEMBER_JOINS = `FROM ums_members
  JOIN ums_leaders ON mbr_leader_id = ldr_leader_id
  JOIN ums_category ON ldr_category_code = cat_cotegory_code
  JOIN ums_ubwishingizi ON mbr_insurance = ubw_id
  JOIN ums_village ON ldr_village_code = village_code
  JOIN ums_cell ON cell_code = c_cell_code`;

module.exports = {
  imidugudu: (id) => rowsOrFalse('SELECT * FROM ums_village JOIN ums_cell ON cell_code = c_cell_code WHERE c_cell_code = $1 ORDER BY village_code', [id]),
  akagali: (id) => rowsOrFalse('SELECT * FROM ums_village JOIN ums_cell ON cell_code = c_cell_code WHERE village_code = $1', [id]),
  umugandaAll: (id) => rowsOrFalse(
    `SELECT * FROM ums_umuganda JOIN ums_village ON umg_village = village_code JOIN ums_cell ON cell_code = c_cell_code WHERE c_cell_code = $1 ORDER BY umg_id`, [id]),
  umugandaOne: (id) => rowsOrFalse(
    'SELECT * FROM ums_umuganda JOIN ums_village ON umg_village = village_code WHERE village_code = $1 ORDER BY umg_id', [id]),
  ibikorwa: (id, cat) => rowsOrFalse(
    `SELECT * FROM ums_ibikorwa_doc JOIN ums_village ON ibi_village = village_code JOIN ums_cell ON cell_code = c_cell_code
      WHERE c_cell_code = $1 AND ibi_category = $2 ORDER BY ibi_id`, [id, cat]),
  selectF: (v) => rowsOrFalse(
    `SELECT * FROM ums_leaders JOIN ums_village ON ldr_village_code = village_code JOIN ums_cell ON cell_code = c_cell_code
      WHERE c_cell_code = $1 ORDER BY ldr_leader_id`, [v]),
  selectFamily1: (id) => rowsOrFalse('SELECT * FROM ums_leaders WHERE ldr_leader_id = $1', [id]),
  selectFamilyDetails: (id) => rowsOrFalse(
    `SELECT * FROM ums_members JOIN ums_leaders ON mbr_leader_id = ldr_leader_id JOIN ums_ubwishingizi ON mbr_insurance = ubw_id
      WHERE mbr_leader_id = $1 ORDER BY mbr_member_id`, [id]),
  abaturage: (v) => rowsOrFalse(`SELECT *, ${AGES} ${MEMBER_JOINS} WHERE c_cell_code = $1 ORDER BY mbr_member_id`, [v]),
  mudugudu: (v, id) => rowsOrFalse(
    `SELECT * FROM ums_members JOIN ums_leaders ON mbr_leader_id = ldr_leader_id JOIN ums_users ON ldr_used_id = usr_id
       JOIN ums_village ON ldr_village_code = village_code JOIN ums_cell ON cell_code = c_cell_code
      WHERE c_cell_code = $1 AND mbr_nid = $2 ORDER BY mbr_member_id`, [v, id]),
  selectPeaple: (cat, v) => rowsOrFalse(`SELECT *, ${AGES} ${MEMBER_JOINS} WHERE c_cell_code = $1 AND ldr_gender = $2 ORDER BY mbr_member_id`, [v, cat]),
  abana: (v) => rowsOrFalse(`SELECT *, ${AGES} ${MEMBER_JOINS} WHERE c_cell_code = $1 ORDER BY mbr_member_id`, [v]),
  abashyitsi: (v) => rowsOrFalse(
    `SELECT * FROM ums_guests JOIN ums_leaders ON gue_ldr_id = ldr_leader_id JOIN ums_village ON ldr_village_code = village_code
       JOIN ums_cell ON cell_code = c_cell_code WHERE c_cell_code = $1 ORDER BY gue_id`, [v]),
  // reports (kuranga) of households in this cell only, names only (was: Mod_Isibo's unscoped SELECT *)
  selectAmatangazo: (v) => rowsOrFalse(
    `SELECT ann_id, ann_title, ann_body, ann_pic, ann_created_date, ldr_firstname, ldr_lastname
       FROM ums_announcement JOIN ums_leaders ON ann_leader_id = ldr_leader_id JOIN ums_village ON ldr_village_code = village_code
       JOIN ums_cell ON cell_code = c_cell_code WHERE c_cell_code = $1 ORDER BY ann_id DESC`, [v]),
  abayobozi: (v, cat) => rowsOrFalse(
    `SELECT * FROM ums_admin JOIN ums_users ON adm_user_id = usr_id JOIN ums_village ON adm_village_code = village_code
       JOIN ums_cell ON cell_code = c_cell_code JOIN ums_roles ON usr_roles_id = roles_id
      WHERE c_cell_code = $1 AND roles_name = $2 ORDER BY adm_id`, [v, cat]),
  async mudugudu_save(fname, lname, nid, tel, vill, uname, isibo) {
    const userId = await insert('ums_users', {
      usr_username: uname, usr_password: hash(tel), usr_roles_id: 5, usr_isibo: isibo }, 'usr_id');
    await insert('ums_admin', {
      adm_firstname: fname, adm_lastname: lname, adm_nid: nid, adm_phone: tel, adm_village_code: vill, adm_user_id: userId });
  },
};
