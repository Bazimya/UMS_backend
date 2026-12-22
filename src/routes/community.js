'use strict';
/**
 * Community API (households, residents, relocation, units, settings, attachments ...). Mounted at /api by app.js; it only
 * answers the prefixes below and lets every other path fall through. All routes require a signed-in account; each route names
 * the permission it needs and the services re-check jurisdiction / ownership of the specific record.
 */
const express = require('express');
const { authenticate } = require('../lib/authz');
const { errorHandler } = require('../lib/apiErrors');

const router = express.Router();
const PREFIXES = ['/units', '/residents', '/households', '/household', '/correction-requests', '/relocations', '/settings', '/attachments', '/visitors', '/activities', '/infrastructure', '/posts', '/contributions', '/elections', '/reports'];
const json = express.json({ limit: '100kb' });

// Payment provider callbacks are not session based: the provider adapter verifies authenticity. No adapter is registered yet -> 404.
router.post('/payments/callback/:provider', json, async (req, res, next) => {
  try {
    const { withTransaction } = require('../lib/tx');
    const out = await withTransaction((tx) => require('../services/community/contributionService').handleCallback(tx, req.params.provider, req.body, req.headers, req.ip));
    res.json({ data: { reference: out.reference, status: out.status } });
  } catch (e) { next(e); }
});
router.use('/payments', errorHandler);

router.use(PREFIXES, (req, res, next) => (req.is('multipart/form-data') ? next() : json(req, res, next)));
router.use(PREFIXES, authenticate);
const res = require('../controllers/community/residents');
router.use('/units', require('../controllers/community/units'));
router.use('/residents', res.residents);
router.use('/households', res.households);
router.use('/household', res.own);
router.use('/correction-requests', res.corrections);
router.use('/relocations', require('../controllers/community/relocations'));
router.use('/settings', require('../controllers/community/settings'));
router.use('/attachments', require('../controllers/community/attachments'));
const rec = require('../controllers/community/records');
router.use('/visitors', rec.visitors);
router.use('/activities', rec.activities);
router.use('/infrastructure', rec.infrastructure);
router.use('/posts', rec.posts);
router.use('/contributions', require('../controllers/community/contributions'));
router.use('/elections', require('../controllers/community/voting'));
router.use('/reports', require('../controllers/community/reports'));
router.use(PREFIXES, errorHandler);

module.exports = router;
