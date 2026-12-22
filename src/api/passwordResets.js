'use strict';
/**
 * Leader-assisted password reset (decision: no SMS / e-mail; identity is confirmed in person by a leader).
 *
 *  1. POST /public/password-reset            {username}            from the login page, no login needed
 *  2. GET  /password-resets                                         leaders: open requests they may act on
 *     POST /password-resets/:id/issue        {note}                leader confirmed identity -> one-time code (shown once)
 *     POST /password-resets/:id/reject       {note}
 *  3. POST /public/password-reset/complete   {username, code, new_password, confirm_password}
 *
 * Who may issue a code for whom:
 *   - nobody for their own account; a SystemAdmin account only by another SystemAdmin; SystemAdmin for anyone else;
 *   - a family: Isibo, village leader, Akagari, Sector or District official whose jurisdiction contains the household;
 *   - a leader or committee member: someone on the leadership line strictly above their unit (same rule as verifying
 *     appointments, so village leaders do not act on other leaders while OD-03 is undecided).
 * The public endpoints never reveal whether an account exists.
 */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const express = require('express');
const { loadPrincipal, canAccessHousehold } = require('../lib/auth');
const { holdsLeadershipLine } = require('../lib/settings');
const { hash } = require('../models/passwords');
const { helpers: { strictlyAbove } } = require('./leadership');
const { pool, tx, one } = require('./db');
const { h, validate, forbidden, notFound, bad, conflict, audit, HttpError } = require('./http');

const CODE_MINUTES = 30;            // an issued code is valid this long
const REQUEST_DAYS = 7;             // an unanswered request expires after this
const MAX_CODE_ATTEMPTS = 5;        // wrong codes before the code is cancelled
const MAX_REQUESTS_PER_IP_HOUR = 10;
const FAMILY_HELPERS = ['Isibo', 'Admin', 'Akagari', 'Sector', 'District'];
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // no 0/O, 1/I/L: easy to read out and type
const GENERIC_REQUEST = 'If this account exists, the request was sent. Go to your leader with your ID card to receive a code.';
const GENERIC_CODE = 'The code is wrong or has expired. Ask your leader for a new one.';

const newCode = () => Array.from(crypto.randomBytes(8), (b) => ALPHABET[b % ALPHABET.length]).join('').replace(/^(.{4})/, '$1-');
const normalizeCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const toId = (x) => (/^\d{1,9}$/.test(String(x)) ? Number(x) : 0);

/** the principal of any user (same rules as at login): role, unit, household */
const principalOf = (userId) => loadPrincipal({ session: { userid: userId } }, { internal: true });

async function canIssue(issuer, target) {
  if (!target || issuer.userId === target.userId) return false;
  if (target.role === 'SystemAdmin') return issuer.role === 'SystemAdmin';
  if (issuer.role === 'SystemAdmin') return true;
  if (target.role === 'Family') return FAMILY_HELPERS.includes(issuer.role) && canAccessHousehold(issuer, target.leaderId);
  return (await holdsLeadershipLine(issuer)) && target.unitId != null && strictlyAbove(issuer, target.unitId);
}

/** closes stale rows so lists and checks only see live ones */
const expireStale = (q) => q.query(`UPDATE ums_password_resets SET status = 'expired', closed_at = now()
   WHERE (status = 'requested' AND requested_at < now() - make_interval(days => $1))
      OR (status = 'issued' AND code_expires_at < now())`, [REQUEST_DAYS]);

/* ------------------------------------------------------------------ public (mounted before login is required) */
const publicRouter = express.Router();

publicRouter.post('/public/password-reset', h(async (req, res) => {
  const v = validate(req.body, { username: { type: 'string', required: true, max: 100 } });
  const ip = String(req.ip || '').slice(0, 45);
  // every request counts (also unknown usernames, which create nothing), so the page cannot be used to flood
  const recent = await one(pool, `SELECT count(*)::int n FROM ums_audit_log WHERE action = 'password_reset.request' AND ip = $1
     AND at > now() - interval '1 hour'`, [ip]);
  if (recent.n >= MAX_REQUESTS_PER_IP_HOUR) throw new HttpError(429, 'too_many_requests', 'Too many requests; try again later');
  await expireStale(pool);
  const users = (await pool.query(`SELECT usr_id FROM ums_users WHERE usr_username = $1 AND usr_status = 'active'`, [v.username])).rows;
  let created = null;
  if (users.length === 1) {   // unknown, inactive or ambiguous usernames get the same answer and create nothing
    created = await one(pool, `INSERT INTO ums_password_resets (user_id, request_ip) VALUES ($1, $2)
      ON CONFLICT (user_id) WHERE status IN ('requested', 'issued') DO NOTHING RETURNING reset_id`, [users[0].usr_id, ip]);
  }
  await audit(req, 'password_reset.request', 'user', users.length === 1 ? users[0].usr_id : null,
    { username: v.username, created: Boolean(created), matched: users.length });
  res.status(202);
  return { message: GENERIC_REQUEST };
}));

