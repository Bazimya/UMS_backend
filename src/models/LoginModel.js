'use strict';
// Port of application/models/LoginModel.php
const bcrypt = require('bcryptjs');
const { rows } = require('../db');

const BCRYPT_RE = /^\$2[aby]\$\d{2}\$.{53}$/;

/** Original: WHERE usr_username = ? AND usr_password = ? (plain text). Passwords are now bcrypt hashes. */
async function validateLogin(username, password) {
  const r = await rows(
    `SELECT ums_users.usr_id, ums_users.usr_isibo, ums_users.usr_username, ums_users.usr_password, ums_users.usr_roles_id,
            ums_roles.roles_id, ums_roles.roles_name
       FROM ums_users JOIN ums_roles ON ums_users.usr_roles_id = ums_roles.roles_id
      WHERE ums_users.usr_username = $1`, [username]);
  // several users could share a username; the original returned the first row matching username AND password
  for (const row of r) {
    const stored = String(row.usr_password);
    if (BCRYPT_RE.test(stored) && await bcrypt.compare(String(password), stored)) return row;
  }
  return null;
}

async function selectLeaderByUserId(userId) {
  const r = await rows('SELECT * FROM ums_leaders WHERE ldr_used_id = $1', [userId]);
  return r.length ? r[0] : null;
}

async function selectAdminByUserId(userId) {
  const r = await rows('SELECT * FROM ums_admin WHERE adm_user_id = $1', [userId]);
  return r.length ? r : null;
}

module.exports = { validateLogin, selectLeaderByUserId, selectAdminByUserId };
