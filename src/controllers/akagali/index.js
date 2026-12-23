'use strict';
/**
 * Akagali Leader portal API - mounted at /api/akagali (see routes/akagali.js). Every route runs behind `authenticate`, names the
 * permission it needs, and the services take the jurisdiction (the actor's own Akagali) from the database, never from the request.
 */
const express = require('express');
const { P } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler, validate, v, idParam, pagination, invalid } = require('../../lib/http');
const { withTransaction } = require('../../lib/tx');
const portal = require('../../services/akagali/portalService');
const leaders = require('../../services/akagali/leaderService');
const referrals = require('../../services/akagali/referralService');
const notifications = require('../../services/notificationService');
const { toCsv } = require('../community/reports');

const router = express.Router();
const ctx = (req) => ({ actor: req.actor, ip: req.ip });
const portalOnly = requireAny(P.AKAGALI_PORTAL);
const villageQ = { village: v.int({ min: 0, optional: true }) };

router.get('/structure', portalOnly, asyncHandler(async (req, res) => res.json({ data: await portal.structure(req.actor) })));
router.get('/dashboard', portalOnly, asyncHandler(async (req, res) => {
  res.json({ data: await portal.dashboard(req.actor, validate(req.query, villageQ)) });
}));

/* Umudugudu units */
router.get('/villages', portalOnly, asyncHandler(async (req, res) => res.json({ data: await portal.villages(req.actor) })));
router.get('/villages/:code', portalOnly, asyncHandler(async (req, res) => res.json({ data: await portal.village(req.actor, idParam(req.params.code)) })));

/* Residents, households and families: READ-ONLY */
const peopleQ = { ...villageQ, isibo: v.int({ min: 0, optional: true }), q: v.str({ min: 1, max: 60, optional: true }) };
router.get('/households', requireAny(P.RESIDENT_READ), portalOnly, asyncHandler(async (req, res) => {
  res.json(await portal.households(req.actor, validate(req.query, peopleQ), pagination(req.query)));
}));
router.get('/households/:id', requireAny(P.RESIDENT_READ), portalOnly, asyncHandler(async (req, res) => res.json({ data: await portal.household(req.actor, idParam(req.params.id)) })));
router.post('/households/:id/corrections', requireAny(P.CORRECTION_REQUEST), portalOnly, asyncHandler(async (req, res) => {
  const input = validate(req.body, { message: v.str({ min: 5, max: 1000 }) });
  res.status(201).json({ data: await withTransaction((tx) => referrals.referCorrection(tx, ctx(req), idParam(req.params.id), input.message)) });
}));
router.get('/residents', requireAny(P.RESIDENT_READ), portalOnly, asyncHandler(async (req, res) => {
  const f = validate(req.query, { ...peopleQ, gender: v.oneOf(['male', 'female'], { optional: true }), status: v.oneOf(['active', 'moved', 'deceased'], { optional: true }),
    id_status: v.oneOf(['missing', 'recorded'], { optional: true }) });
  res.json(await portal.residents(req.actor, f, pagination(req.query)));
}));

/* Community */
router.get('/activities', requireAny(P.ACTIVITY_READ), portalOnly, asyncHandler(async (req, res) => res.json({ data: await portal.activities(req.actor, validate(req.query, villageQ)) })));
router.get('/infrastructure', requireAny(P.INFRASTRUCTURE_READ), portalOnly, asyncHandler(async (req, res) => {
  res.json({ data: await portal.infrastructure(req.actor, validate(req.query, { ...villageQ, category: v.str({ min: 1, max: 40, optional: true }) })) });
}));
router.get('/contributions', requireAny(P.CONTRIBUTION_READ), portalOnly, asyncHandler(async (req, res) => {
  res.json({ data: await portal.contributions(req.actor, validate(req.query, { ...villageQ, year: v.int({ min: 2000, max: 2100, optional: true }) })) });
}));

/* Reports */
router.get('/reports/villages', requireAny(P.REPORT_COMMUNITY), portalOnly, asyncHandler(async (req, res) => {
  const f = validate(req.query, { format: v.oneOf(['json', 'csv'], { optional: true }) });
  const rows = await portal.villageReport(req.actor);
  if (f.format !== 'csv') return res.json({ data: rows });
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="akagali-umudugudu-report.csv"', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
  return res.send(toCsv(rows));
}));

/* Komite Nyobozi */
router.get('/komite', requireAny(P.LEADER_READ), portalOnly, asyncHandler(async (req, res) => res.json({ data: await leaders.komite(req.actor) })));
router.post('/komite/leaders', requireAny(P.UMUDUGUDU_LEADER_MANAGE), asyncHandler(async (req, res) => {
  const input = validate(req.body, {
    village_code: v.int({ min: 0 }), firstname: v.str({ max: 100 }), lastname: v.str({ max: 100 }),
    nid: v.str({ min: 16, max: 16, pattern: /^\d{16}$/, patternMessage: 'must be a 16-digit National ID' }),
    phone: v.str({ min: 9, max: 16, pattern: /^\+?\d{9,15}$/, patternMessage: 'must be a phone number' }),
    username: v.str({ min: 3, max: 100, pattern: /^[A-Za-z0-9._-]+$/, patternMessage: 'use letters, digits, . _ - only' }) });
  res.status(201).json({ data: await withTransaction((tx) => leaders.addLeader(tx, ctx(req), input)) });
}));
router.post('/komite/leaders/:id/activation', requireAny(P.UMUDUGUDU_LEADER_MANAGE), asyncHandler(async (req, res) => {
  res.json({ data: await withTransaction((tx) => leaders.reissueActivation(tx, ctx(req), idParam(req.params.id))) });
}));
router.post('/komite/leaders/:id/end', requireAny(P.UMUDUGUDU_LEADER_MANAGE), asyncHandler(async (req, res) => {
  const input = validate(req.body, { reason: v.str({ min: 5, max: 1000 }) });
  res.json({ data: await withTransaction((tx) => leaders.endTerm(tx, ctx(req), idParam(req.params.id), input.reason)) });
}));

/* Notifications (the actor's own rows only) */
router.get('/notifications', requireAny(P.NOTIFICATION_READ), asyncHandler(async (req, res) => {
  const f = validate(req.query, { unread: v.bool({ optional: true }) });
  const p = pagination(req.query, { defaultLimit: 30 });
  res.json(await notifications.list(req.actor.userId, { unread: f.unread, limit: p.limit, offset: p.offset }));
}));
router.post('/notifications/read-all', requireAny(P.NOTIFICATION_READ), asyncHandler(async (req, res) => {
  res.json({ data: { marked: await notifications.markAllRead(req.actor.userId) } });
}));
router.post('/notifications/:id/read', requireAny(P.NOTIFICATION_READ), asyncHandler(async (req, res) => {
  if (!(await notifications.markRead(req.actor.userId, idParam(req.params.id)))) throw invalid({ id: 'notification not found' });
  res.json({ data: { read: true } });
}));

module.exports = router;
