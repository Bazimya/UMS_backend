'use strict';
/**
 * Leadership handover and accountability.
 *   1. The outgoing leader (or an official above the unit) opens a handover for an active assignment and writes the
 *      report: summary, checklist [{item, done, note}], assets [{name, quantity, condition, location}], open issues.
 *   2. Submit: the report is frozen (database trigger).
 *   3. An official appoints the successor with handover_id; when another official verifies the successor, the outgoing
 *      term ends, the outgoing account is deactivated, and the handover awaits acknowledgement (leadership.js).
 *   4. The incoming leader acknowledges the report with remarks; the handover is completed.
 * Every step is in the audit log.
 */
const express = require('express');
const { isWithin } = require('../lib/auth');
const { pool, one } = require('./db');
const { h, validate, forbidden, notFound, bad, conflict, audit } = require('./http');
const { helpers: { canVerify } } = require('./leadership');

const router = express.Router();
const REPORT = {
  summary: { type: 'string', max: 20000 }, open_issues: { type: 'string', max: 20000 },
  checklist: { type: 'object' }, assets: { type: 'object' } };

function checkItems(v) {
  for (const [k, need] of [['checklist', 'item'], ['assets', 'name']]) {
    if (v[k] === undefined) continue;
    if (!Array.isArray(v[k]) || v[k].length > 200 || v[k].some((x) => !x || typeof x !== 'object' || typeof x[need] !== 'string' || !x[need].trim())) {
      throw bad(`${k} must be a list of objects with "${need}"`, { [k]: 'invalid' });
    }
  }
}
const SELECT = `SELECT ho.*, au.name AS unit_name, au.level AS unit_level,
    oa.user_id AS outgoing_user_id, ia.user_id AS incoming_user_id
  FROM ums_handovers ho JOIN ums_admin_units au ON au.unit_id = ho.unit_id
  JOIN ums_leadership_assignments oa ON oa.assignment_id = ho.outgoing_assignment_id
  LEFT JOIN ums_leadership_assignments ia ON ia.assignment_id = ho.incoming_assignment_id`;

async function load(req, id) {
  const ho = await one(pool, `${SELECT} WHERE ho.handover_id = $1`, [id]);
  if (!ho) throw notFound('Handover');
  const me = req.user.userId;
  const party = ho.outgoing_user_id === me || ho.incoming_user_id === me;
  if (!party && !(req.user.isStaff && await isWithin(ho.unit_id, req.user.unitId))) throw notFound('Handover');
  return { ho, party };
}
const isOutgoingOrAbove = async (req, ho) => ho.outgoing_user_id === req.user.userId || canVerify(req.user, ho.unit_id);

router.get('/handovers', h(async (req) => {
  const q = validate(req.query, { status: { type: 'enum', values: ['draft', 'submitted', 'awaiting_acknowledgement', 'completed', 'cancelled'] } });
  const params = [req.user.userId, req.user.unitId];
  let where = `(oa.user_id = $1 OR ia.user_id = $1 OR ($3::boolean AND ho.unit_id IN (WITH RECURSIVE sub AS (
      SELECT unit_id FROM ums_admin_units WHERE unit_id = $2 UNION ALL SELECT c.unit_id FROM ums_admin_units c JOIN sub ON c.parent_id = sub.unit_id)
    SELECT unit_id FROM sub)))`;
  params.push(req.user.isStaff);
  if (q.status) { params.push(q.status); where += ` AND ho.status = $${params.length}`; }
  return (await pool.query(`${SELECT} WHERE ${where} ORDER BY ho.created_at DESC`, params)).rows;
}));

router.get('/handovers/:id', h(async (req) => (await load(req, req.params.id)).ho));

