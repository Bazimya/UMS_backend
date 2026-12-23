'use strict';
const express = require('express');
const { pool } = require('../../db');
const { P, RESPONSIBILITIES } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler, validate, v, idParam, pagination, reasonRule } = require('../../lib/http');
const { withTransaction } = require('../../lib/tx');
const accounts = require('../../services/admin/accountService');
const svc = require('../../services/admin/staffService');

const router = express.Router();
const ctx = (req) => ({ actor: req.actor, ip: req.ip });
const respRule = v.list(v.oneOf(RESPONSIBILITIES), { max: RESPONSIBILITIES.length, unique: true });

router.get('/responsibilities', requireAny(P.STAFF_READ), asyncHandler(async (req, res) => {
  const r = await pool.query('SELECT perm_code AS code, description FROM ums_authz_permissions WHERE perm_code = ANY($1::varchar[]) ORDER BY perm_code COLLATE "C"', [RESPONSIBILITIES]);
  res.json({ data: r.rows });
}));

router.post('/supervisor', requireAny(P.STAFF_MANAGE), asyncHandler(async (req, res) => {
  const { user_id: userId, reason } = validate(req.body, { user_id: v.int({ min: 1 }), reason: reasonRule() });
  res.json({ data: await withTransaction((tx) => svc.assignSupervisor(tx, ctx(req), userId, reason)) });
}));

router.post('/', requireAny(P.STAFF_MANAGE), asyncHandler(async (req, res) => {
  const r = accounts.rules;
  const input = validate(req.body, {
    username: r.username, password: r.password, first_name: r.firstName, last_name: r.lastName, phone: r.phone,
    email: { ...r.email, optional: true }, national_id: { ...r.nationalId, optional: true },
    responsibilities: { ...respRule, optional: true }, reason: reasonRule() });
  if (input.responsibilities && input.responsibilities.length && !req.actor.has(P.STAFF_PERMISSIONS_MANAGE)) {
    return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Assigning responsibilities requires the staff.permissions.manage permission' } });
  }
  const id = await withTransaction((tx) => svc.create(tx, ctx(req), input));
  return res.status(201).json({ data: await svc.get(id) });
}));

router.get('/', requireAny(P.STAFF_READ), asyncHandler(async (req, res) => {
  const f = validate(req.query, {
    status: v.oneOf(['ACTIVE', 'INACTIVE', 'SUSPENDED'], { optional: true }), responsibility: v.oneOf(RESPONSIBILITIES, { optional: true }),
    q: v.str({ max: 100, optional: true }) });
  res.json(await svc.list(f, pagination(req.query)));
}));

router.get('/:id', requireAny(P.STAFF_READ), asyncHandler(async (req, res) => res.json({ data: await svc.get(idParam(req.params.id)) })));

router.patch('/:id', requireAny(P.STAFF_MANAGE), asyncHandler(async (req, res) => {
  const r = accounts.rules;
  const input = validate(req.body, {
    first_name: { ...r.firstName, optional: true }, last_name: { ...r.lastName, optional: true },
    phone: { ...r.phone, optional: true }, email: { ...r.email, optional: true }, reason: reasonRule() });
  res.json({ data: (await withTransaction((tx) => svc.update(tx, ctx(req), idParam(req.params.id), input))).staff });
}));

for (const [path, active] of [['activate', true], ['deactivate', false]]) {
  router.post(`/:id/${path}`, requireAny(P.STAFF_MANAGE), asyncHandler(async (req, res) => {
    const { reason } = validate(req.body, { reason: reasonRule() });
    res.json({ data: await withTransaction((tx) => svc.setActive(tx, ctx(req), idParam(req.params.id), active, reason)) });
  }));
}

router.put('/:id/responsibilities', requireAny(P.STAFF_PERMISSIONS_MANAGE), asyncHandler(async (req, res) => {
  const { responsibilities, reason } = validate(req.body, { responsibilities: respRule, reason: reasonRule() });
  res.json({ data: await withTransaction((tx) => svc.setResponsibilities(tx, ctx(req), idParam(req.params.id), responsibilities, reason)) });
}));

router.get('/:id/activity', requireAny(P.STAFF_ACTIVITY_READ), asyncHandler(async (req, res) => {
  res.json({ data: await svc.activity(idParam(req.params.id), pagination(req.query)) });
}));

module.exports = router;
