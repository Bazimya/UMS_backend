'use strict';
const express = require('express');
const { P, ROLES } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler, validate, v, idParam, pagination, reasonRule, evidenceRule } = require('../../lib/http');
const { withTransaction } = require('../../lib/tx');
const accounts = require('../../services/admin/accountService');
const svc = require('../../services/admin/leaderService');

const router = express.Router();
const ctx = (req) => ({ actor: req.actor, ip: req.ip });
const LEADER_ROLES = [ROLES.ISIBO_LEADER, ROLES.AKAGALI_LEADER];
const code = v.int({ min: 0, max: 2147483647, optional: true });

router.post('/', requireAny(P.LEADER_CREATE), asyncHandler(async (req, res) => {
  const r = accounts.rules;
  const input = validate(req.body, {
    role: v.oneOf(LEADER_ROLES), username: r.username, password: r.password, first_name: r.firstName, last_name: r.lastName, phone: r.phone,
    email: { ...r.email, optional: true }, national_id: { ...r.nationalId, optional: true },
    isibo_code: code, akagali_code: code, reason: reasonRule() });
  const id = await withTransaction((tx) => svc.create(tx, ctx(req), input));
  res.status(201).json({ data: await svc.get(req.actor, id) });
}));

router.get('/', requireAny(P.LEADER_READ), asyncHandler(async (req, res) => {
  const f = validate(req.query, {
    role: v.oneOf(LEADER_ROLES, { optional: true }), status: v.oneOf(['ACTIVE', 'INACTIVE', 'SUSPENDED'], { optional: true }),
    akagali_code: code, isibo_code: code, q: v.str({ max: 100, optional: true }) });
  res.json(await svc.list(req.actor, f, pagination(req.query)));
}));

router.get('/:id', requireAny(P.LEADER_READ), asyncHandler(async (req, res) => {
  res.json({ data: await svc.get(req.actor, idParam(req.params.id)) });
}));

router.get('/:id/history', requireAny(P.LEADER_READ), asyncHandler(async (req, res) => {
  res.json({ data: await svc.history(req.actor, idParam(req.params.id), pagination(req.query)) });
}));

router.patch('/:id', requireAny(P.LEADER_UPDATE), asyncHandler(async (req, res) => {
  const r = accounts.rules;
  const input = validate(req.body, {
    first_name: { ...r.firstName, optional: true }, last_name: { ...r.lastName, optional: true },
    phone: { ...r.phone, optional: true }, email: { ...r.email, optional: true }, reason: reasonRule() });
  res.json({ data: (await withTransaction((tx) => svc.update(tx, ctx(req), idParam(req.params.id), input))).leader });
}));

for (const [path, active] of [['activate', true], ['deactivate', false]]) {
  router.post(`/:id/${path}`, requireAny(P.LEADER_STATUS_MANAGE), asyncHandler(async (req, res) => {
    const { reason } = validate(req.body, { reason: reasonRule() });
    res.json({ data: await withTransaction((tx) => svc.setActive(tx, ctx(req), idParam(req.params.id), active, reason)) });
  }));
}

for (const [path, type] of [['suspension-requests', 'LEADER_SUSPENSION'], ['reactivation-requests', 'LEADER_REACTIVATION']]) {
  router.post(`/:id/${path}`, requireAny(P.LEADER_SUSPENSION_REQUEST), asyncHandler(async (req, res) => {
    const input = validate(req.body, { reason: reasonRule(), evidence: evidenceRule() });
    const id = await withTransaction((tx) => svc.requestChange(tx, ctx(req), idParam(req.params.id), type, input));
    res.status(201).json({ data: { approval_request_id: id, status: 'PENDING' } });
  }));
}

module.exports = router;
