'use strict';
// Read side of the audit log (writes go through src/lib/audit.js).
const { pool } = require('../../db');
const { pageResult } = require('../../lib/http');

const shape = (r) => ({
  id: r.audit_id, at: r.audit_at, actor: { user_id: r.audit_actor_id, name: r.audit_actor_name },
  action: r.audit_action, entity: { type: r.audit_entity_type, id: r.audit_entity_id }, reason: r.audit_reason,
  old_values: r.audit_old, new_values: r.audit_new, approval_id: r.audit_approval_id, incident_id: r.audit_incident_id });

/** filters: actorId, action, entityType, entityId, approvalId, incidentId, from, to */
async function list(filters, page, db = pool) {
  const params = [];
  const where = [];
  const add = (col, val, op = '=') => { params.push(val); where.push(`${col} ${op} $${params.length}`); };
  if (filters.actorId) add('audit_actor_id', filters.actorId);
  if (filters.action) add('audit_action', filters.action);
  if (filters.entityType) add('audit_entity_type', filters.entityType);
  if (filters.entityId) add('audit_entity_id', String(filters.entityId));
  if (filters.approvalId) add('audit_approval_id', filters.approvalId);
  if (filters.incidentId) add('audit_incident_id', filters.incidentId);
  if (filters.from) add('audit_at', filters.from, '>=');
  if (filters.to) add('audit_at', filters.to, '<=');
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (await db.query(`SELECT count(*)::int AS n FROM ums_audit_logs ${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await db.query(
    `SELECT * FROM ums_audit_logs ${w} ORDER BY audit_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows.map(shape), total, page);
}

module.exports = { list, shape };
