'use strict';
/**
 * /api/v1 - JSON API for the upgraded modules. Responses: { data } on success, { error: { code, message, details } } on failure.
 * Authentication reuses the legacy session cookie, so one login serves both the legacy pages and the new app.
 */
const express = require('express');
const { HttpError, requireAuth, requireAppHeader } = require('./http');

const router = express.Router();
router.use(requireAppHeader);
// no login needed: asking for / completing a password reset from the login page
router.use(require('./passwordResets').publicRouter);
router.use(requireAuth);
router.use(require('./units'));
router.use(require('./residents'));
router.use(require('./leadership'));
router.use(require('./handovers'));
router.use(require('./villages'));
router.use(require('./passwordResets'));
router.use(require('./notifications'));

router.use((req, res) => res.status(404).json({ error: { code: 'not_found', message: 'No such endpoint' } }));
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
  if (err.code === '23505') return res.status(409).json({ error: { code: 'conflict', message: 'This record already exists', details: err.detail } });
  if (err.code === 'P0001' && /^UMS:/.test(err.message)) {   // business rule raised by a trigger
    return res.status(409).json({ error: { code: 'conflict', message: err.message.replace(/^UMS:\s*/, '') } });
  }
  // a value the database cannot read as a number (e.g. /households/abc): the client's mistake, not a server error
  if (err.code === '22P02' || err.code === '22003') return res.status(400).json({ error: { code: 'validation_failed', message: 'Invalid value in the request' } });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'bad_json', message: 'Malformed JSON' } });
  console.error(err);
  return res.status(500).json({ error: { code: 'internal', message: process.env.NODE_ENV === 'production' ? 'Internal error' : err.message } });
});

module.exports = router;
