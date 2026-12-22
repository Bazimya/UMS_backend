'use strict';
const express = require('express');
const { P } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler, validate, v, idParam, pagination, reasonRule, evidenceRule } = require('../../lib/http');
const { withTransaction } = require('../../lib/tx');
const svc = require('../../services/admin/incidentService');

const router = express.Router();
const ctx = (req) => ({ actor: req.actor, ip: req.ip });
const STATUSES = ['REPORTED', 'UNDER_REVIEW', 'INVESTIGATING', 'ESCALATED', 'RESOLVED', 'CLOSED'];
const READERS = [P.INCIDENT_READ_ALL, P.INCIDENT_REPORTING, P.INCIDENT_REVIEW];
const text = (o) => v.str({ min: 1, max: 5000, ...o });
const note = (o) => v.str({ min: 3, max: 5000, ...o });

router.get('/categories', requireAny(...READERS), asyncHandler(async (req, res) => res.json({ data: await svc.categories() })));

router.post('/', requireAny(P.INCIDENT_REPORTING), asyncHandler(async (req, res) => {
  const input = validate(req.body, {
    category: v.str({ max: 40 }), title: v.str({ max: 200 }), description: text(), evidence: evidenceRule(), election_id: v.int({ min: 1, optional: true }) });
  res.status(201).json({ data: await withTransaction((tx) => svc.create(tx, ctx(req), input)) });
}));

router.get('/', requireAny(...READERS), asyncHandler(async (req, res) => {
  const f = validate(req.query, {
    status: v.oneOf(STATUSES, { optional: true }), category: v.str({ max: 40, optional: true }), election_id: v.int({ min: 1, optional: true }),
    assigned_to_me: v.bool({ optional: true }), open: v.bool({ optional: true }) });
  res.json(await svc.list(req.actor, f, pagination(req.query)));
}));

router.get('/:id', requireAny(...READERS), asyncHandler(async (req, res) => res.json({ data: await svc.get(req.actor, idParam(req.params.id)) })));

router.post('/:id/assign', requireAny(P.INCIDENT_ASSIGN), asyncHandler(async (req, res) => {
  const input = validate(req.body, { assignee_id: v.int({ min: 1 }), note: note({ optional: true }) });
  res.json({ data: await withTransaction((tx) => svc.assign(tx, ctx(req), idParam(req.params.id), input)) });
}));

router.post('/:id/status', requireAny(P.INCIDENT_REVIEW, P.INCIDENT_ASSIGN, P.INCIDENT_DECIDE), asyncHandler(async (req, res) => {
  const input = validate(req.body, { status: v.oneOf(['UNDER_REVIEW', 'INVESTIGATING']), note: note() });
  res.json({ data: await withTransaction((tx) => svc.changeStatus(tx, ctx(req), idParam(req.params.id), input)) });
}));

router.post('/:id/findings', requireAny(P.INCIDENT_REVIEW, P.INCIDENT_ASSIGN, P.INCIDENT_DECIDE), asyncHandler(async (req, res) => {
  const input = validate(req.body, { note: note({ min: 5 }), evidence: evidenceRule() });
  res.status(201).json({ data: await withTransaction((tx) => svc.addFinding(tx, ctx(req), idParam(req.params.id), input)) });
}));

router.post('/:id/escalate', requireAny(P.INCIDENT_REVIEW, P.INCIDENT_ASSIGN, P.INCIDENT_ESCALATE_SENIOR), asyncHandler(async (req, res) => {
  const input = validate(req.body, { to: v.oneOf(['SUPERVISOR', 'SENIOR_ADMIN']), reason: reasonRule() });
  res.json({ data: await withTransaction((tx) => svc.escalate(tx, ctx(req), idParam(req.params.id), input)) });
}));

router.post('/:id/decision', requireAny(P.INCIDENT_DECIDE), asyncHandler(async (req, res) => {
  const input = validate(req.body, {
    status: v.oneOf(['RESOLVED', 'CLOSED']), decision: text({ min: 5 }), corrective_actions: text({ optional: true }) });
  res.json({ data: await withTransaction((tx) => svc.decide(tx, ctx(req), idParam(req.params.id), input)) });
}));

module.exports = router;
