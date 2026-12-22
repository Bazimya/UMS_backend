'use strict';
// Port of application/models/Mod_Isibo.php
const { rows, rowsOrFalse, insert, AGE_YEARS, AGE_MONTHS, AGE_DAYS } = require('../db');
const { gmdate } = require('../lib/php');
const { hash } = require('./passwords');

const orNull = async (p) => { const r = await p; return r.length ? r : null; };
// Jurisdiction (2026-12-22): lists are limited to households whose head's account belongs to the leader's isibo.
// The original returned every household / member / guest of the whole database.
const IN_ISIBO = 'JOIN ums_users hh_u ON hh_u.usr_id = ldr_used_id AND hh_u.usr_isibo = $1';
const LEADER_COLS = 'ums_leaders.*';

module.exports = {
  async registerHeader(fn, ln, dob, id, sex, ubu, isano, insur, phone, houseNumber, uname, password, isibo, email = 'none') {
    const userId = await insert('ums_users', {
      usr_username: uname, usr_password: hash(password), usr_roles_id: 2, usr_isibo: isibo }, 'usr_id');
    const leaderId = await insert('ums_leaders', {
      ldr_firstname: fn, ldr_lastname: ln, ldr_phone: phone, ldr_email: email, ldr_gender: sex, ldr_dob: dob, ldr_nid: id,
      ldr_profile: null, ldr_village_code: 2, ldr_insurance: insur, ldr_used_id: userId, ldr_category_code: ubu }, 'ldr_leader_id');
    await insert('ums_members', {
      mbr_firstname: fn, mbr_lastname: ln, mbr_phone: phone, mbr_email: email, mbr_gender: sex, mbr_dob: dob, mbr_nid: id,
      mbr_relationship: 'head', mbr_leader_id: leaderId, mbr_insurance: insur });
  },
  /** returns the new ums_ibikorwa_doc id (the original kept it in $this->DBNAME) */
  saveIgikorwa(name, vill, cont, desc, cat, owner) {
    return insert('ums_ibikorwa_doc', {
      ibi_name: name, ibi_village: vill, ibi_contact: cont, ibi_desc: desc, ibi_category: cat, ibi_owner: owner }, 'ibi_id');
  },
  registerMember(fname, lname, tel, nid, email, dob, isano, sex, id, ins) {
    return insert('ums_members', {
      mbr_firstname: fname, mbr_lastname: lname, mbr_phone: tel, mbr_nid: nid, mbr_email: email, mbr_dob: dob,
      mbr_insurance: ins, mbr_relationship: isano, mbr_gender: sex, mbr_leader_id: id });
  },
  saveFile(id, pic) {
    return insert('ums_ibikorwa_doc_file', { ibi_file_igikorwa: id, ibi_file_image: pic });
  },
  selectCategory: () => rowsOrFalse('SELECT * FROM ums_category ORDER BY cat_cotegory_code'),
  // NB: the original ignores $id and joins every user with its isibo
  // original ignored $id and used the first user of the database: now the logged-in user's own isibo
  isibo: (userId) => orNull(rows('SELECT isibo_code, isibo_name, isibo_village_code FROM ums_users JOIN ums_isibo ON usr_isibo = isibo_code WHERE usr_id = $1', [userId])),
  soma: (id) => orNull(rows('SELECT * FROM ums_amatangazo WHERE ama_id = $1', [id])),
  selectInsurance: () => rowsOrFalse('SELECT * FROM ums_ubwishingizi ORDER BY ubw_id'),
  umuganda: (village) => rowsOrFalse('SELECT * FROM ums_umuganda WHERE umg_village = $1 ORDER BY umg_id', [village]),
  abashyitsi: (isibo) => rowsOrFalse(`SELECT ums_guests.*, ${LEADER_COLS} FROM ums_guests JOIN ums_leaders ON gue_ldr_id = ldr_leader_id ${IN_ISIBO} ORDER BY gue_id`, [isibo]),
  selectFamily: (isibo) => rowsOrFalse(`SELECT ${LEADER_COLS} FROM ums_leaders ${IN_ISIBO} ORDER BY ldr_leader_id`, [isibo]),
  selectFamily1: (id) => rowsOrFalse('SELECT * FROM ums_leaders WHERE ldr_leader_id = $1', [id]),
  selectFamilyDetails: (id) => rowsOrFalse(
    `SELECT * FROM ums_members JOIN ums_leaders ON mbr_leader_id = ldr_leader_id
       JOIN ums_ubwishingizi ON mbr_insurance = ubw_id WHERE mbr_leader_id = $1 ORDER BY mbr_member_id`, [id]),
  selectPeaple: (g, isibo) => rowsOrFalse(`SELECT ${LEADER_COLS} FROM ums_leaders ${IN_ISIBO} WHERE ldr_gender = $2 ORDER BY ldr_leader_id`, [isibo, g]),
  selectYouth: () => rowsOrFalse(`SELECT *, ${AGE_YEARS('ldr_dob')} AS age FROM ums_leaders ORDER BY ldr_leader_id`),
  async selectForAnn(id = 12) {
    const r = await rows(
      `SELECT * FROM ums_admin JOIN ums_users ON adm_user_id = usr_id JOIN ums_isibo ON usr_isibo = isibo_code WHERE usr_id = $1`, [id]);
    return r.length ? r : false;
  },
  abaturage: (isibo) => rowsOrFalse(
    `SELECT ${LEADER_COLS}, ums_category.*, ums_ubwishingizi.*, ${AGE_YEARS('ldr_dob')} AS age, ${AGE_MONTHS('ldr_dob')} AS mnth, ${AGE_DAYS('ldr_dob')} AS dy
       FROM ums_leaders ${IN_ISIBO} JOIN ums_category ON ldr_category_code = cat_cotegory_code
       JOIN ums_ubwishingizi ON ldr_insurance = ubw_id ORDER BY ldr_leader_id`, [isibo]),
  amashuri: (id, cat) => rowsOrFalse(
    `SELECT * FROM ums_ibikorwa_doc JOIN ums_village ON ibi_village = village_code
      WHERE village_code = $1 AND ibi_category = $2 ORDER BY ibi_id`, [id, cat]),
  igikorwa: (id) => rowsOrFalse(
    'SELECT * FROM ums_ibikorwa_doc JOIN ums_village ON ibi_village = village_code WHERE ibi_id = $1', [id]),
  igikorwapic: (id) => rowsOrFalse('SELECT * FROM ums_ibikorwa_doc_file WHERE ibi_file_igikorwa = $1 ORDER BY ibi_file_id', [id]),
  amatangazoAll: () => rowsOrFalse('SELECT * FROM ums_amatangazo ORDER BY ama_id DESC'),
  amatangazoOne: (id) => rowsOrFalse(
    'SELECT * FROM ums_amatangazo JOIN ums_admin ON ama_created_by = adm_user_id WHERE ama_id = $1', [id]),
  ubudehe: (isibo) => rowsOrFalse(
    `SELECT ums_members.*, ${LEADER_COLS}, ums_category.* FROM ums_members JOIN ums_leaders ON mbr_leader_id = ldr_leader_id ${IN_ISIBO}
       JOIN ums_category ON ldr_category_code = cat_cotegory_code ORDER BY mbr_member_id`, [isibo]),
  ubwishingizi: (isibo) => rowsOrFalse(`SELECT ums_members.*, ums_ubwishingizi.* FROM ums_members JOIN ums_ubwishingizi ON mbr_insurance = ubw_id
       JOIN ums_leaders ON mbr_leader_id = ldr_leader_id ${IN_ISIBO} ORDER BY mbr_member_id`, [isibo]),
  selectChild: (isibo) => rowsOrFalse(`SELECT ums_members.*, ${AGE_YEARS('mbr_dob')} AS age FROM ums_members
       JOIN ums_leaders ON mbr_leader_id = ldr_leader_id ${IN_ISIBO} ORDER BY mbr_member_id`, [isibo]),
  itangazo(t, b, p, isibo, owner) {
    return insert('ums_amatangazo', {
      ama_title: t, ama_desc: b, ama_file: p, ama_category: 'ayaleta', ama_isibo: isibo, ama_created_by: owner,
      ama_created_on: gmdate('l jFY h:i:s A') });
  },
  selectIbyaranzwe: (id) => rowsOrFalse(
    `SELECT * FROM ums_amatangazo JOIN ums_admin ON ama_created_by = adm_id JOIN ums_isibo ON ama_isibo = isibo_code
      WHERE isibo_code = $1 AND ama_category = 'ayaleta' ORDER BY ama_id DESC`, [id]),
  selectAmatangazo: () => rowsOrFalse(
    'SELECT * FROM ums_announcement JOIN ums_leaders ON ann_leader_id = ldr_leader_id ORDER BY ann_id DESC'),
};
