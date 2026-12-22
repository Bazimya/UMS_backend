'use strict';
const express = require('express');
const { P, SCOPE } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler, validate, v, idParam, pagination, reasonRule, evidenceRule } = require('../../lib/http');
const { withTransaction } = require('../../lib/tx');
const svc = require('../../services/admin/electionService');

const router = express.Router();
const ctx = (req) => ({ actor: req.actor, ip: req.ip });
const STATUSES = ['DRAFT', 'SCHEDULED', 'OPEN', 'CLOSED', 'RESULTS_APPROVED', 'SUSPENDED', 'INVALIDATED'];
const READERS = [P.ELECTION_READ, P.ELECTION_MONITORING, P.CANDIDATE_VERIFICATION, P.VOTE_AUDIT, P.VOTER_AUDIT];
const text = (o) => v.str({ min: 1, max: 5000, ...o });

router.post('/', requireAny(P.ELECTION_CREATE), asyncHandler(async (req, res) => {
  const input = validate(req.body, {
    title: v.str({ max: 200 }), description: text({ optional: true }), scope_type: v.oneOf([SCOPE.AKAGALI, SCOPE.ISIBO]),
    scope_id: v.int({ min: 0, max: 2147483647 }), opens_at: v.date(), closes_at: v.date(), eligibility: v.object({ optional: true }), reason: reasonRule() });
  res.status(201).json({ data: await withTransaction((tx) => svc.create(tx, ctx(req), input)) });
}));

router.get('/', requireAny(...READERS), asyncHandler(async (req, res) => {
  const f = validate(req.query, {
    status: v.oneOf(STATUSES, { optional: true }), scope_type: v.oneOf([SCOPE.AKAGALI, SCOPE.ISIBO], { optional: true }), scope_id: v.int({ min: 0, optional: true }) });
  res.json(await svc.list(f, pagination(req.query)));
}));

router.get('/:id', requireAny(...READERS), asyncHandler(async (req, res) => res.json({ data: await svc.get(idParam(req.params.id)) })));

router.patch('/:id', requireAny(P.ELECTION_CREATE), asyncHandler(async (req, res) => {
  const input = validate(req.body, {
    title: v.str({ max: 200, optional: true }), description: text({ optional: true }), opens_at: v.date({ optional: true }),
    closes_at: v.date({ optional: true }), eligibility: v.object({ optional: true }), reason: reasonRule() });
  res.json({ data: await withTransaction((tx) => svc.update(tx, ctx(req), idParam(req.params.id), input)) });
}));

for (const name of Object.keys(svc.FLOW)) {
  router.post(`/:id/${name}`, requireAny(svc.PERM_OF[name]), asyncHandler(async (req, res) => {
    const { reason } = validate(req.body, { reason: reasonRule() });
    res.json({ data: await withTransaction((tx) => svc.transition(tx, ctx(req), idParam(req.params.id), name, reason)) });
  }));
}

router.post('/:id/candidates', requireAny(P.ELECTION_CANDIDATES_MANAGE), asyncHandler(async (req, res) => {
  const input = validate(req.body, { member_id: v.int({ min: 1 }), statement: text({ optional: true }) });
  res.status(201).json({ data: await withTransaction((tx) => svc.addCandidate(tx, ctx(req), idParam(req.params.id), input)) });
}));

router.get('/:id/candidates', requireAny(P.ELECTION_CANDIDATES_MANAGE, P.CANDIDATE_VERIFICATION), asyncHandler(async (req, res) => {
  const f = validate(req.query, { status: v.oneOf(['APPLIED', 'APPROVED', 'REJECTED'], { optional: true }) });
  res.json(await svc.listCandidates(idParam(req.params.id), f, pagination(req.query)));
}));

router.post('/:id/candidates/publish', requireAny(P.ELECTION_CANDIDATES_MANAGE), asyncHandler(async (req, res) => {
  const { reason } = validate(req.body, { reason: reasonRule() });
  res.json({ data: await withTransaction((tx) => svc.publishCandidates(tx, ctx(req), idParam(req.params.id), reason)) });
}));

router.post('/:id/candidates/:cid/verification', requireAny(P.CANDIDATE_VERIFICATION), asyncHandler(async (req, res) => {
  const input = validate(req.body, {
    outcome: v.oneOf(['VERIFIED', 'NOT_VERIFIED', 'INCONCLUSIVE']), findings: text(), evidence: evidenceRule() });
  res.status(201).json({ data: await withTransaction((tx) => svc.addVerification(tx, ctx(req), idParam(req.params.id), idParam(req.params.cid, 'candidate id'), input)) });
}));

router.post('/:id/candidates/:cid/decision', requireAny(P.ELECTION_CANDIDATES_MANAGE), asyncHandler(async (req, res) => {
  const input = validate(req.body, { decision: v.oneOf(['APPROVE', 'REJECT']), reason: reasonRule() });
  res.json({ data: await withTransaction((tx) => svc.decideCandidate(tx, ctx(req), idParam(req.params.id), idParam(req.params.cid, 'candidate id'), input)) });
}));

router.get('/:id/integrity', requireAny(P.ELECTION_INTEGRITY_READ, P.VOTE_AUDIT, P.VOTER_AUDIT), asyncHandler(async (req, res) => {
  res.json({ data: await svc.integrity(idParam(req.params.id)) });
}));

router.get('/:id/report', requireAny(P.ELECTION_REPORT_READ), asyncHandler(async (req, res) => {
  res.json({ data: await svc.report(idParam(req.params.id)) });
}));

module.exports = router;
