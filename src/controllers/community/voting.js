'use strict';
// Resident-facing elections: /api/elections
const express = require('express');
const { P } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler, validate, v, idParam, pagination } = require('../../lib/http');
const { withTransaction } = require('../../lib/tx');
const voting = require('../../services/community/votingService');
const elections = require('../../services/admin/electionService');

const ctx = (req) => ({ actor: req.actor, ip: req.ip });
const router = express.Router();
router.use(requireAny(P.COMMUNITY_READ));
router.get('/', asyncHandler(async (req, res) => {
  const f = validate(req.query, { status: v.oneOf(['SCHEDULED', 'OPEN', 'SUSPENDED', 'CLOSED', 'RESULTS_APPROVED', 'INVALIDATED'], { optional: true }) });
  res.json(await voting.list(req.actor, f, pagination(req.query)));
}));
router.get('/:id', asyncHandler(async (req, res) => res.json({ data: await voting.get(req.actor, idParam(req.params.id)) })));
router.get('/:id/my-status', asyncHandler(async (req, res) => res.json({ data: await voting.myStatus(req.actor, idParam(req.params.id)) })));
router.get('/:id/results', asyncHandler(async (req, res) => res.json({ data: await voting.results(req.actor, idParam(req.params.id)) })));
router.post('/:id/applications', requireAny(P.ELECTION_APPLY), asyncHandler(async (req, res) => {
  const { statement } = validate(req.body, { statement: v.str({ min: 1, max: 5000, optional: true }) });
  await voting.assertVisible(req.actor, idParam(req.params.id));
  res.status(201).json({ data: await withTransaction((tx) => elections.apply(tx, ctx(req), idParam(req.params.id), { statement })) });
}));
router.post('/:id/vote', requireAny(P.ELECTION_VOTE), asyncHandler(async (req, res) => {
  const { candidate_id: candidateId } = validate(req.body, { candidate_id: v.int({ min: 1 }) });
  res.status(201).json({ data: await withTransaction((tx) => voting.castVote(tx, ctx(req), idParam(req.params.id), candidateId)) });
}));
module.exports = router;
