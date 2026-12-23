'use strict';
const express = require('express');
const { P, SCOPE } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler, validate, v, idParam, pagination, reasonRule, evidenceRule } = require('../../lib/http');
const { withTransaction } = require('../../lib/tx');
const svc = require('../../services/admin/electionService');
const approvals = require('../../services/admin/approvalService');
const ballots = require('../../services/admin/ballotService');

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
  const input = validate(req.body, { member_id: v.int({ min: 1, optional: true }), resident_id: v.int({ min: 1, optional: true }), statement: text({ optional: true }) });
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

router.post('/:id/reviews', requireAny(P.VOTE_AUDIT, P.VOTER_AUDIT, P.ELECTION_MONITORING), asyncHandler(async (req, res) => {
  const input = validate(req.body, { summary: v.str({ min: 5, max: 300 }), findings: text({ min: 10 }), recommendation: v.oneOf(['APPROVE', 'INVESTIGATE', 'INVALIDATE']) });
  res.status(201).json({ data: await withTransaction((tx) => svc.addReview(tx, ctx(req), idParam(req.params.id), input)) });
}));
router.get('/:id/reviews', requireAny(P.ELECTION_REPORT_READ, P.VOTE_AUDIT, P.VOTER_AUDIT, P.ELECTION_MONITORING), asyncHandler(async (req, res) => {
  res.json({ data: await svc.listReviews(idParam(req.params.id)) });
}));
router.post('/:id/publish-results', requireAny(P.ELECTION_RESULTS_PUBLISH), asyncHandler(async (req, res) => {
  const { reason } = validate(req.body, { reason: reasonRule() });
  res.json({ data: await withTransaction((tx) => svc.publishResults(tx, ctx(req), idParam(req.params.id), reason)) });
}));
router.get('/:id/voter-audit', requireAny(P.VOTER_AUDIT, P.ELECTION_INTEGRITY_READ), asyncHandler(async (req, res) => {
  res.json({ data: await svc.voterAudit(idParam(req.params.id)) });
}));
router.post('/:id/suspension-requests', requireAny(P.ELECTION_SUSPENSION_REQUEST), asyncHandler(async (req, res) => {
  const input = validate(req.body, { reason: reasonRule(), evidence: evidenceRule() });
  const id = await withTransaction((tx) => approvals.submit(tx, ctx(req), { type: 'ELECTION_SUSPENSION', subjectId: idParam(req.params.id), reason: input.reason, evidence: input.evidence }));
  res.status(201).json({ data: { approval_request_id: id, status: 'PENDING' } });
}));

// Ballot secrecy: key ceremony and tally are Senior Admin operations (election.results.approve). The private key is shown once and never stored.
router.post('/:id/ballot-keys', requireAny(P.ELECTION_RESULTS_APPROVE), asyncHandler(async (req, res) => {
  const k = await withTransaction((tx) => ballots.createKeys(tx, ctx(req), idParam(req.params.id)));
  res.set('Cache-Control', 'no-store').status(201).json({ data: { ...k, warning: 'Store the private key safely now. It is shown only once, is not kept by UMS, and is required to count the ballots. If it is lost the election can only be invalidated.' } });
}));
router.post('/:id/tally', requireAny(P.ELECTION_RESULTS_APPROVE), asyncHandler(async (req, res) => {
  const { private_key: key } = validate(req.body, { private_key: v.str({ min: 100, max: 20000, trim: true }) });
  res.set('Cache-Control', 'no-store').json({ data: await withTransaction((tx) => ballots.tally(tx, ctx(req), idParam(req.params.id), key)) });
}));
router.get('/:id/tally-status', requireAny(P.ELECTION_INTEGRITY_READ, P.ELECTION_REPORT_READ, P.VOTE_AUDIT, P.VOTER_AUDIT), asyncHandler(async (req, res) => {
  res.json({ data: await ballots.status(require('../../db').pool, idParam(req.params.id)) });
}));

router.get('/:id/integrity', requireAny(P.ELECTION_INTEGRITY_READ, P.VOTE_AUDIT, P.VOTER_AUDIT), asyncHandler(async (req, res) => {
  res.json({ data: await svc.integrity(idParam(req.params.id)) });
}));

router.get('/:id/report', requireAny(P.ELECTION_REPORT_READ), asyncHandler(async (req, res) => {
  res.json({ data: await svc.report(idParam(req.params.id)) });
}));

module.exports = router;
