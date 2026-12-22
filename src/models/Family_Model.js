'use strict';
// Port of application/models/Family_Model.php
const { pool, rows, insert } = require('../db');

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const orNull = (r) => (r.length ? r : null);

/** getCurrentUnixDate(): date_default_timezone_set('Africa/Kigali'); strtotime(date(...)) == now */
const getCurrentUnixDate = () => Math.floor(Date.now() / 1000);
/** date('Y') after the original switched the timezone to Africa/Kigali (UTC+2, no DST) */
const kigaliYear = () => new Date(Date.now() + 2 * 3600 * 1000).getUTCFullYear();

// The four payment kinds had four copy-pasted code paths in the original; only the names differ.
const KINDS = {
  umutekano: { table: 'ums_umutekano', leader: 'umt_leader_id', trx: 'umt_transaction_id', year: 'umt_year', pay: 'umt_pay_month', months: 'umt_months', date: 'umt_date' },
  isuku: { table: 'ums_isuku', leader: 'isuku_leader_id', trx: 'isuku_transaction_id', year: 'isuku_year', pay: 'isuku_pay_month', months: 'isuku_months', date: 'isuku_date' },
  ejoheza: { table: 'ums_ejoheza', leader: 'ejo_leader_id', trx: 'ejo_transaction_id', year: 'ejo_year', pay: 'ejo_pay_month', months: 'ejo_months', date: 'ejo_date' },
  igiceri: { table: 'ums_igiceri', leader: 'igiceri_leader_id', trx: 'igiceri_transaction_id', year: 'igiceri_year', pay: 'igiceri_pay_month', months: 'igiceri_months', date: 'igiceri_date' },
};

async function getByLeaderId(kind, leaderID) {
  const k = KINDS[kind];
  return orNull(await rows(
    `SELECT * FROM ${k.table} JOIN ums_transactions ON ${k.trx} = trs_id WHERE ${k.leader} = $1 ORDER BY ${k.date} DESC`, [leaderID]));
}

function saved(kind, leader_id, trs_id, year, pay_month, months, regDate) {
  const k = KINDS[kind];
  return insert(k.table, {
    [k.leader]: leader_id, [k.trx]: trs_id, [k.year]: year, [k.pay]: pay_month, [k.months]: months ?? null, [k.date]: regDate });
}

async function saveTrans(kind, leader_id, transaction, month) {
  const k = KINDS[kind];
  const regDate = getCurrentUnixDate();
  const q = await getByLeaderId(kind, leader_id);
  const transData = q ? q[0] : null;
  const arr = MONTHS;
  const chop = (s) => s.slice(0, -1);
  month = Number(month);

  if (transData == null) {
    const year = kigaliYear();
    let mons = '';
    if (month > 1) {
      for (let x = 0; x < month; x++) mons += (arr[x] ?? '') + ',';
      await saved(kind, leader_id, transaction, year, month, chop(mons), regDate);
    } else {
      await saved(kind, leader_id, transaction, year, month, 'January', regDate);
    }
  } else {
    const mon = Number(transData[k.pay]);
    const year = Number(transData[k.year]);
    let mons = '';
    if (mon + month > 12) {
      const newYear = year + 1;
      const newMonth = mon + month - 12;
      let prevMons = '';
      if (newMonth > 1) {
        for (let y = mon; y < mon + (month - newMonth); y++) prevMons += (arr[y] ?? '') + ',';
        for (let x = 0; x < newMonth; x++) mons += (arr[x] ?? '') + ',';
        await saved(kind, leader_id, transaction, year, 12, chop(prevMons), regDate);
        await saved(kind, leader_id, transaction, newYear, newMonth, chop(mons), regDate);
      } else {
        for (let y = mon; y < (month - newMonth); y++) prevMons += (arr[y] ?? '') + ',';
        const monthData = arr[newMonth];
        await saved(kind, leader_id, transaction, year, 12, chop(prevMons), regDate);
        await saved(kind, leader_id, transaction, newYear, newMonth, monthData, regDate);
      }
    } else if (month > 1) {
      for (let x = mon; x < mon + month; x++) mons += (arr[x] ?? '') + ',';
      await saved(kind, leader_id, transaction, year, mon + month, chop(mons), regDate);
    } else {
      const monthData = arr[mon + month];
      await saved(kind, leader_id, transaction, year, mon + month, monthData, regDate);
    }
  }
}

