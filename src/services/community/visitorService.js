'use strict';
// Visitors: the household registers its visitors and marks them departed; leaders read the records of their jurisdiction.
const { pool } = require('../../db');
const audit = require('../../lib/audit');
const { P } = require('../../lib/authz/permissions');
const { rowScopeSql, householdJurisdiction } = require('../../lib/authz');
const { conflict, forbidden, invalid, notFound, pageResult } = require('../../lib/http');
const { maskNid } = require('../../lib/pii');

const FROM = `FROM ums_visitors x JOIN ums_households h ON h.hh_id = x.vis_household_id JOIN ums_isibo i ON i.isibo_code = h.hh_isibo_code JOIN ums_village v ON v.village_code = i.isibo_village_code`;
const shape = (x, full) => ({
  id: x.vis_id, household_id: x.vis_household_id, first_name: x.vis_first_name, last_name: x.vis_last_name, phone: x.vis_phone, origin: x.vis_origin,
  national_id: full ? x.vis_national_id : maskNid(x.vis_national_id), arrived_at: x.vis_arrived_at, departed_at: x.vis_departed_at, status: x.vis_status });

async function register(tx, ctx, input) {
  const hh = ctx.actor.householdId;
  const jur = hh ? await householdJurisdiction(hh, tx) : null;
  if (!jur || !ctx.actor.covers(P.HOUSEHOLD_MANAGE, jur)) throw forbidden('Only a Household Head can register visitors');
  if ((await tx.query('SELECT hh_status FROM ums_households WHERE hh_id = $1', [hh])).rows[0].hh_status !== 'ACTIVE') throw conflict('The household is not active');
  let arrived = null;
  if (input.arrived_at) {
    arrived = input.arrived_at;
    if (new Date(arrived) > new Date(Date.now() + 5 * 60000)) throw invalid({ arrived_at: 'cannot be in the future' });
  }
  const id = (await tx.query(
    `INSERT INTO ums_visitors (vis_household_id, vis_first_name, vis_last_name, vis_phone, vis_origin, vis_national_id, vis_arrived_at, vis_registered_by)
     VALUES ($1,$2,$3,$4,$5,$6, COALESCE($7::timestamptz, now()), $8) RETURNING vis_id`,
    [hh, input.first_name, input.last_name, input.phone ?? null, input.origin, input.national_id ?? null, arrived, ctx.actor.userId])).rows[0].vis_id;
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'VISITOR_REGISTERED', entityType: 'VISITOR', entityId: id, newValues: { household_id: hh, origin: input.origin, has_national_id: Boolean(input.national_id) } });
  return get(ctx.actor, id, tx);
}

async function depart(tx, ctx, id) {
  const x = (await tx.query('SELECT * FROM ums_visitors WHERE vis_id = $1 FOR UPDATE', [id])).rows[0];
  if (!x || ctx.actor.householdId !== x.vis_household_id) throw notFound('Visitor not found');
  if (x.vis_status === 'DEPARTED') throw conflict('This visitor is already marked as departed');
  await tx.query(`UPDATE ums_visitors SET vis_status = 'DEPARTED', vis_departed_at = now(), vis_departed_by = $2 WHERE vis_id = $1`, [id, ctx.actor.userId]);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'VISITOR_DEPARTED', entityType: 'VISITOR', entityId: id, oldValues: { status: 'PRESENT' }, newValues: { status: 'DEPARTED' } });
  return get(ctx.actor, id, tx);
}

function scope(actor, params) {
  const leader = rowScopeSql(actor, P.VISITOR_READ, { cell: 'v.cell_code', isibo: 'h.hh_isibo_code' }, params);
  let own = 'FALSE';
  if (actor.householdId !== null) { params.push(actor.householdId); own = `x.vis_household_id = $${params.length}`; }
  return `(${leader} OR ${own})`;
}

async function list(actor, f, page) {
  const params = [];
  const where = [scope(actor, params)];
  const add = (sql, val) => { params.push(val); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.status) add('x.vis_status = ?', f.status);
  if (f.isibo_code !== undefined) add('h.hh_isibo_code = ?', f.isibo_code);
  if (f.akagali_code !== undefined) add('v.cell_code = ?', f.akagali_code);
  if (f.from) add('x.vis_arrived_at >= ?', f.from);
  if (f.to) add('x.vis_arrived_at <= ?', f.to);
  if (f.q) { params.push(`%${f.q.replace(/[\\%_]/g, '\\$&')}%`); where.push(`(x.vis_first_name ILIKE $${params.length} OR x.vis_last_name ILIKE $${params.length})`); }
  const w = where.join(' AND ');
  const total = (await pool.query(`SELECT count(*)::int n ${FROM} WHERE ${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(`SELECT x.* ${FROM} WHERE ${w} ORDER BY x.vis_arrived_at DESC, x.vis_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows.map((x) => shape(x, actor.householdId === x.vis_household_id)), total, page);
}

async function get(actor, id, db = pool) {
  const params = [id];
  const x = (await db.query(`SELECT x.* ${FROM} WHERE x.vis_id = $1 AND ${scope(actor, params)}`, params)).rows[0];
  if (!x) throw notFound('Visitor not found');
  return shape(x, actor.householdId === x.vis_household_id);
}

module.exports = { register, depart, list, get };
