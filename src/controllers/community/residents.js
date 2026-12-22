'use strict';
// Residents, households, correction requests and the signed-in household's own view.
const express = require('express');
const { P } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler, validate, v, idParam, pagination, reasonRule, forbidden, invalid, notFound } = require('../../lib/http');
const { withTransaction } = require('../../lib/tx');
const accounts = require('../../services/admin/accountService');
const svc = require('../../services/community/residentService');

const ctx = (req) => ({ actor: req.actor, ip: req.ip });
const RELATIONSHIPS = ['SPOUSE', 'CHILD', 'PARENT', 'SIBLING', 'OTHER'];
const r = accounts.rules;
const person = () => ({
  first_name: r.firstName, last_name: r.lastName, gender: v.oneOf(['MALE', 'FEMALE']), date_of_birth: v.str({ min: 10, max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/, patternMessage: 'must be YYYY-MM-DD' }),
  national_id: { ...r.nationalId, optional: true }, phone: { ...r.phone, optional: true }, email: { ...r.email, optional: true }, confirm_not_duplicate: v.bool({ optional: true }) });
const anyAccess = (perms) => (req, res, next) => (req.actor.hasAny(...perms) || req.actor.householdId !== null ? next() : next(forbidden()));

/* ---- /api/residents */
const residents = express.Router();
residents.get('/', anyAccess([P.RESIDENT_READ, P.RESIDENT_SEARCH]), asyncHandler(async (req, res) => {
  const f = validate(req.query, {
    q: v.str({ min: 2, max: 100, optional: true }), national_id: { ...r.nationalId, optional: true }, isibo_code: v.int({ min: 0, optional: true }), akagali_code: v.int({ min: 0, optional: true }),
    household_id: v.int({ min: 1, optional: true }), verification: v.oneOf(['PENDING', 'VERIFIED', 'REJECTED'], { optional: true }), status: v.oneOf(['ACTIVE', 'REMOVED'], { optional: true }),
    category: v.oneOf(['CHILD', 'ADULT_WITH_ID', 'ADULT_NO_ID'], { optional: true }) });
  if (svc.requiresTerm(req.actor) && !f.q) throw invalid({ q: 'is required: type at least 2 characters of the name' });
  res.json(await svc.list(req.actor, f, pagination(req.query)));
}));
residents.post('/', requireAny(P.RESIDENT_REGISTER), asyncHandler(async (req, res) => {
  const input = validate(req.body, { ...person(), isibo_code: v.int({ min: 0, optional: true }), household_id: v.int({ min: 1, optional: true }), house_number: v.str({ max: 30, optional: true }),
    relationship: v.oneOf(RELATIONSHIPS, { optional: true }) });
  res.status(201).json({ data: await withTransaction((tx) => svc.registerIndividual(tx, ctx(req), input)) });
}));
residents.get('/:id', asyncHandler(async (req, res) => res.json({ data: await svc.get(req.actor, idParam(req.params.id)) })));
residents.patch('/:id', requireAny(P.HOUSEHOLD_MANAGE), asyncHandler(async (req, res) => {
  const body = validate(req.body, Object.fromEntries(Object.entries({ ...person(), relationship: v.oneOf(RELATIONSHIPS) }).filter(([k]) => k !== 'confirm_not_duplicate').map(([k, rule]) => [k, { ...rule, optional: true }])));
  res.json({ data: await withTransaction((tx) => svc.updateMember(tx, ctx(req), idParam(req.params.id), body)) });
}));
residents.post('/:id/verify', requireAny(P.RESIDENT_VERIFY), asyncHandler(async (req, res) => {
  const input = validate(req.body, { status: v.oneOf(['VERIFIED', 'REJECTED']), note: v.str({ min: 3, max: 1000, optional: true }) });
  res.json({ data: await withTransaction((tx) => svc.verify(tx, ctx(req), idParam(req.params.id), input)) });
}));
residents.post('/:id/remove', requireAny(P.RESIDENT_REMOVE), asyncHandler(async (req, res) => {
  const input = validate(req.body, { reason_code: v.oneOf(['RELOCATION', 'DEATH', 'SUSPICIOUS', 'OTHER']), note: reasonRule({ max: 1000 }) });
  res.json({ data: await withTransaction((tx) => svc.remove(tx, ctx(req), idParam(req.params.id), input)) });
}));
residents.post('/:id/invitations', requireAny(P.RESIDENT_INVITE), asyncHandler(async (req, res) => {
  res.status(201).json({ data: await withTransaction((tx) => svc.invite(tx, ctx(req), idParam(req.params.id))) });
}));
for (const [path, active] of [['activate', true], ['deactivate', false]]) {
  residents.post(`/:id/account/${path}`, requireAny(P.RESIDENT_ACCOUNT_MANAGE), asyncHandler(async (req, res) => {
    const { reason } = validate(req.body, { reason: reasonRule() });
    res.json({ data: await withTransaction((tx) => svc.setAccountStatus(tx, ctx(req), idParam(req.params.id), active, reason)) });
  }));
}

