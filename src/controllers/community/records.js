'use strict';
// Visitors, activities, infrastructure and posts.
const express = require('express');
const { P, SCOPE } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler, validate, v, idParam, pagination, reasonRule, forbidden } = require('../../lib/http');
const { withTransaction } = require('../../lib/tx');
const accounts = require('../../services/admin/accountService');
const visitors = require('../../services/community/visitorService');
const activities = require('../../services/community/activityService');
const infra = require('../../services/community/infrastructureService');
const posts = require('../../services/community/postService');

const ctx = (req) => ({ actor: req.actor, ip: req.ip });
const date = (o) => v.str({ min: 10, max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/, patternMessage: 'must be YYYY-MM-DD', ...o });
const text = (o) => v.str({ min: 1, max: 5000, ...o });
const count = () => v.int({ min: 0, max: 1000000, optional: true });
const anyOf = (perms) => (req, res, next) => (req.actor.hasAny(...perms) || req.actor.householdId !== null ? next() : next(forbidden()));

/* ---- visitors */
const vis = express.Router();
vis.post('/', requireAny(P.HOUSEHOLD_MANAGE), asyncHandler(async (req, res) => {
  const r = accounts.rules;
  const input = validate(req.body, { first_name: r.firstName, last_name: r.lastName, phone: { ...r.phone, optional: true }, origin: v.str({ max: 200 }), national_id: { ...r.nationalId, optional: true }, arrived_at: v.date({ optional: true }) });
  res.status(201).json({ data: await withTransaction((tx) => visitors.register(tx, ctx(req), input)) });
}));
vis.get('/', anyOf([P.VISITOR_READ]), asyncHandler(async (req, res) => {
  const f = validate(req.query, { status: v.oneOf(['PRESENT', 'DEPARTED'], { optional: true }), isibo_code: v.int({ min: 0, optional: true }), akagali_code: v.int({ min: 0, optional: true }),
    from: v.date({ optional: true }), to: v.date({ optional: true }), q: v.str({ max: 100, optional: true }) });
  res.json(await visitors.list(req.actor, f, pagination(req.query)));
}));
vis.get('/:id', anyOf([P.VISITOR_READ]), asyncHandler(async (req, res) => res.json({ data: await visitors.get(req.actor, idParam(req.params.id)) })));
vis.post('/:id/depart', requireAny(P.HOUSEHOLD_MANAGE), asyncHandler(async (req, res) => res.json({ data: await withTransaction((tx) => visitors.depart(tx, ctx(req), idParam(req.params.id))) })));

/* ---- activities */
const act = express.Router();
const actFields = () => ({ title: v.str({ max: 200 }), description: text({ optional: true }), date: date(), achievements: text({ optional: true }), participants: count(), women: count(), men: count(), youth: count(),
  cost: v.int({ min: 0, max: 100000000000, optional: true }), cost_note: v.str({ max: 300, optional: true }), kind: v.oneOf(['UMUGANDA', 'OTHER'], { optional: true }), status: v.oneOf(['PLANNED', 'COMPLETED', 'CANCELLED'], { optional: true }) });
act.get('/', anyOf([P.ACTIVITY_READ]), asyncHandler(async (req, res) => {
  const f = validate(req.query, { isibo_code: v.int({ min: 0, optional: true }), akagali_code: v.int({ min: 0, optional: true }), status: v.oneOf(['PLANNED', 'COMPLETED', 'CANCELLED'], { optional: true }),
    kind: v.oneOf(['UMUGANDA', 'OTHER'], { optional: true }), from: date({ optional: true }), to: date({ optional: true }) });
  res.json(await activities.list(req.actor, f, pagination(req.query)));
}));
act.post('/', requireAny(P.ACTIVITY_MANAGE), asyncHandler(async (req, res) => {
  const input = validate(req.body, { ...actFields(), isibo_code: v.int({ min: 0, optional: true }) });
  res.status(201).json({ data: await withTransaction((tx) => activities.create(tx, ctx(req), input)) });
}));
act.get('/:id', anyOf([P.ACTIVITY_READ]), asyncHandler(async (req, res) => res.json({ data: await activities.get(req.actor, idParam(req.params.id)) })));
act.patch('/:id', requireAny(P.ACTIVITY_MANAGE), asyncHandler(async (req, res) => {
  const f = actFields();
  const input = validate(req.body, { ...Object.fromEntries(Object.entries(f).map(([k, r]) => [k, { ...r, optional: true }])), reason: reasonRule({ optional: true }) });
  res.json({ data: await withTransaction((tx) => activities.update(tx, ctx(req), idParam(req.params.id), input)) });
}));