module.exports = {
  getCurrentUnixDate,
  getVillageByIsibo: async (isibo_id) => orNull(await rows('SELECT * FROM ums_isibo WHERE isibo_code = $1', [isibo_id])),
  getFamilyMembers: async (leaderID) => orNull(await rows('SELECT * FROM ums_members WHERE mbr_leader_id = $1 ORDER BY mbr_member_id', [leaderID])),
  getAmatangazo: async (isibo) => orNull(await rows(
    `SELECT * FROM ums_amatangazo JOIN ums_users ON ama_created_by = usr_id JOIN ums_admin ON adm_user_id = usr_id WHERE ama_isibo = $1 ORDER BY ama_id`, [isibo])),
  registerGuest: (leader_id, firstname, lastname, phone, nid, address, regDate) => insert('ums_guests', {
    gue_ldr_id: leader_id, gue_firstname: firstname, gue_lastname: lastname, gue_phone: phone, gue_nid: nid,
    gue_address: address, gue_registered_date: regDate }),
  getGuestsByLeaderId: async (leader_id) => orNull(await rows(
    'SELECT * FROM ums_guests WHERE gue_ldr_id = $1 ORDER BY gue_status ASC', [leader_id])),
  async dismissGuestById(guest_id, dismissDate) {
    await pool.query("UPDATE ums_guests SET gue_status = 'Dismissed', gue_dismissed_date = $1 WHERE gue_id = $2", [dismissDate, guest_id]);
    return true;
  },
  async getUmugandaReport(isibo) {
    const isiboData = await module.exports.getVillageByIsibo(isibo);
    if (isiboData == null) return null;
    return orNull(await rows('SELECT * FROM ums_umuganda WHERE umg_village = $1 ORDER BY umg_date DESC', [isiboData[0].isibo_village_code]));
  },
  // the village's lost-and-found board: reports of households whose isibo is in the family's own village
  // (village taken from the isibo, like getUmuganda), names only (was: every report, SELECT * incl. NID/phone)
  getAnnouncements: async (leaderId) => orNull(await rows(
    `SELECT ann_id, ann_title, ann_body, ann_pic, ann_created_date, ldr_firstname, ldr_lastname
       FROM ums_announcement JOIN ums_leaders ON ann_leader_id = ldr_leader_id
       JOIN ums_users ru ON ru.usr_id = ldr_used_id JOIN ums_isibo ri ON ri.isibo_code = ru.usr_isibo
      WHERE ri.isibo_village_code = (SELECT i.isibo_village_code FROM ums_leaders l JOIN ums_users u ON u.usr_id = l.ldr_used_id
                                       JOIN ums_isibo i ON i.isibo_code = u.usr_isibo WHERE l.ldr_leader_id = $1)
      ORDER BY ann_id`, [leaderId])),
  saveAnnouncement: (leader_id, title, body, pic, regDate) => insert('ums_announcement', {
    ann_leader_id: leader_id, ann_title: title, ann_body: body, ann_pic: pic, ann_created_date: regDate }),
  saveTransaction: (trs_id, leader_id, title, months, amount, regDate) => insert('ums_transactions', {
    trs_id, trs_leader_id: leader_id, trs_title: title, trs_months_count: months, trs_amount: amount, trs_date: regDate }),
  async updateTransaction(trs_id, status) {
    await pool.query('UPDATE ums_transactions SET trs_status = $1 WHERE trs_id = $2', [status, trs_id]);
    return true;
  },
  getUmutekanoByLeaderId: (id) => getByLeaderId('umutekano', id),
  getIsukuByLeaderId: (id) => getByLeaderId('isuku', id),
  getEjohezaByLeaderId: (id) => getByLeaderId('ejoheza', id),
  getIgiceriByLeaderId: (id) => getByLeaderId('igiceri', id),
  getTransactionById: async (t) => orNull(await rows('SELECT * FROM ums_transactions WHERE trs_id = $1', [t])),
  /** ownership checks (the original let any family dismiss any guest / open any invoice by id) */
  guestBelongsTo: async (gid, leader) => (await rows('SELECT 1 FROM ums_guests WHERE gue_id = $1 AND gue_ldr_id = $2', [gid, leader])).length > 0,
  transactionBelongsTo: async (trx, leader) => (await rows('SELECT 1 FROM ums_transactions WHERE trs_id = $1 AND trs_leader_id = $2', [trx, leader])).length > 0,
  saveUmutekanoTrans: (l, t, m) => saveTrans('umutekano', l, t, m),
  saveIsukuTrans: (l, t, m) => saveTrans('isuku', l, t, m),
  saveEjohezaTrans: (l, t, m) => saveTrans('ejoheza', l, t, m),
  saveIgiceriTrans: (l, t, m) => saveTrans('igiceri', l, t, m),
  async getInvoice(table, transaction) {
    const fk = table === 'isuku' ? 'isuku_transaction_id' : table === 'igiceri' ? 'igiceri_transaction_id'
      : table === 'ejoheza' ? 'ejo_transaction_id' : 'umt_transaction_id';
    // original builds the table name as 'ums_' . $table straight from the URL; restrict it to a plain identifier
    if (!/^[a-z_]+$/i.test(table)) return null;
    return orNull(await rows(`SELECT * FROM ums_${table} JOIN ums_transactions ON ${fk} = trs_id WHERE ${fk} = $1`, [transaction]));
  },
  // NB: the original query references columns that do not exist (vlg_code, sct_code, ...); kept as-is.
  getAddressByLeaderId: async (leader_id) => orNull(await rows(
    `SELECT * FROM ums_leaders JOIN ums_users ON ldr_used_id = usr_id JOIN ums_isibo ON usr_isibo = isibo_code
       JOIN ums_village ON isibo_village_code = vlg_code JOIN ums_cell ON vlg_cell_code = c_cell_code
       JOIN ums_sector ON c_sector_code = sct_code JOIN ums_district ON sct_district_code = d_code
       JOIN ums_province ON d_province_code = province_code WHERE ldr_leader_id = $1`, [leader_id])),
};
