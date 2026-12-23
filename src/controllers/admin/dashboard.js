'use strict';
const express = require('express');
const { P } = require('../../lib/authz/permissions');
const { requireAny } = require('../../lib/authz');
const { asyncHandler } = require('../../lib/http');
const svc = require('../../services/admin/dashboardService');

const router = express.Router();
router.get('/', requireAny(P.DASHBOARD_READ), asyncHandler(async (req, res) => res.json({ data: await svc.summary() })));
module.exports = router;
