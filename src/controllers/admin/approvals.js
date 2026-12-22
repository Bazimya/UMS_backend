'use strict';
// Approval inbox shared by everyone who submits or decides requests (Admin, Akagali Leader, Senior Admin).
const express = require('express');
const { pool } = require('../../db');
const { P } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler, validate, v, idParam, pagination, reasonRule } = require('../../lib/http');
const { withTransaction } = require('../../lib/tx');
const svc = require('../../services/admin/approvalService');

const router = express.Router();
router.use(requireAny(P.APPROVAL_READ, P.LEADER_SUSPENSION_REQUEST, P.LEADER_SUSPENSION_DECIDE, P.LEADER_SUSPENSION_DECIDE_SENIOR, P.ELECTION_SUSPENSION_REQUEST, P.ELECTION_SUSPENSION_DECIDE));

router.get('/', asyncHandler(async (req, res) => {
  const f = validate(req.query, {
    status: v.oneOf(['PENDING', 'APPROVED', 'REJECTED'], { optional: true }), type: v.oneOf(Object.keys(svc.TYPES), { optional: true }),
    mine: v.bool({ optional: true }) });
  res.json(await svc.list(req.actor, f, pagination(req.query)));
}));

router.get('/:id', asyncHandler(async (req, res) => {
  res.json({ data: await svc.get(pool, req.actor, idParam(req.params.id)) });
}));

router.post('/:id/decision', asyncHandler(async (req, res) => {
  const { decision, reason } = validate(req.body, { decision: v.oneOf(['APPROVE', 'REJECT']), reason: reasonRule() });
  const id = idParam(req.params.id);
  const status = await withTransaction((tx) => svc.decide(tx, { actor: req.actor, ip: req.ip }, { id, decision, reason }));
  res.json({ data: { ...(await svc.get(pool, req.actor, id)), status } });
}));

module.exports = router;
