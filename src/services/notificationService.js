'use strict';
/**
 * Notifications for every account type. One row per recipient (fan-out at write time): reading is always "my rows",
 * so what a user sees follows from who the event was addressed to (role + area), never from a filter the client sends.
 */
const { pool } = require('../db');

const shape = (r) => ({
  id: r.ntf_id, type: r.ntf_type, title: r.ntf_title, body: r.ntf_body, village_code: r.ntf_village_code, cell_code: r.ntf_cell_code,
  data: r.ntf_data, created_at: r.ntf_created_at, read_at: r.ntf_read_at });

/** Inserts one notification per recipient. `db` may be a pool or a transaction client (so it commits with the event). */
async function notify(db, userIds, { type, title, body, villageCode = null, cellCode = null, data = null, createdBy = null }) {
  const ids = [...new Set((userIds || []).map(Number).filter(Number.isInteger))];
  if (!ids.length) return 0;
  await db.query(
    `INSERT INTO ums_notifications (ntf_user_id, ntf_type, ntf_title, ntf_body, ntf_village_code, ntf_cell_code, ntf_data, ntf_created_by)
     SELECT u, $2, $3, $4, $5, $6, $7, $8 FROM unnest($1::int[]) AS u`,
    [ids, type, title, body, villageCode, cellCode, data === null ? null : JSON.stringify(data), createdBy]);
  return ids.length;
}

/** For hooks inside legacy pages: a failed notification must never break the page that caused it. */
async function safeNotify(userIds, entry) {
  try { return await notify(pool, userIds, entry); } catch (e) { console.error('notification failed', e.message); return 0; }
}

/** Active Akagali Leader accounts of a cell. */
async function akagaliLeaderIds(db, cellCode) {
  return (await db.query(
    `SELECT DISTINCT ur.ur_user_id AS id FROM ums_user_roles ur JOIN ums_account_profiles p ON p.ap_user_id = ur.ur_user_id
      WHERE ur.ur_role_code = 'AKAGALI_LEADER' AND ur.ur_scope_type = 'AKAGALI' AND ur.ur_scope_id = $1
        AND ur.ur_ended_at IS NULL AND p.ap_status = 'ACTIVE'`, [cellCode])).rows.map((r) => r.id);
}

/** Active Umudugudu Leader (role Admin) accounts of a village: by leadership assignment, or the legacy ums_admin row. */
async function villageLeaderIds(db, villageCode) {
  return (await db.query(
    `SELECT u.usr_id AS id FROM ums_users u JOIN ums_roles r ON r.roles_id = u.usr_roles_id AND r.roles_name = 'Admin'
      WHERE u.usr_status = 'active' AND (
        EXISTS (SELECT 1 FROM ums_admin a WHERE a.adm_user_id = u.usr_id AND a.adm_village_code = $1)
        OR EXISTS (SELECT 1 FROM ums_leadership_assignments la JOIN ums_admin_units au ON au.unit_id = la.unit_id
                    WHERE la.user_id = u.usr_id AND la.status = 'active' AND la.position = 'Admin' AND au.level = 'village' AND au.code = $1))`,
    [villageCode])).rows.map((r) => r.id);
}

async function cellOfVillage(db, villageCode) {
  const r = (await db.query('SELECT cell_code FROM ums_village WHERE village_code = $1', [villageCode])).rows[0];
  return r ? r.cell_code : null;
}

/** Tells the Akagali Leader(s) of the village's cell (hook for events raised in the village portals). */
async function notifyAkagaliOfVillage(villageCode, entry) {
  try {
    const cell = await cellOfVillage(pool, villageCode);
    if (cell == null) return 0;
    return await notify(pool, await akagaliLeaderIds(pool, cell), { ...entry, villageCode, cellCode: cell });
  } catch (e) { console.error('notification failed', e.message); return 0; }
}

async function list(userId, { unread = false, limit = 30, offset = 0 } = {}) {
  const where = unread ? 'AND ntf_read_at IS NULL' : '';
  const rows = (await pool.query(
    `SELECT * FROM ums_notifications WHERE ntf_user_id = $1 ${where} ORDER BY ntf_id DESC LIMIT $2 OFFSET $3`, [userId, limit, offset])).rows;
  const total = (await pool.query(`SELECT count(*)::int n FROM ums_notifications WHERE ntf_user_id = $1 ${where}`, [userId])).rows[0].n;
  return { data: rows.map(shape), total, unread: await unreadCount(userId) };
}
async function unreadCount(userId) {
  return (await pool.query('SELECT count(*)::int n FROM ums_notifications WHERE ntf_user_id = $1 AND ntf_read_at IS NULL', [userId])).rows[0].n;
}
/** Only the owner's own rows can be touched: another user's id simply matches nothing. */
async function markRead(userId, id) {
  return (await pool.query('UPDATE ums_notifications SET ntf_read_at = COALESCE(ntf_read_at, now()) WHERE ntf_id = $1 AND ntf_user_id = $2', [id, userId])).rowCount;
}
async function markAllRead(userId) {
  return (await pool.query('UPDATE ums_notifications SET ntf_read_at = now() WHERE ntf_user_id = $1 AND ntf_read_at IS NULL', [userId])).rowCount;
}

module.exports = { notify, safeNotify, notifyAkagaliOfVillage, akagaliLeaderIds, villageLeaderIds, cellOfVillage, list, unreadCount, markRead, markAllRead };
