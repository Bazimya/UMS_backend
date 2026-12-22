/**
 * Creates the first Senior Admin of a database (there is no other way in on a fresh system).
 *
 *   ADMIN_USERNAME=... ADMIN_PASSWORD=... ADMIN_FIRST_NAME=... ADMIN_LAST_NAME=... ADMIN_PHONE=... npm run admin:create
 *
 * The password is read from the environment (not from the command line, so it does not end up in the shell history
 * or process list) and is stored as a bcrypt hash. Refuses to run when an active Senior Admin already exists; further
 * Admins are created through the API by a Senior Admin.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
const { pool } = require('../src/db');
const { withTransaction } = require('../src/lib/tx');
const { validate } = require('../src/lib/http');
const accounts = require('../src/services/admin/accountService');
const adminAccounts = require('../src/services/admin/adminAccountService');

(async () => {
  const e = process.env;
  const input = validate({
    username: e.ADMIN_USERNAME, password: e.ADMIN_PASSWORD, first_name: e.ADMIN_FIRST_NAME, last_name: e.ADMIN_LAST_NAME, phone: e.ADMIN_PHONE, email: e.ADMIN_EMAIL }, {
    username: accounts.rules.username, password: accounts.rules.password, first_name: accounts.rules.firstName,
    last_name: accounts.rules.lastName, phone: accounts.rules.phone, email: { ...accounts.rules.email, optional: true } });
  const existing = (await pool.query(
    `SELECT count(*)::int AS n FROM ums_user_roles ur JOIN ums_account_profiles p ON p.ap_user_id = ur.ur_user_id
      WHERE ur.ur_role_code = 'SENIOR_ADMIN' AND ur.ur_ended_at IS NULL AND p.ap_status = 'ACTIVE'`)).rows[0].n;
  if (existing) throw new Error('An active Senior Admin already exists. Create further admins through the API.');
  const admin = await withTransaction((tx) => adminAccounts.bootstrap(tx, input));
  console.log(`Senior Admin "${admin.username}" created (user_id ${admin.user_id}). Change the password after the first login.`);
})().then(() => pool.end(), (err) => {
  console.error(err.details ? `Invalid settings: ${JSON.stringify(err.details)}` : (err.message || err));
  pool.end().finally(() => process.exit(1));
});
