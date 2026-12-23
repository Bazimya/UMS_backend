'use strict';
const express = require('express');
const { P } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler, validate, v, idParam, pagination, reasonRule, forbidden } = require('../../lib/http');
const { withTransaction } = require('../../lib/tx');
const svc = require('../../services/community/contributionService');

const ctx = (req) => ({ actor: req.actor, ip: req.ip });
const TYPES = ['UMUSANZU', 'UMUTEKANO', 'IGICERI', 'EJOHEZA'];
const anyOf = (perms) => (req, res, next) => (req.actor.hasAny(...perms) || req.actor.householdId !== null ? next() : next(forbidden()));
const router = express.Router();

router.get('/types', anyOf([P.CONTRIBUTION_READ, P.CONTRIBUTION_REPORT, P.CONTRIBUTION_RATE_MANAGE]), asyncHandler(async (req, res) => res.json({ data: await svc.types() })));
router.patch('/types/:code', requireAny(P.CONTRIBUTION_RATE_MANAGE), asyncHandler(async (req, res) => {
  const code = validate({ code: req.params.code }, { code: v.oneOf(TYPES) }).code;
  const { active, reason } = validate(req.body, { active: v.bool(), reason: reasonRule() });
  res.json({ data: await withTransaction((tx) => svc.setTypeActive(tx, ctx(req), code, active, reason)) });
}));
router.get('/rates', requireAny(P.CONTRIBUTION_RATE_MANAGE, P.CONTRIBUTION_READ), asyncHandler(async (req, res) => {
  res.json(await svc.listRates(validate(req.query, { type: v.oneOf(TYPES, { optional: true }), scope_type: v.oneOf(['PLATFORM', 'AKAGALI', 'ISIBO'], { optional: true }) }), pagination(req.query)));
}));
router.post('/rates', requireAny(P.CONTRIBUTION_RATE_MANAGE), asyncHandler(async (req, res) => {
  const input = validate(req.body, { type: v.oneOf(TYPES), scope_type: v.oneOf(['PLATFORM', 'AKAGALI', 'ISIBO']), scope_id: v.int({ min: 0, optional: true }),
    monthly_amount: v.int({ min: 1, max: 100000000 }), effective_from: v.str({ min: 10, max: 10, pattern: /^\d{4}-\d{2}-01$/, patternMessage: 'must be the first day of a month (YYYY-MM-01)' }), reason: reasonRule() });
  res.status(201).json({ data: await withTransaction((tx) => svc.setRate(tx, ctx(req), input)) });
}));

router.get('/summary', requireAny(P.CONTRIBUTION_PAY, P.HOUSEHOLD_READ), asyncHandler(async (req, res) => {
  if (req.actor.householdId === null) throw forbidden();
  res.json({ data: await svc.householdSummary(req.actor, req.actor.householdId) });
}));
router.get('/households/:id/summary', requireAny(P.CONTRIBUTION_READ), asyncHandler(async (req, res) => res.json({ data: await svc.householdSummary(req.actor, idParam(req.params.id)) })));

router.get('/payments', anyOf([P.CONTRIBUTION_READ, P.PAYMENT_CONFIRM]), asyncHandler(async (req, res) => {
  const f = validate(req.query, { status: v.oneOf(['PENDING', 'SUCCESSFUL', 'FAILED', 'CANCELLED'], { optional: true }), type: v.oneOf(TYPES, { optional: true }), household_id: v.int({ min: 1, optional: true }),
    isibo_code: v.int({ min: 0, optional: true }), from: v.date({ optional: true }), to: v.date({ optional: true }) });
  res.json(await svc.listPayments(req.actor, f, pagination(req.query)));
}));
router.post('/payments', requireAny(P.CONTRIBUTION_PAY), asyncHandler(async (req, res) => {
  const input = validate(req.body, { type: v.oneOf(TYPES), months: v.int({ min: 1, max: 12 }), idempotency_key: v.str({ min: 8, max: 80, pattern: /^[\w.\-:]+$/, optional: true }) });
  const out = await withTransaction((tx) => svc.initiate(tx, ctx(req), input));
  res.status(out.replayed ? 200 : 201).json({ data: out.payment, ...(out.next_step ? { next_step: out.next_step } : {}), replayed: out.replayed });
}));
router.get('/payments/:id', anyOf([P.CONTRIBUTION_READ, P.PAYMENT_CONFIRM]), asyncHandler(async (req, res) => res.json({ data: await svc.getPayment(req.actor, idParam(req.params.id)) })));
router.post('/payments/:id/confirm', requireAny(P.PAYMENT_CONFIRM), asyncHandler(async (req, res) => {
  const input = validate(req.body, { provider: v.str({ min: 3, max: 30, pattern: /^[A-Za-z0-9_]+$/ }), provider_reference: v.str({ min: 3, max: 100 }), note: v.str({ max: 500, optional: true }) });
  res.json({ data: await withTransaction((tx) => svc.confirm(tx, ctx(req), idParam(req.params.id), input)) });
}));
router.post('/payments/:id/fail', requireAny(P.PAYMENT_CONFIRM), asyncHandler(async (req, res) => {
  const { reason } = validate(req.body, { reason: reasonRule() });
  res.json({ data: await withTransaction((tx) => svc.fail(tx, ctx(req), idParam(req.params.id), reason)) });
}));
router.post('/payments/:id/cancel', requireAny(P.CONTRIBUTION_PAY), asyncHandler(async (req, res) => res.json({ data: await withTransaction((tx) => svc.cancel(tx, ctx(req), idParam(req.params.id))) })));

router.get('/reports/collection', requireAny(P.CONTRIBUTION_REPORT), asyncHandler(async (req, res) => {
  const f = validate(req.query, { isibo_code: v.int({ min: 0, optional: true }), akagali_code: v.int({ min: 0, optional: true }), group_by: v.oneOf(['isibo'], { optional: true }), from: v.date({ optional: true }), to: v.date({ optional: true }) });
  const r = await svc.collectionReport(req.actor, f);
  if (req.query.format === 'csv') {
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="contributions-collection.csv"', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
    const cols = ['type', 'isibo_code', 'collected', 'pending', 'payments', 'outstanding', 'unpaid_months', 'months_without_rate'];
    return res.send([cols.join(','), ...r.rows.map((x) => cols.map((c) => `"${String(x[c] ?? '')}"`).join(','))].join('\r\n'));
  }
  return res.json({ data: r.rows, note: r.currency_note });
}));

module.exports = router;