/* ---- infrastructure */
const inf = express.Router();
const infRead = [P.INFRASTRUCTURE_READ];
inf.get('/categories', anyOf(infRead), asyncHandler(async (req, res) => res.json({ data: await infra.categories() })));
inf.get('/', anyOf(infRead), asyncHandler(async (req, res) => {
  const f = validate(req.query, { category: v.str({ max: 30, optional: true }), isibo_code: v.int({ min: 0, optional: true }), akagali_code: v.int({ min: 0, optional: true }),
    status: v.oneOf(['ACTIVE', 'CLOSED'], { optional: true }), q: v.str({ max: 100, optional: true }) });
  res.json(await infra.list(req.actor, f, pagination(req.query)));
}));
inf.post('/', requireAny(P.INFRASTRUCTURE_MANAGE), asyncHandler(async (req, res) => {
  const input = validate(req.body, { category: v.str({ max: 30 }), name: v.str({ max: 200 }), owner: v.str({ max: 200, optional: true }), contact: v.str({ max: 100, optional: true }), description: text({ optional: true }), isibo_code: v.int({ min: 0, optional: true }) });
  res.status(201).json({ data: await withTransaction((tx) => infra.create(tx, ctx(req), input)) });
}));
inf.get('/:id', anyOf(infRead), asyncHandler(async (req, res) => res.json({ data: await infra.get(req.actor, idParam(req.params.id)) })));
inf.get('/:id/history', requireAny(P.INFRASTRUCTURE_MANAGE, P.INFRASTRUCTURE_READ), asyncHandler(async (req, res) => res.json(await infra.history(req.actor, idParam(req.params.id), pagination(req.query)))));
inf.patch('/:id', requireAny(P.INFRASTRUCTURE_MANAGE), asyncHandler(async (req, res) => {
  const input = validate(req.body, { category: v.str({ max: 30, optional: true }), name: v.str({ max: 200, optional: true }), owner: v.str({ max: 200, optional: true }), contact: v.str({ max: 100, optional: true }),
    description: text({ optional: true }), status: v.oneOf(['ACTIVE', 'CLOSED'], { optional: true }), reason: reasonRule({ optional: true }) });
  res.json({ data: await withTransaction((tx) => infra.update(tx, ctx(req), idParam(req.params.id), input)) });
}));

/* ---- posts */
const pst = express.Router();
const postReaders = [P.POST_READ];
pst.get('/', anyOf(postReaders), asyncHandler(async (req, res) => {
  const f = validate(req.query, { kind: v.oneOf(['ANNOUNCEMENT', 'NOTICE', 'LOOKING_FOR', 'FOUND_ITEM'], { optional: true }), status: v.oneOf(['PUBLISHED', 'CLOSED', 'HIDDEN'], { optional: true }), mine: v.bool({ optional: true }) });
  res.json(await posts.list(req.actor, f, pagination(req.query)));
}));
pst.post('/', requireAny(P.POST_CREATE, P.ANNOUNCEMENT_MANAGE), asyncHandler(async (req, res) => {
  const input = validate(req.body, { kind: v.oneOf(['ANNOUNCEMENT', 'NOTICE', 'LOOKING_FOR', 'FOUND_ITEM']), title: v.str({ max: 200 }), body: text(),
    scope_type: v.oneOf([SCOPE.PLATFORM, SCOPE.AKAGALI, SCOPE.ISIBO], { optional: true }), scope_id: v.int({ min: 0, optional: true }) });
  res.status(201).json({ data: await withTransaction((tx) => posts.create(tx, ctx(req), input)) });
}));
pst.get('/:id', anyOf(postReaders), asyncHandler(async (req, res) => res.json({ data: await posts.get(req.actor, idParam(req.params.id)) })));
pst.get('/:id/replies', anyOf(postReaders), asyncHandler(async (req, res) => res.json({ data: await posts.replies(req.actor, idParam(req.params.id)) })));
pst.post('/:id/replies', anyOf(postReaders), asyncHandler(async (req, res) => {
  const { body } = validate(req.body, { body: text({ max: 2000 }) });
  res.status(201).json({ data: await withTransaction((tx) => posts.reply(tx, ctx(req), idParam(req.params.id), body)) });
}));
pst.post('/:id/close', anyOf(postReaders), asyncHandler(async (req, res) => res.json({ data: await withTransaction((tx) => posts.close(tx, ctx(req), idParam(req.params.id))) })));
pst.post('/:id/hide', requireAny(P.ANNOUNCEMENT_MANAGE), asyncHandler(async (req, res) => {
  const { reason } = validate(req.body, { reason: reasonRule() });
  res.json({ data: await withTransaction((tx) => posts.hide(tx, ctx(req), idParam(req.params.id), reason)) });
}));

module.exports = { visitors: vis, activities: act, infrastructure: inf, posts: pst };
