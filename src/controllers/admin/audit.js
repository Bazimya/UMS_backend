'use strict';
const express = require('express');
const { P } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler, validate, v, pagination } = require('../../lib/http');
const svc = require('../../services/admin/auditService');

const router = express.Router();
router.get('/', requireAny(P.AUDIT_READ), asyncHandler(async (req, res) => {
  const q = validate(req.query, {
    actor_id: v.int({ min: 1, optional: true }), action: v.str({ max: 80, optional: true }), entity_type: v.str({ max: 50, optional: true }),
    entity_id: v.str({ max: 64, optional: true }), approval_id: v.int({ min: 1, optional: true }), incident_id: v.int({ min: 1, optional: true }),
    from: v.date({ optional: true }), to: v.date({ optional: true }) });
  const f = { actorId: q.actor_id, action: q.action, entityType: q.entity_type, entityId: q.entity_id, approvalId: q.approval_id, incidentId: q.incident_id, from: q.from, to: q.to };
  res.json(await svc.list(f, pagination(req.query)));
}));
module.exports = router;
