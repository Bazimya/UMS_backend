'use strict';
// Authentication for the new role/permission layer. Reuses the existing building blocks: cookie-session (ci_session),
// LoginModel.validateLogin (bcrypt against ums_users) - plus an account-status check from ums_account_profiles.
const express = require('express');
const bcrypt = require('bcryptjs');
const { pool } = require('../../db');
const LoginModel = require('../../models/LoginModel');
const audit = require('../../lib/audit');
const throttle = require('../../lib/loginThrottle');
const { authenticate, loadActor, SESSION_KEY } = require('../../lib/authz');
const { AppError, asyncHandler, validate, v, forbidden } = require('../../lib/http');
const { withTransaction } = require('../../lib/tx');
const accounts = require('../../services/admin/accountService');
const residents = require('../../services/community/residentService');

const router = express.Router();
const DUMMY_HASH = '$2b$10$CwTycUXWue0Thq9StjUM0uJ8.4wI9qVd9B4mY5cX4k0ZyZkq1Xo9G';   // equalises timing for unknown users
const BAD_LOGIN = () => new AppError(401, 'INVALID_CREDENTIALS', 'Invalid username or password');

router.post('/login', asyncHandler(async (req, res) => {
  const { username, password } = validate(req.body, {
    username: v.str({ max: 100 }), password: v.str({ max: 200, trim: false }) });
  if (throttle.isBlocked(req.ip, username)) throw new AppError(429, 'TOO_MANY_ATTEMPTS', 'Too many failed attempts. Try again later.');
  const row = await LoginModel.validateLogin(username, password);
  const actor = row ? await loadActor(row.usr_id) : null;       // null for unknown, inactive and suspended accounts
  if (!row) await bcrypt.compare(String(password), DUMMY_HASH);
  if (!actor) { throttle.fail(req.ip, username); throw BAD_LOGIN(); }
  throttle.succeed(req.ip, username);
  req.session[SESSION_KEY] = actor.userId;
  await audit.record(pool, { actor, ip: req.ip, action: 'LOGIN_SUCCEEDED', entityType: 'ACCOUNT', entityId: actor.userId });
  res.json({ data: actor.describe() });
}));

// Public: a resident turns the one-time activation code into an account and chooses their own password.
router.post('/activate', asyncHandler(async (req, res) => {
  const input = validate(req.body, {
    code: v.str({ min: 8, max: 20 }), national_id: accounts.rules.nationalId,
    date_of_birth: v.str({ min: 10, max: 10, pattern: /^\d{4}-\d{2}-\d{2}$/, patternMessage: 'must be YYYY-MM-DD' }),
    username: accounts.rules.username, password: accounts.rules.password });
  if (throttle.isBlocked(req.ip, 'activation')) throw new AppError(429, 'TOO_MANY_ATTEMPTS', 'Too many failed attempts. Try again later.');
  try {
    const out = await withTransaction((tx) => residents.activate(tx, { ip: req.ip }, input));
    if (!out.ok) throw new AppError(400, 'INVALID_ACTIVATION', 'The activation details are not valid or have expired');
    throttle.succeed(req.ip, 'activation');
    res.status(201).json({ data: { user_id: out.user_id, username: out.username } });
  } catch (e) {
    if (e instanceof AppError && e.code === 'INVALID_ACTIVATION') throttle.fail(req.ip, 'activation');
    throw e;
  }
}));

router.post('/logout', (req, res) => {
  if (req.session) delete req.session[SESSION_KEY];
  res.json({ data: { logged_out: true } });
});

router.get('/me', authenticate, (req, res) => res.json({ data: req.actor.describe() }));

router.patch('/me', authenticate, asyncHandler(async (req, res) => {
  const changes = validate(req.body, {
    first_name: { ...accounts.rules.firstName, optional: true }, last_name: { ...accounts.rules.lastName, optional: true },
    phone: { ...accounts.rules.phone, optional: true }, email: { ...accounts.rules.email, optional: true } });
  await withTransaction((tx) => accounts.updateProfile(tx, { actor: req.actor, ip: req.ip }, {
    userId: req.actor.userId, changes, reason: null, action: 'PROFILE_UPDATED' }));
  res.json({ data: (await loadActor(req.actor.userId)).describe() });
}));

router.post('/me/password', authenticate, asyncHandler(async (req, res) => {
  const { current_password: current, new_password: next } = validate(req.body, {
    current_password: v.str({ max: 200, trim: false }), new_password: accounts.rules.password });
  const stored = (await pool.query('SELECT usr_password FROM ums_users WHERE usr_id = $1', [req.actor.userId])).rows[0].usr_password;
  if (!(await bcrypt.compare(current, stored))) throw forbidden('The current password is incorrect');
  if (current === next) throw new AppError(422, 'VALIDATION_FAILED', 'The new password must differ from the current one');
  await withTransaction((tx) => accounts.changePassword(tx, { actor: req.actor, ip: req.ip }, { userId: req.actor.userId, newPassword: next }));
  res.json({ data: { changed: true } });
}));

module.exports = router;
