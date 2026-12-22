'use strict';
// Akagali and Isibo unit listings, limited to the caller's jurisdiction (the missing pick-lists for forms).
const { pool } = require('../../db');
const { P } = require('../../lib/authz/permissions');
const { rowScopeSql } = require('../../lib/authz');
const { pageResult } = require('../../lib/http');

async function listAkagali(actor, f, page) {
  const params = [];
  const scope = rowScopeSql(actor, P.UNIT_READ, { cell: 'c.c_cell_code' }, params);
  const where = [scope];
  if (f.q) { params.push(`%${f.q.replace(/[\\%_]/g, '\\$&')}%`); where.push(`c.c_cell_name COLLATE "default" ILIKE $${params.length}`); }
  const w = where.join(' AND ');
  const total = (await pool.query(`SELECT count(*)::int n FROM ums_cell c WHERE ${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(
    `SELECT c.c_cell_code AS code, c.c_cell_name AS name,
        (SELECT count(*)::int FROM ums_isibo i JOIN ums_village v ON v.village_code = i.isibo_village_code WHERE v.cell_code = c.c_cell_code) AS isibo_count,
        COALESCE((SELECT json_agg(json_build_object('user_id', p.ap_user_id, 'name', trim(p.ap_first_name || ' ' || p.ap_last_name), 'status', p.ap_status) ORDER BY p.ap_user_id)
           FROM ums_user_roles ur JOIN ums_account_profiles p ON p.ap_user_id = ur.ur_user_id
          WHERE ur.ur_role_code = 'AKAGALI_LEADER' AND ur.ur_scope_id = c.c_cell_code AND ur.ur_ended_at IS NULL), '[]') AS leaders
       FROM ums_cell c WHERE ${w} ORDER BY c.c_cell_code LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows, total, page);
}

async function listIsibo(actor, f, page) {
  const params = [];
  const where = [rowScopeSql(actor, P.UNIT_READ, { cell: 'v.cell_code', isibo: 'i.isibo_code' }, params)];
  if (f.akagali_code !== undefined) { params.push(f.akagali_code); where.push(`v.cell_code = $${params.length}`); }
  if (f.q) { params.push(`%${f.q.replace(/[\\%_]/g, '\\$&')}%`); where.push(`i.isibo_name COLLATE "default" ILIKE $${params.length}`); }
  const w = where.join(' AND ');
  const base = `FROM ums_isibo i JOIN ums_village v ON v.village_code = i.isibo_village_code JOIN ums_cell c ON c.c_cell_code = v.cell_code WHERE ${w}`;
  const total = (await pool.query(`SELECT count(*)::int n ${base}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(
    `SELECT i.isibo_code AS code, i.isibo_name AS name, v.village_name AS village, c.c_cell_code AS akagali_code, c.c_cell_name AS akagali_name,
        COALESCE((SELECT json_agg(json_build_object('user_id', p.ap_user_id, 'name', trim(p.ap_first_name || ' ' || p.ap_last_name), 'status', p.ap_status) ORDER BY p.ap_user_id)
           FROM ums_user_roles ur JOIN ums_account_profiles p ON p.ap_user_id = ur.ur_user_id
          WHERE ur.ur_role_code = 'ISIBO_LEADER' AND ur.ur_scope_id = i.isibo_code AND ur.ur_ended_at IS NULL), '[]') AS leaders,
        (SELECT count(*)::int FROM ums_households h WHERE h.hh_isibo_code = i.isibo_code AND h.hh_status <> 'CLOSED') AS households
       ${base} ORDER BY i.isibo_code LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows.map((r) => ({ code: r.code, name: r.name, village: r.village, akagali: { code: r.akagali_code, name: r.akagali_name }, leaders: r.leaders, households: r.households })), total, page);
}

module.exports = { listAkagali, listIsibo };
