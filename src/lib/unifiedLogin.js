'use strict';
/**
 * Bridge between the legacy `/Login` handler and the role/permission accounts.
 *
 * Legacy accounts (no ums_account_profiles row) are NOT touched: the legacy handler continues exactly as before.
 * New-style accounts (Admin, leaders, Checking Team, residents) have no ums_admin / ums_leaders row, which made the legacy handler
 * dereference null and answer 500. For them the credentials the legacy handler already verified are used to start the NEW session
 * (cookie key `auth_user`, the same one POST /api/auth/login sets), with the same status checks, and a normal redirect is returned.
 * The legacy session keys (userid, leader_id ...) are deliberately NOT set, so these accounts never gain access to the legacy pages.
 */
const { pool } = require('../db');
const audit = require('./audit');
const { loadActor, SESSION_KEY } = require('./authz');

const NOT_ACCEPTED = { alert: 'Invalid Username / Password, Try again', redirect: '/Login/' };
const RESIDENT_PORTAL = () => process.env.RESIDENT_PORTAL_PATH || '/resident';
const AKAGALI_PORTAL = '/akagali';

/** @returns null for legacy accounts, otherwise the legacy-handler result object. */
async function handleNewStyleLogin(userId, c) {
  const has = (await pool.query('SELECT 1 FROM ums_account_profiles WHERE ap_user_id = $1', [userId])).rowCount;
  if (!has) return null;
  const actor = await loadActor(userId);                  // null when the account is inactive or suspended
  if (!actor) return NOT_ACCEPTED;                        // same answer as a wrong password
  c.setUserdata({ [SESSION_KEY]: actor.userId });
  await audit.record(pool, { actor, ip: c.req && c.req.ip, action: 'LOGIN_SUCCEEDED', entityType: 'ACCOUNT', entityId: actor.userId });
  // an account that is only an Akagali Leader works in the Akagali portal; every other administration account in /admin
  const akagaliOnly = actor.roles.length > 0 && actor.roles.every((r) => r.roleCode === 'AKAGALI_LEADER');
  return { redirect: actor.householdId !== null ? RESIDENT_PORTAL() : akagaliOnly ? AKAGALI_PORTAL : '/admin' };
}

module.exports = { handleNewStyleLogin, SESSION_KEY };
