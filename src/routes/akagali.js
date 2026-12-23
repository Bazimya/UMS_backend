'use strict';
/**
 * Akagali Leader portal API. Mounted at /api/akagali by app.js; only answers its own prefix and lets every other /api path fall
 * through. Same conventions as routes/community.js: JSON only, authenticated, errors in the shared API format.
 */
const express = require('express');
const { authenticate } = require('../lib/authz');
const { errorHandler } = require('../lib/apiErrors');

const router = express.Router();
const json = express.json({ limit: '100kb' });

router.use('/akagali', json, authenticate, require('../controllers/akagali'), errorHandler);

module.exports = router;