/* ---- /api/households */
const households = express.Router();
households.get('/', requireAny(P.RESIDENT_READ), asyncHandler(async (req, res) => {
  const f = validate(req.query, { isibo_code: v.int({ min: 0, optional: true }), akagali_code: v.int({ min: 0, optional: true }), status: v.oneOf(['ACTIVE', 'IN_TRANSFER', 'CLOSED'], { optional: true }) });
  res.json(await svc.listHouseholds(req.actor, f, pagination(req.query)));
}));
households.post('/', requireAny(P.RESIDENT_REGISTER), asyncHandler(async (req, res) => {
  const input = validate(req.body, { ...person(), isibo_code: v.int({ min: 0, optional: true }), house_number: v.str({ max: 30, optional: true }) });
  res.status(201).json({ data: await withTransaction((tx) => svc.registerHousehold(tx, ctx(req), input)) });
}));
households.get('/:id', asyncHandler(async (req, res) => res.json({ data: await svc.getHousehold(req.actor, idParam(req.params.id)) })));
households.post('/:id/residents', anyAccess([P.RESIDENT_REGISTER]), asyncHandler(async (req, res) => {
  const input = validate(req.body, { ...person(), relationship: v.oneOf(RELATIONSHIPS, { optional: true }) });
  res.status(201).json({ data: await withTransaction((tx) => svc.addResident(tx, ctx(req), idParam(req.params.id), input)) });
}));
households.post('/:id/correction-requests', requireAny(P.CORRECTION_REQUEST), asyncHandler(async (req, res) => {
  const input = validate(req.body, { resident_id: v.int({ min: 1, optional: true }), field: v.str({ max: 40 }), note: reasonRule({ max: 1000 }) });
  res.status(201).json({ data: await withTransaction((tx) => svc.requestCorrection(tx, ctx(req), idParam(req.params.id), input)) });
}));

/* ---- /api/household : the signed-in resident's own household */
const own = express.Router();
own.get('/', asyncHandler(async (req, res) => {
  if (req.actor.householdId === null) throw notFound('You do not belong to a household');
  res.json({ data: await svc.getHousehold(req.actor, req.actor.householdId) });
}));
own.post('/members', requireAny(P.HOUSEHOLD_MANAGE), asyncHandler(async (req, res) => {
  const input = validate(req.body, { ...person(), relationship: v.oneOf(RELATIONSHIPS, { optional: true }) });
  res.status(201).json({ data: await withTransaction((tx) => svc.addResident(tx, ctx(req), req.actor.householdId, input)) });
}));

/* ---- /api/correction-requests */
const corrections = express.Router();
corrections.get('/', anyAccess([P.RESIDENT_READ]), asyncHandler(async (req, res) => {
  const f = validate(req.query, { status: v.oneOf(['OPEN', 'RESOLVED', 'DISMISSED'], { optional: true }), household_id: v.int({ min: 1, optional: true }) });
  res.json(await svc.listCorrections(req.actor, f, pagination(req.query)));
}));
corrections.post('/:id/resolve', requireAny(P.HOUSEHOLD_MANAGE), asyncHandler(async (req, res) => {
  const input = validate(req.body, { status: v.oneOf(['RESOLVED', 'DISMISSED']), note: v.str({ max: 1000, optional: true }) });
  res.json({ data: await withTransaction((tx) => svc.resolveCorrection(tx, ctx(req), idParam(req.params.id), input)) });
}));

module.exports = { residents, households, own, corrections };
