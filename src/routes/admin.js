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
const { AppError, notFound } = require('../lib/http');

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

const PG_MESSAGES = {
  ums_account_profiles_nid_uq: [409, 'A person with this national ID already has an account'],
  ums_user_roles_one_supervisor: [409, 'The Checking Team already has a supervisor'],
  ums_approval_requests_one_pending: [409, 'A request of this type is already pending for this record'],
};

// eslint-disable-next-line no-unused-vars
router.use(['/auth', '/approvals', '/admin'], (err, req, res, next) => {
  let status = 500;
  let code = 'INTERNAL_ERROR';
  let message = 'Internal server error';
  let details;
  if (err instanceof AppError) ({ status, code, message, details } = err);
  else if (err && err.type === 'entity.parse.failed') { status = 400; code = 'BAD_JSON'; message = 'Malformed JSON body'; }
  else if (err && err.type === 'entity.too.large') { status = 413; code = 'PAYLOAD_TOO_LARGE'; message = 'Request body too large'; }
  else if (err && err.code === '23505') { [status, message] = PG_MESSAGES[err.constraint] || [409, 'A record with the same unique value already exists']; code = 'CONFLICT'; }
  else if (err && err.code === '23503') { status = 409; code = 'CONFLICT'; message = 'The record references, or is referenced by, other records'; }
  else if (err && err.code === '23001') { status = 409; code = 'CONFLICT'; message = 'These records are append-only and cannot be changed or deleted'; }
  else if (err && ['22P02', '22003', '22007', '22008', '22001'].includes(err.code)) { status = 400; code = 'BAD_REQUEST'; message = 'A value is out of range or malformed'; }
  if (status === 500) console.error('[admin-api]', req.method, req.originalUrl, err && (err.code || ''), err && err.message);   // never the body or parameters
  res.status(status).json({ error: { code, message, ...(details ? { details } : {}) } });
});

module.exports = router;
