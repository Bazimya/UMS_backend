'use strict';
// Community activities / Umuganda: date, description, achievements, participants, costs, photos, history (specification section 4-6).
const { pool } = require('../../db');
const audit = require('../../lib/audit');
const { P } = require('../../lib/authz/permissions');
const { communityScopeSql, isiboJurisdiction } = require('../../lib/authz');
const { conflict, forbidden, notFound, pageResult } = require('../../lib/http');
const { resolveIsibo, canView } = require('./access');
const attachments = require('./attachmentService');

const FROM = `FROM ums_community_activities a JOIN ums_isibo i ON i.isibo_code = a.act_isibo_code JOIN ums_village v ON v.village_code = i.isibo_village_code`;
const shape = (a) => ({
  id: a.act_id, isibo_code: a.act_isibo_code, kind: a.act_kind, title: a.act_title, description: a.act_description, date: a.act_date, achievements: a.act_achievements,
  participants: a.act_participants, women: a.act_women, men: a.act_men, youth: a.act_youth, cost: a.act_cost === null ? null : Number(a.act_cost), cost_note: a.act_cost_note,
  status: a.act_status, created_by: a.act_created_by, created_at: a.act_created_at, updated_at: a.act_updated_at });
const jur = async (db, a) => isiboJurisdiction(a.act_isibo_code, db);

async function create(tx, ctx, input) {
  const j = await resolveIsibo(tx, ctx.actor, P.ACTIVITY_MANAGE, input.isibo_code);
  const id = (await tx.query(
    `INSERT INTO ums_community_activities (act_isibo_code, act_kind, act_title, act_description, act_date, act_achievements, act_participants, act_women, act_men, act_youth, act_cost, act_cost_note, act_status, act_created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING act_id`,
    [j.scopeId, input.kind || 'UMUGANDA', input.title, input.description ?? null, input.date, input.achievements ?? null, input.participants ?? null, input.women ?? null, input.men ?? null,
      input.youth ?? null, input.cost ?? null, input.cost_note ?? null, input.status || 'PLANNED', ctx.actor.userId])).rows[0].act_id;
  const a = (await tx.query('SELECT * FROM ums_community_activities WHERE act_id = $1', [id])).rows[0];
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'ACTIVITY_CREATED', entityType: 'ACTIVITY', entityId: id, newValues: shape(a) });
  return shape(a);
}

const COLS = { title: 'act_title', description: 'act_description', date: 'act_date', achievements: 'act_achievements', participants: 'act_participants', women: 'act_women', men: 'act_men', youth: 'act_youth', cost: 'act_cost', cost_note: 'act_cost_note', status: 'act_status', kind: 'act_kind' };

async function update(tx, ctx, id, changes) {
  const a = (await tx.query('SELECT * FROM ums_community_activities WHERE act_id = $1 FOR UPDATE', [id])).rows[0];
  const j = a && await jur(tx, a);
  if (!a || !canView(ctx.actor, P.ACTIVITY_READ, j)) throw notFound('Activity not found');
  if (!ctx.actor.covers(P.ACTIVITY_MANAGE, j)) throw forbidden();
  const sets = []; const vals = [id]; const oldV = {}; const newV = {};
  for (const [k, col] of Object.entries(COLS)) {
    if (changes[k] === undefined) continue;
    const cur = a[col] instanceof Date ? a[col].toISOString().slice(0, 10) : (col === 'act_cost' && a[col] !== null ? Number(a[col]) : a[col]);
    if (cur === changes[k]) continue;
    vals.push(changes[k]); sets.push(`${col} = $${vals.length}`); oldV[k] = cur; newV[k] = changes[k];
  }
  if (!sets.length) return shape(a);
  const r = (await tx.query(`UPDATE ums_community_activities SET ${sets.join(', ')}, act_updated_at = now() WHERE act_id = $1 RETURNING *`, vals)).rows[0];
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'ACTIVITY_UPDATED', entityType: 'ACTIVITY', entityId: id, reason: changes.reason, oldValues: oldV, newValues: newV });
  return shape(r);
}

async function list(actor, f, page) {
  const params = [];
  const where = [communityScopeSql(actor, P.ACTIVITY_READ, { cell: 'v.cell_code', isibo: 'a.act_isibo_code' }, params)];
  const add = (sql, val) => { params.push(val); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.isibo_code !== undefined) add('a.act_isibo_code = ?', f.isibo_code);
  if (f.akagali_code !== undefined) add('v.cell_code = ?', f.akagali_code);
  if (f.status) add('a.act_status = ?', f.status);
  if (f.kind) add('a.act_kind = ?', f.kind);
  if (f.from) add('a.act_date >= ?', f.from);
  if (f.to) add('a.act_date <= ?', f.to);
  const w = where.join(' AND ');
  const total = (await pool.query(`SELECT count(*)::int n ${FROM} WHERE ${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(`SELECT a.* ${FROM} WHERE ${w} ORDER BY a.act_date DESC, a.act_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows.map(shape), total, page);
}

async function get(actor, id) {
  const a = (await pool.query('SELECT * FROM ums_community_activities WHERE act_id = $1', [id])).rows[0];
  if (!a || !canView(actor, P.ACTIVITY_READ, await jur(pool, a))) throw notFound('Activity not found');
  return { ...shape(a), photos: await attachments.list(actor, 'ACTIVITY', id) };
}

attachments.register('ACTIVITY', {
  async access(db, actor, id, write) {
    const a = (await db.query('SELECT act_isibo_code FROM ums_community_activities WHERE act_id = $1', [id])).rows[0];
    if (!a) return false;
    const j = await isiboJurisdiction(a.act_isibo_code, db);
    return write ? actor.covers(P.ACTIVITY_MANAGE, j) : canView(actor, P.ACTIVITY_READ, j);
  } });

module.exports = { create, update, list, get, conflict };
