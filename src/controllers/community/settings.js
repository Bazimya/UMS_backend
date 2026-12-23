'use strict';
const express = require('express');
const { P } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler, validate, v, reasonRule } = require('../../lib/http');
const { withTransaction } = require('../../lib/tx');
const svc = require('../../services/community/settingsService');

const router = express.Router();
router.get('/', requireAny(P.SETTINGS_READ), asyncHandler(async (req, res) => res.json({ data: await svc.list() })));
router.patch('/:key', requireAny(P.SETTINGS_MANAGE), asyncHandler(async (req, res) => {
  const { value, reason } = validate(req.body, { value: v.int({ min: 0 }), reason: reasonRule() });
  res.json({ data: await withTransaction((tx) => svc.update(tx, { actor: req.actor, ip: req.ip }, String(req.params.key).slice(0, 60), value, reason)) });
}));
module.exports = router;
