'use strict';
const express = require('express');
const { P } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler, validate, v, pagination } = require('../../lib/http');
const svc = require('../../services/community/unitService');

const router = express.Router();
router.use(requireAny(P.UNIT_READ));
router.get('/akagali', asyncHandler(async (req, res) => {
  res.json(await svc.listAkagali(req.actor, validate(req.query, { q: v.str({ max: 100, optional: true }) }), pagination(req.query, { defaultLimit: 50 })));
}));
router.get('/isibo', asyncHandler(async (req, res) => {
  const f = validate(req.query, { q: v.str({ max: 100, optional: true }), akagali_code: v.int({ min: 0, optional: true }) });
  res.json(await svc.listIsibo(req.actor, f, pagination(req.query, { defaultLimit: 50 })));
}));
module.exports = router;