router.post('/handovers', h(async (req) => {
  const v = validate(req.body, { assignment_id: { type: 'int', required: true }, ...REPORT });
  checkItems(v);
  const a = await one(pool, 'SELECT * FROM ums_leadership_assignments WHERE assignment_id = $1', [v.assignment_id]);
  if (!a) throw notFound('Assignment');
  if (a.user_id !== req.user.userId && !(await canVerify(req.user, a.unit_id))) throw forbidden();
  if (a.status !== 'active') throw conflict('Only a serving leader can hand over');
  const open = await one(pool, `SELECT handover_id FROM ums_handovers WHERE outgoing_assignment_id = $1
      AND status IN ('draft', 'submitted', 'awaiting_acknowledgement')`, [a.assignment_id]);
  if (open) throw conflict(`Handover ${open.handover_id} is already open for this position`);
  const r = await one(pool, `INSERT INTO ums_handovers (unit_id, position, outgoing_assignment_id, summary, checklist, assets, open_issues, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING handover_id, status`,
  [a.unit_id, a.position, a.assignment_id, v.summary || '', JSON.stringify(v.checklist || []), JSON.stringify(v.assets || []),
    v.open_issues || '', req.user.userId]);
  await audit(req, 'handover.create', 'handover', r.handover_id, { assignment: a.assignment_id }, a.unit_id);
  return r;
}));

router.patch('/handovers/:id', h(async (req) => {
  const { ho } = await load(req, req.params.id);
  if (!(await isOutgoingOrAbove(req, ho))) throw forbidden();
  if (ho.status !== 'draft') throw conflict('A submitted handover report cannot be changed');
  const v = validate(req.body, REPORT);
  checkItems(v);
  await pool.query(`UPDATE ums_handovers SET summary = COALESCE($2, summary), open_issues = COALESCE($3, open_issues),
      checklist = COALESCE($4, checklist), assets = COALESCE($5, assets) WHERE handover_id = $1`,
  [ho.handover_id, v.summary ?? null, v.open_issues ?? null, v.checklist ? JSON.stringify(v.checklist) : null, v.assets ? JSON.stringify(v.assets) : null]);
  await audit(req, 'handover.edit', 'handover', ho.handover_id, null, ho.unit_id);
  return { handover_id: ho.handover_id, status: 'draft' };
}));

router.post('/handovers/:id/submit', h(async (req) => {
  const { ho } = await load(req, req.params.id);
  if (!(await isOutgoingOrAbove(req, ho))) throw forbidden();
  if (ho.status !== 'draft') throw conflict(`The handover is ${ho.status}`);
  if (!ho.summary.trim()) throw bad('Write a summary before submitting', { summary: 'required' });
  await pool.query(`UPDATE ums_handovers SET status = 'submitted', submitted_at = now() WHERE handover_id = $1`, [ho.handover_id]);
  await audit(req, 'handover.submit', 'handover', ho.handover_id, { checklist_items: ho.checklist.length, assets: ho.assets.length }, ho.unit_id);
  return { handover_id: ho.handover_id, status: 'submitted' };
}));

router.post('/handovers/:id/cancel', h(async (req) => {
  const v = validate(req.body, { reason: { type: 'string', required: true, max: 1000 } });
  const { ho } = await load(req, req.params.id);
  if (!(await isOutgoingOrAbove(req, ho))) throw forbidden();
  if (!['draft', 'submitted'].includes(ho.status)) throw conflict(`The handover is ${ho.status}`);
  const pending = await one(pool, `SELECT assignment_id FROM ums_leadership_assignments WHERE handover_id = $1 AND status = 'pending'`, [ho.handover_id]);
  if (pending) throw conflict(`Reject the pending appointment ${pending.assignment_id} first`);
  await pool.query(`UPDATE ums_handovers SET status = 'cancelled' WHERE handover_id = $1`, [ho.handover_id]);
  await audit(req, 'handover.cancel', 'handover', ho.handover_id, v, ho.unit_id);
  return { handover_id: ho.handover_id, status: 'cancelled' };
}));

router.post('/handovers/:id/acknowledge', h(async (req) => {
  const v = validate(req.body, { remarks: { type: 'string', required: true, max: 5000 } });
  const { ho } = await load(req, req.params.id);
  if (ho.incoming_user_id !== req.user.userId) throw forbidden('Only the incoming leader can acknowledge the handover');
  if (ho.status !== 'awaiting_acknowledgement') throw conflict(`The handover is ${ho.status}`);
  await pool.query(`UPDATE ums_handovers SET status = 'completed', acknowledged_at = now(), acknowledgement_remarks = $2, completed_at = now()
    WHERE handover_id = $1`, [ho.handover_id, v.remarks]);
  await audit(req, 'handover.acknowledge', 'handover', ho.handover_id, v, ho.unit_id);
  return { handover_id: ho.handover_id, status: 'completed' };
}));

module.exports = router;
