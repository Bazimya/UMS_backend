'use strict';
// Reports: /api/reports/*   (JSON by default; ?format=csv for flat tables)
const express = require('express');
const { P } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler, validate, v, pagination, invalid } = require('../../lib/http');
const svc = require('../../services/community/reportService');

const router = express.Router();
const date = (o) => v.str({ min: 10, max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/, patternMessage: 'must be YYYY-MM-DD', ...o });
const fmt = { format: v.oneOf(['json', 'csv'], { optional: true }) };

/** Flat rows -> CSV. Cells starting with = + - @ are prefixed with ' so spreadsheets never treat data as formulas. */
function toCsv(rows) {
  if (!rows.length) return '';
  const flat = rows.map((r) => Object.fromEntries(Object.entries(r).flatMap(([k, val]) => (
    val && typeof val === 'object' && !Array.isArray(val) ? Object.entries(val).map(([k2, v2]) => [`${k}_${k2}`, v2]) : [[k, val]]))));
  const cols = [...new Set(flat.flatMap((r) => Object.keys(r)))];
  const cell = (x) => {
    let t = x === null || x === undefined ? '' : typeof x === 'object' ? JSON.stringify(x) : String(x);
    if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
    return `"${t.replace(/"/g, '""')}"`;
  };
  return [cols.join(','), ...flat.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n');
}

function send(res, name, data, format, flatRows) {
  if (format === 'csv') {
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}.csv"`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
    return res.send(toCsv(flatRows || data));
  }
  return res.json({ data });
}

router.get('/community', requireAny(P.REPORT_COMMUNITY), asyncHandler(async (req, res) => {
  const f = validate(req.query, { isibo_code: v.int({ min: 0, optional: true }), akagali_code: v.int({ min: 0, optional: true }), group_by: v.oneOf(['isibo'], { optional: true }), days: v.int({ min: 1, max: 366, optional: true }), ...fmt });
  if (f.format === 'csv' && f.group_by !== 'isibo') throw invalid({ group_by: 'must be "isibo" for a CSV export' });
  const r = await svc.community(req.actor, f);
  const flat = (r.units || []).map((u) => ({
    isibo_code: u.isibo_code, households: u.households.active, residents: u.residents.total, male: u.residents.male, female: u.residents.female, children: u.residents.children,
    verified: u.verification.verified, awaiting_verification: u.verification.awaiting, visitors_present: u.visitors.present, activities: u.activities.count,
    activity_participants: u.activities.participants, activity_cost: u.activities.cost, relocations_outgoing_open: u.relocations.outgoing_open,
    relocations_incoming_open: u.relocations.incoming_open, relocations_overdue: u.relocations.overdue, infrastructure: u.infrastructure.total }));
  send(res, 'community-statistics', r, f.format, flat);
}));

router.get('/leadership', requireAny(P.LEADER_READ), asyncHandler(async (req, res) => {
  const f = validate(req.query, { akagali_code: v.int({ min: 0, optional: true }), ...fmt });
  const rows = await svc.leadership(req.actor, f);
  send(res, 'leadership', rows, f.format);
}));

router.get('/activities', requireAny(P.ACTIVITY_READ), asyncHandler(async (req, res) => {
  const f = validate(req.query, { isibo_code: v.int({ min: 0, optional: true }), akagali_code: v.int({ min: 0, optional: true }), from: date({ optional: true }), to: date({ optional: true }), ...fmt });
  send(res, 'activities', await svc.activities(req.actor, f), f.format);
}));

router.get('/elections', requireAny(P.ELECTION_REPORT_READ), asyncHandler(async (req, res) => {
  const f = validate(req.query, { status: v.oneOf(['DRAFT', 'SCHEDULED', 'OPEN', 'CLOSED', 'RESULTS_APPROVED', 'SUSPENDED', 'INVALIDATED'], { optional: true }), ...fmt });
  const r = await svc.elections(f, pagination(req.query));
  if (f.format === 'csv') return send(res, 'elections', null, 'csv', r.data);
  return res.json(r);
}));

router.get('/incidents', requireAny(P.INCIDENT_READ_ALL), asyncHandler(async (req, res) => {
  const f = validate(req.query, { from: date({ optional: true }), to: date({ optional: true }), ...fmt });
  const r = await svc.incidents(f);
  send(res, 'incidents', r, f.format, [
    ...r.by_status.map((x) => ({ kind: 'status', key: x.status, count: x.n })),
    ...r.by_category.map((x) => ({ kind: 'category', key: x.category, count: x.n, open: x.open }))]);
}));

router.get('/checking-team', requireAny(P.STAFF_ACTIVITY_READ), asyncHandler(async (req, res) => {
  const f = validate(req.query, { from: date({ optional: true }), to: date({ optional: true }), ...fmt });
  const r = await svc.checkingTeam(f);
  send(res, 'checking-team', r, f.format, [
    ...r.staff.map((x) => ({ kind: 'staff', key: x.status, count: x.n })),
    ...r.responsibilities.map((x) => ({ kind: 'responsibility', key: x.responsibility, count: x.staff })),
    ...r.candidate_verifications.map((x) => ({ kind: 'verification', key: x.outcome, count: x.n })),
    ...r.incidents.map((x) => ({ kind: 'incident', key: x.status, count: x.n })),
    ...r.election_reviews.map((x) => ({ kind: 'review', key: x.recommendation, count: x.n }))]);
}));

module.exports = router;
module.exports.toCsv = toCsv;