publicRouter.post('/public/password-reset/complete', h(async (req) => {
  const v = validate(req.body, {
    username: { type: 'string', required: true, max: 100 }, code: { type: 'string', required: true, max: 20 },
    new_password: { type: 'string', required: true, max: 100, pattern: /^.{8,}$/, message: 'at least 8 characters' },
    confirm_password: { type: 'string', required: true, max: 100 } });
  if (v.new_password !== v.confirm_password) throw bad('The passwords do not match', { confirm_password: 'does not match' });
  const outcome = await tx(async (q) => {
    const r = await one(q, `SELECT pr.* FROM ums_password_resets pr JOIN ums_users u ON u.usr_id = pr.user_id
       WHERE u.usr_username = $1 AND u.usr_status = 'active' AND pr.status = 'issued' AND pr.code_expires_at > now()
       FOR UPDATE OF pr`, [v.username]);
    if (!r) return { ok: false };
    if (!(await bcrypt.compare(normalizeCode(v.code), r.code_hash))) {
      await q.query(`UPDATE ums_password_resets SET attempts = attempts + 1,
          status = CASE WHEN attempts + 1 >= $2 THEN 'expired' ELSE status END,
          closed_at = CASE WHEN attempts + 1 >= $2 THEN now() ELSE closed_at END WHERE reset_id = $1`, [r.reset_id, MAX_CODE_ATTEMPTS]);
      return { ok: false, resetId: r.reset_id, userId: r.user_id };
    }
    await q.query(`UPDATE ums_users SET usr_password = $2, usr_password_changed_at = now(), usr_failed_logins = 0, usr_locked_until = NULL
       WHERE usr_id = $1`, [r.user_id, hash(v.new_password)]);
    await q.query(`UPDATE ums_password_resets SET status = 'used', closed_at = now() WHERE reset_id = $1`, [r.reset_id]);
    return { ok: true, resetId: r.reset_id, userId: r.user_id };
  });
  await audit(req, outcome.ok ? 'password_reset.complete' : 'password_reset.wrong_code', 'user', outcome.userId || null,
    { reset_id: outcome.resetId || null, username: v.username });
  if (!outcome.ok) throw bad(GENERIC_CODE, { code: 'wrong or expired' });
  return { changed: true };
}));

/* ------------------------------------------------------------------ leaders */
const router = express.Router();

async function describe(r) {
  const p = await principalOf(r.user_id);
  const who = await one(pool, `SELECT COALESCE(a.adm_firstname, l.ldr_firstname) AS firstname, COALESCE(a.adm_lastname, l.ldr_lastname) AS lastname
     FROM ums_users u LEFT JOIN ums_admin a ON a.adm_user_id = u.usr_id LEFT JOIN ums_leaders l ON l.ldr_used_id = u.usr_id
    WHERE u.usr_id = $1 LIMIT 1`, [r.user_id]);
  const unit = p && p.unitId ? await one(pool, 'SELECT name, level FROM ums_admin_units WHERE unit_id = $1', [p.unitId]) : null;
  return { p, row: { reset_id: r.reset_id, status: r.status, requested_at: r.requested_at, issued_at: r.issued_at,
    code_expires_at: r.code_expires_at, username: r.username, role: p ? p.role : null, firstname: who && who.firstname,
    lastname: who && who.lastname, unit } };
}

router.get('/password-resets', h(async (req) => {
  if (!req.user.isStaff) throw forbidden();
  await expireStale(pool);
  const rows = (await pool.query(`SELECT pr.*, u.usr_username AS username FROM ums_password_resets pr JOIN ums_users u ON u.usr_id = pr.user_id
     WHERE pr.status IN ('requested', 'issued') ORDER BY pr.requested_at`)).rows;
  const out = [];
  for (const r of rows) { const d = await describe(r); if (await canIssue(req.user, d.p)) out.push(d.row); }
  return out;
}));

/** loads an open reset the caller may act on; others get 404 (no hint that it exists) */
async function actionable(req, q) {
  const r = await one(q, `SELECT pr.*, u.usr_username AS username FROM ums_password_resets pr JOIN ums_users u ON u.usr_id = pr.user_id
     WHERE pr.reset_id = $1 FOR UPDATE OF pr`, [toId(req.params.id)]);
  if (!r || !(await canIssue(req.user, await principalOf(r.user_id)))) throw notFound('Reset request');
  if (!['requested', 'issued'].includes(r.status)) throw conflict(`The request is ${r.status}`);
  if (r.status === 'requested' && new Date(r.requested_at) < new Date(Date.now() - REQUEST_DAYS * 864e5)) throw conflict('The request has expired');
  return r;
}

router.post('/password-resets/:id/issue', h(async (req) => {
  const v = validate(req.body, { note: { type: 'string', required: true, max: 1000 } });
  const code = newCode();
  const r = await tx(async (q) => {
    const row = await actionable(req, q);
    // issuing again (e.g. the person lost the code) replaces the previous code
    await q.query(`UPDATE ums_password_resets SET status = 'issued', issued_by = $2, issued_at = now(), identity_note = $3, code_hash = $4,
        code_expires_at = now() + make_interval(mins => $5), attempts = 0 WHERE reset_id = $1`,
    [row.reset_id, req.user.userId, v.note, bcrypt.hashSync(normalizeCode(code), 10), CODE_MINUTES]);
    return row;
  });
  await audit(req, 'password_reset.issue', 'user', r.user_id, { reset_id: r.reset_id, identity_note: v.note, reissued: r.status === 'issued' });
  // the code is returned once, to the leader who gives it to the person in person; it is never stored or logged in clear
  return { reset_id: r.reset_id, username: r.username, code, valid_minutes: CODE_MINUTES };
}));

router.post('/password-resets/:id/reject', h(async (req) => {
  const v = validate(req.body, { note: { type: 'string', required: true, max: 1000 } });
  const r = await tx(async (q) => {
    const row = await actionable(req, q);
    await q.query(`UPDATE ums_password_resets SET status = 'rejected', decided_note = $2, issued_by = $3, closed_at = now(), code_hash = NULL
       WHERE reset_id = $1`, [row.reset_id, v.note, req.user.userId]);
    return row;
  });
  await audit(req, 'password_reset.reject', 'user', r.user_id, { reset_id: r.reset_id, note: v.note });
  return { reset_id: r.reset_id, status: 'rejected' };
}));

module.exports = router;
module.exports.publicRouter = publicRouter;
module.exports.helpers = { canIssue, newCode, normalizeCode };
