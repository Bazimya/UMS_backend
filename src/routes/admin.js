'use strict';
/**
 * Admin API (new role/permission layer). Mounted at /api by app.js; it only answers these prefixes and lets every
 * other /api path fall through to the existing routes:
 *
 *   /api/auth/*        login, logout, own profile, own password
 *   /api/approvals/*   approval inbox shared by Admin, Akagali Leader, Senior Admin
 *   /api/admin/*       admins, leaders, staff, elections, incidents, dashboard, audit-logs
 *
 * Every route except /auth/login and /auth/logout runs behind `authenticate`; each route then names the
 * permission(s) it needs (requireAny) and services re-check jurisdiction for the specific record.
 */
const express = require('express');
const { authenticate } = require('../lib/authz');
const { notFound } = require('../lib/http');
const { errorHandler } = require('../lib/apiErrors');

const router = express.Router();
const json = express.json({ limit: '100kb' });          // JSON only: urlencoded/form posts are not accepted by these endpoints

router.use(['/auth', '/approvals', '/admin'], json);
router.use('/auth', require('../controllers/admin/auth'));
router.use('/approvals', authenticate, require('../controllers/admin/approvals'));

const admin = express.Router();
admin.use(authenticate);
admin.use('/admins', require('../controllers/admin/admins'));
admin.use('/leaders', require('../controllers/admin/leaders'));
admin.use('/staff', require('../controllers/admin/staff'));
admin.use('/elections', require('../controllers/admin/elections'));
admin.use('/incidents', require('../controllers/admin/incidents'));
admin.use('/dashboard', require('../controllers/admin/dashboard'));
admin.use('/audit-logs', require('../controllers/admin/audit'));
admin.use((req, res, next) => next(notFound('Endpoint not found')));
router.use('/admin', admin);

router.use(['/auth', '/approvals', '/admin'], errorHandler);

module.exports = router;
