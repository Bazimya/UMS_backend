'use strict';
const express = require('express');
const { P } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler, validate, v, idParam, pagination, invalid } = require('../../lib/http');
const { withTransaction } = require('../../lib/tx');
const svc = require('../../services/community/relocationService');

const router = express.Router();
const ctx = (req) => ({ actor: req.actor, ip: req.ip });
const ANY = [P.RELOCATION_READ, P.RELOCATION_REVIEW, P.RELOCATION_REGISTER, P.RELOCATION_REQUEST];

router.get('/', requireAny(...ANY), asyncHandler(async (req, res) => {
  const f = validate(req.query, {
    status: v.oneOf(['REQUESTED', 'CLOSURE_APPROVED', 'REJECTED', 'COMPLETED', 'CANCELLED'], { optional: true }), direction: v.oneOf(['outgoing', 'incoming'], { optional: true }),
    isibo_code: v.int({ min: 0, optional: true }), overdue: v.bool({ optional: true }) });
  res.json(await svc.list(req.actor, f, pagination(req.query)));
}));
router.post('/', requireAny(P.RELOCATION_REQUEST), asyncHandler(async (req, res) => {
  const input = validate(req.body, { to_isibo: v.int({ min: 0 }), reason: v.str({ min: 5, max: 2000 }) });
  const id = await withTransaction((tx) => svc.request(tx, ctx(req), input));
  res.status(201).json({ data: await svc.get(req.actor, id) });
}));
router.get('/:id', requireAny(...ANY), asyncHandler(async (req, res) => res.json({ data: await svc.get(req.actor, idParam(req.params.id)) })));
router.post('/:id/cancel', requireAny(P.RELOCATION_REQUEST), asyncHandler(async (req, res) => {
  await withTransaction((tx) => svc.cancel(tx, ctx(req), idParam(req.params.id)));
  res.json({ data: await svc.get(req.actor, idParam(req.params.id)) });
}));
router.post('/:id/review', requireAny(P.RELOCATION_REVIEW), asyncHandler(async (req, res) => {
  const input = validate(req.body, { decision: v.oneOf(['APPROVE', 'REJECT']), note: v.str({ min: 3, max: 2000, optional: true }) });
  if (input.decision === 'REJECT' && !input.note) throw invalid({ note: 'is required when rejecting' });
  await withTransaction((tx) => svc.review(tx, ctx(req), idParam(req.params.id), input));
  res.json({ data: await svc.get(req.actor, idParam(req.params.id)) });
}));
router.post('/:id/complete', requireAny(P.RELOCATION_REGISTER), asyncHandler(async (req, res) => {
  const input = validate(req.body, { house_number: v.str({ max: 30, optional: true }), delay_explanation: v.str({ min: 5, max: 2000, optional: true }) });
  await withTransaction((tx) => svc.complete(tx, ctx(req), idParam(req.params.id), input));
  res.json({ data: await svc.get(req.actor, idParam(req.params.id)) });
}));
module.exports = router;
