'use strict';
// Infrastructure records (shops, schools, clinics ...): created and updated by leaders, findable by residents across their Akagali.
const { pool } = require('../../db');
const audit = require('../../lib/audit');
const { P } = require('../../lib/authz/permissions');
const { communityScopeSql, isiboJurisdiction } = require('../../lib/authz');
const { forbidden, notFound, pageResult } = require('../../lib/http');
const { resolveIsibo, canView } = require('./access');
const attachments = require('./attachmentService');
const auditService = require('../admin/auditService');

const FROM = `FROM ums_infrastructure f JOIN ums_infrastructure_categories c ON c.ic_code = f.inf_category JOIN ums_isibo i ON i.isibo_code = f.inf_isibo_code
  JOIN ums_village v ON v.village_code = i.isibo_village_code JOIN ums_cell ce ON ce.c_cell_code = v.cell_code`;
const SEL = `f.*, c.ic_name, i.isibo_name, ce.c_cell_code, ce.c_cell_name`;
const shape = (r) => ({
  id: r.inf_id, name: r.inf_name, category: { code: r.inf_category, name: r.ic_name }, owner: r.inf_owner, contact: r.inf_contact, description: r.inf_description, status: r.inf_status,
  isibo: { code: r.inf_isibo_code, name: r.isibo_name }, akagali: { code: r.c_cell_code, name: r.c_cell_name }, created_at: r.inf_created_at, updated_at: r.inf_updated_at });
const jurOf = (r) => ({ scopeType: 'ISIBO', scopeId: r.inf_isibo_code, akagaliId: r.c_cell_code });

const categories = async () => (await pool.query('SELECT ic_code AS code, ic_name AS name FROM ums_infrastructure_categories ORDER BY ic_name')).rows;

async function load(db, id, lock) {
  return (await db.query(`SELECT ${SEL} ${FROM} WHERE f.inf_id = $1 ${lock ? 'FOR UPDATE OF f' : ''}`, [id])).rows[0];
}

async function create(tx, ctx, input) {
  const j = await resolveIsibo(tx, ctx.actor, P.INFRASTRUCTURE_MANAGE, input.isibo_code);
  if (!(await tx.query('SELECT 1 FROM ums_infrastructure_categories WHERE ic_code = $1', [input.category])).rowCount) throw notFound('Infrastructure category not found');
  const id = (await tx.query(
    `INSERT INTO ums_infrastructure (inf_isibo_code, inf_category, inf_name, inf_owner, inf_contact, inf_description, inf_created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING inf_id`,
    [j.scopeId, input.category, input.name, input.owner ?? null, input.contact ?? null, input.description ?? null, ctx.actor.userId])).rows[0].inf_id;
  const r = shape(await load(tx, id));
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'INFRASTRUCTURE_CREATED', entityType: 'INFRASTRUCTURE', entityId: id, newValues: r });
  return r;
}

const COLS = { name: 'inf_name', owner: 'inf_owner', contact: 'inf_contact', description: 'inf_description', status: 'inf_status', category: 'inf_category' };
async function update(tx, ctx, id, changes) {
  const r = await load(tx, id, true);
  if (!r || !canView(ctx.actor, P.INFRASTRUCTURE_READ, jurOf(r), 'akagali')) throw notFound('Infrastructure record not found');
  if (!ctx.actor.covers(P.INFRASTRUCTURE_MANAGE, jurOf(r))) throw forbidden();
  if (changes.category && !(await tx.query('SELECT 1 FROM ums_infrastructure_categories WHERE ic_code = $1', [changes.category])).rowCount) throw notFound('Infrastructure category not found');
  const sets = []; const vals = [id]; const oldV = {}; const newV = {};
  for (const [k, col] of Object.entries(COLS)) {
    if (changes[k] === undefined || changes[k] === r[col]) continue;
    vals.push(changes[k]); sets.push(`${col} = $${vals.length}`); oldV[k] = r[col]; newV[k] = changes[k];
  }
  if (!sets.length) return shape(r);
  await tx.query(`UPDATE ums_infrastructure SET ${sets.join(', ')}, inf_updated_at = now() WHERE inf_id = $1`, vals);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: changes.status === 'CLOSED' ? 'INFRASTRUCTURE_CLOSED' : 'INFRASTRUCTURE_UPDATED', entityType: 'INFRASTRUCTURE', entityId: id, reason: changes.reason, oldValues: oldV, newValues: newV });
  return shape(await load(tx, id));
}

async function list(actor, f, page) {
  const params = [];
  const where = [communityScopeSql(actor, P.INFRASTRUCTURE_READ, { cell: 'v.cell_code', isibo: 'f.inf_isibo_code' }, params, 'akagali')];
  const add = (sql, val) => { params.push(val); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.category) add('f.inf_category = ?', f.category);
  if (f.isibo_code !== undefined) add('f.inf_isibo_code = ?', f.isibo_code);
  if (f.akagali_code !== undefined) add('v.cell_code = ?', f.akagali_code);
  add('f.inf_status = ?', f.status || 'ACTIVE');
  if (f.q) { params.push(`%${f.q.replace(/[\\%_]/g, '\\$&')}%`); where.push(`f.inf_name ILIKE $${params.length}`); }
  const w = where.join(' AND ');
  const total = (await pool.query(`SELECT count(*)::int n ${FROM} WHERE ${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(`SELECT ${SEL} ${FROM} WHERE ${w} ORDER BY f.inf_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows.map(shape), total, page);
}

async function get(actor, id) {
  const r = await load(pool, id);
  if (!r || !canView(actor, P.INFRASTRUCTURE_READ, jurOf(r), 'akagali')) throw notFound('Infrastructure record not found');
  return { ...shape(r), photos: await attachments.list(actor, 'INFRASTRUCTURE', id) };
}

async function history(actor, id, page) {
  await get(actor, id);
  return auditService.list({ entityType: 'INFRASTRUCTURE', entityId: id }, page);
}

attachments.register('INFRASTRUCTURE', {
  async access(db, actor, id, write) {
    const r = await load(db, id);
    if (!r) return false;
    return write ? actor.covers(P.INFRASTRUCTURE_MANAGE, jurOf(r)) : canView(actor, P.INFRASTRUCTURE_READ, jurOf(r), 'akagali');
  } });

module.exports = { categories, create, update, list, get, history, isiboJurisdiction };
