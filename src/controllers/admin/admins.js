'use strict';
const express = require('express');
const { P, ROLES } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler, validate, v, idParam, pagination, reasonRule } = require('../../lib/http');
const { withTransaction } = require('../../lib/tx');
const accounts = require('../../services/admin/accountService');
const svc = require('../../services/admin/adminAccountService');

const router = express.Router();
const ctx = (req) => ({ actor: req.actor, ip: req.ip });
const STATUSES = ['ACTIVE', 'INACTIVE', 'SUSPENDED'];

router.get('/', requireAny(P.ADMIN_ACCOUNT_READ), asyncHandler(async (req, res) => {
  const f = validate(req.query, { status: v.oneOf(STATUSES, { optional: true }), role: v.oneOf([ROLES.ADMIN, ROLES.SENIOR_ADMIN], { optional: true }) });
  res.json(await svc.list(f, pagination(req.query)));
}));

router.get('/:id', requireAny(P.ADMIN_ACCOUNT_READ), asyncHandler(async (req, res) => {
  res.json({ data: await svc.get(idParam(req.params.id)) });
}));

router.post('/', requireAny(P.ADMIN_ACCOUNT_MANAGE), asyncHandler(async (req, res) => {
  const r = accounts.rules;
  const input = validate(req.body, {
    role: v.oneOf([ROLES.ADMIN, ROLES.SENIOR_ADMIN]), username: r.username, password: r.password, first_name: r.firstName, last_name: r.lastName,
    phone: r.phone, email: { ...r.email, optional: true }, national_id: { ...r.nationalId, optional: true }, reason: reasonRule() });
  res.status(201).json({ data: await withTransaction((tx) => svc.create(tx, ctx(req), input)) });
}));

router.patch('/:id/status', requireAny(P.ADMIN_ACCOUNT_MANAGE), asyncHandler(async (req, res) => {
  const { status, reason } = validate(req.body, { status: v.oneOf(STATUSES), reason: reasonRule() });
  res.json({ data: await withTransaction((tx) => svc.setStatus(tx, ctx(req), idParam(req.params.id), status, reason)) });
}));

module.exports = router;
