'use strict';
/**
 * Komite Nyobozi: the leadership of the Umudugudu units of an Akagali, and "Ongeramo umuyobozi" (add an Umudugudu Leader).
 *
 * An Umudugudu Leader is what the existing /Umudugudu portal already uses: a user with the legacy role "Admin", a ums_admin row
 * (names, National ID, phone, village) and an active ums_leadership_assignments row for the village unit. This service creates exactly
 * those records, so the new leader signs in on the normal login page and lands in their own /Umudugudu portal.
 *
 * Passwords: the Akagali Leader never sees or sets one. The account is created with a random password nobody knows, plus a
 * ONE-TIME ACTIVATION CODE stored hashed in ums_password_resets (the same table, code format and public page /password-reset
 * that leader-assisted password resets already use). The code is shown once to the Akagali Leader, who hands it over in person;
 * the new leader then chooses their own password.
 *
 * Verification: the assignment starts active but UNVERIFIED (like migrated legacy leaders). The existing two-person rule applies
 * to verifying it: not the appointer, an official above the village (see api/leadership.js).
 */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { pool } = require('../../db');
const { P } = require('../../lib/authz/permissions');
const audit = require('../../lib/audit');
const { conflict, forbidden, invalid, notFound } = require('../../lib/http');
const { hash } = require('../../models/passwords');
const { newCode, normalizeCode } = require('../../api/passwordResets').helpers;
const notifications = require('../notificationService');
const portal = require('./portalService');

const ACTIVATION_DAYS = 7;
const POSITION = 'Admin';   // the legacy role / position name of an Umudugudu Leader

const person = (r) => `${r.adm_firstname || ''} ${r.adm_lastname || ''}`.trim();

/** Leaders and committee members of every Umudugudu in the cell(s), plus the Umudugudu that have no leader yet. */
async function komite(actor) {
  const cells = portal.cellsOf(actor);
  const [vs, rows] = await Promise.all([
    pool.query(`SELECT v.village_code, v.village_name, v.cell_code, c.c_cell_name FROM ums_village v JOIN ums_cell c ON c.c_cell_code = v.cell_code
        WHERE v.cell_code = ANY($1::int[]) ORDER BY c.c_cell_name, v.village_name`, [cells]),
    pool.query(`SELECT la.*, au.code AS village_code, a.adm_firstname, a.adm_lastname, a.adm_phone, u.usr_username, u.usr_status, u.usr_last_login,
          (SELECT pr.status FROM ums_password_resets pr WHERE pr.user_id = la.user_id AND pr.status = 'issued' AND pr.code_expires_at > now() LIMIT 1) AS activation
        FROM ums_leadership_assignments la JOIN ums_admin_units au ON au.unit_id = la.unit_id AND au.level = 'village'
        JOIN ums_village v ON v.village_code = au.code AND v.cell_code = ANY($1::int[])
        JOIN ums_users u ON u.usr_id = la.user_id LEFT JOIN ums_admin a ON a.adm_user_id = la.user_id
       WHERE la.status IN ('active', 'pending') ORDER BY v.village_name, (la.position = $2) DESC, la.position, la.assignment_id`, [cells, POSITION]),
  ]);
  const out = [];
  for (const v of vs.rows) {
    const mine = rows.rows.filter((r) => r.village_code === v.village_code);
    out.push({
      village_code: v.village_code, umudugudu: v.village_name, akagali: { code: v.cell_code, name: v.c_cell_name },
      has_leader: mine.some((r) => r.position === POSITION && r.status === 'active'),
      members: mine.map((r) => ({
        assignment_id: r.assignment_id, user_id: r.user_id, position: r.position, is_umudugudu_leader: r.position === POSITION, name: person(r), username: r.usr_username,
        phone: r.adm_phone, account_status: r.usr_status, assignment_status: r.status, verified: Boolean(r.verified_at), verified_at: r.verified_at,
        source: r.source, start_date: r.start_date, appointed_at: r.appointed_at, signed_in_before: Boolean(r.usr_last_login),
        awaiting_activation: Boolean(r.activation) && !r.usr_last_login })) });
  }
  return out;
}

function issueActivation(db, userId, issuerId, note) {
  const code = newCode();
  return db.query(
    `INSERT INTO ums_password_resets (user_id, status, issued_by, issued_at, identity_note, code_hash, code_expires_at, attempts)
     VALUES ($1, 'issued', $2, now(), $3, $4, now() + make_interval(days => $5), 0)`,
    [userId, issuerId, note, bcrypt.hashSync(normalizeCode(code), 10), ACTIVATION_DAYS]).then(() => code);
}

/** Ongeramo umuyobozi. input: { village_code, firstname, lastname, nid, phone, username } */
async function addLeader(tx, ctx, input) {
  const actor = ctx.actor;
  const cells = portal.cellsOf(actor);
  const village = (await tx.query(
    `SELECT v.village_code, v.village_name, v.cell_code FROM ums_village v WHERE v.village_code = $1`, [input.village_code])).rows[0];
  if (!village) throw notFound('Umudugudu not found');
  // jurisdiction: only villages of the actor's own Akagali, decided from the database row (never from the request)
  if (!actor.covers(P.UMUDUGUDU_LEADER_MANAGE, { scopeType: 'AKAGALI', scopeId: village.cell_code }) || !cells.includes(village.cell_code)) {
    throw forbidden('You can only add leaders to Umudugudu units of your own Akagali');
  }
  // serialise concurrent appointments for the same village
  const unit = (await tx.query(`SELECT unit_id FROM ums_admin_units WHERE level = 'village' AND code = $1 FOR UPDATE`, [village.village_code])).rows[0];
  if (!unit) throw conflict('This Umudugudu is not registered in the administrative structure yet');
  const held = (await tx.query(
    `SELECT la.status, a.adm_firstname, a.adm_lastname FROM ums_leadership_assignments la LEFT JOIN ums_admin a ON a.adm_user_id = la.user_id
      WHERE la.unit_id = $1 AND la.position = $2 AND la.status IN ('active', 'pending') ORDER BY la.assignment_id DESC LIMIT 1`, [unit.unit_id, POSITION])).rows[0];
  if (held) throw conflict(`${village.village_name} already has an Umudugudu Leader${person(held) ? ` (${person(held)})` : ''}. End their term first, or replace them through a handover.`);
  if ((await tx.query('SELECT 1 FROM ums_users WHERE usr_username = $1', [input.username])).rowCount) throw invalid({ username: 'is already taken' });
  if ((await tx.query(
    `SELECT 1 FROM ums_admin a JOIN ums_leadership_assignments la ON la.user_id = a.adm_user_id
      WHERE a.adm_nid COLLATE "C" = $1 AND la.status IN ('active', 'pending')`, [input.nid])).rowCount) {
    throw conflict('A leader with this National ID already holds, or awaits, a position');
  }
  const role = (await tx.query('SELECT roles_id FROM ums_roles WHERE roles_name = $1', [POSITION])).rows[0];
  if (!role) throw conflict('The Umudugudu Leader role is not set up in this database');
  const isibo = (await tx.query('SELECT isibo_code FROM ums_isibo WHERE isibo_village_code = $1 ORDER BY isibo_code LIMIT 1', [village.village_code])).rows[0];

  // nobody knows this password: it is replaced when the leader activates the account with the code
  const userId = (await tx.query(
    `INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo, usr_status, usr_password_changed_at)
     VALUES ($1, $2, $3, $4, 'active', now()) RETURNING usr_id`,
    [input.username, hash(crypto.randomBytes(32).toString('hex')), role.roles_id, isibo ? isibo.isibo_code : 0])).rows[0].usr_id;
  await tx.query(
    `INSERT INTO ums_admin (adm_firstname, adm_lastname, adm_nid, adm_phone, adm_village_code, adm_user_id) VALUES ($1, $2, $3, $4, $5, $6)`,
    [input.firstname, input.lastname, input.nid, input.phone, village.village_code, userId]);
  const assignment = (await tx.query(
    `INSERT INTO ums_leadership_assignments (user_id, unit_id, position, status, source, appointed_by, start_date)
     VALUES ($1, $2, $3, 'active', 'appointment', $4, CURRENT_DATE) RETURNING assignment_id`, [userId, unit.unit_id, POSITION, actor.userId])).rows[0].assignment_id;
  const code = await issueActivation(tx, userId, actor.userId, `Activation code for the new Umudugudu Leader of ${village.village_name}`);

  const name = `${input.firstname} ${input.lastname}`;
  await audit.record(tx, { actor, ip: ctx.ip, action: 'UMUDUGUDU_LEADER_ADDED', entityType: 'UMUDUGUDU_LEADER', entityId: userId,
    newValues: { village_code: village.village_code, village: village.village_name, username: input.username, assignment_id: assignment } });
  // everyone concerned hears about it: the Akagali Leader(s) and the new leader (visible after activation and sign-in)
  const akagali = await notifications.akagaliLeaderIds(tx, village.cell_code);
  await notifications.notify(tx, akagali, { type: 'leader_added', title: `New Umudugudu Leader: ${village.village_name}`,
    body: `${name} was added as Umudugudu Leader of ${village.village_name} by ${actor.username}. The account is active once ${name} uses the activation code.`,
    villageCode: village.village_code, cellCode: village.cell_code, data: { assignment_id: assignment, user_id: userId }, createdBy: actor.userId });
  await notifications.notify(tx, [userId], { type: 'welcome', title: `Murakaza neza / Welcome, ${input.firstname}`,
    body: `You are the Umudugudu Leader of ${village.village_name}. Appointed by ${actor.username}. Your records and activities are in the Umudugudu portal.`,
    villageCode: village.village_code, cellCode: village.cell_code, createdBy: actor.userId });
  return { user_id: userId, assignment_id: assignment, username: input.username, umudugudu: village.village_name,
    activation: { code, valid_days: ACTIVATION_DAYS, how: 'Give this code to the new leader in person. They open /password-reset, choose "Mfite kode", and enter the username, this code and their own password.' } };
}

/** loads an assignment inside the actor's Akagali (404 otherwise) and locks it */
async function loadAssignment(tx, actor, id) {
  const cells = portal.cellsOf(actor);
  const r = (await tx.query(
    `SELECT la.*, au.code AS village_code, v.village_name, v.cell_code FROM ums_leadership_assignments la
       JOIN ums_admin_units au ON au.unit_id = la.unit_id AND au.level = 'village'
       JOIN ums_village v ON v.village_code = au.code AND v.cell_code = ANY($2::int[]) WHERE la.assignment_id = $1 FOR UPDATE OF la`, [id, cells])).rows[0];
  if (!r) throw notFound('Leader not found');
  return r;
}

/** A new code for a leader who has never signed in (lost or expired code). The previous code stops working. */
async function reissueActivation(tx, ctx, assignmentId) {
  const a = await loadAssignment(tx, ctx.actor, assignmentId);
  if (a.position !== POSITION || a.status !== 'active') throw conflict('Only the active Umudugudu Leader of a village can receive an activation code');
  const u = (await tx.query('SELECT usr_last_login FROM ums_users WHERE usr_id = $1 FOR UPDATE', [a.user_id])).rows[0];
  if (u.usr_last_login) throw conflict('This leader has already signed in. If the password is forgotten, use the password reset on the login page.');
  await tx.query(`UPDATE ums_password_resets SET status = 'expired', closed_at = now() WHERE user_id = $1 AND status IN ('requested', 'issued')`, [a.user_id]);
  const code = await issueActivation(tx, a.user_id, ctx.actor.userId, `New activation code for the Umudugudu Leader of ${a.village_name}`);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'UMUDUGUDU_LEADER_ACTIVATION_REISSUED', entityType: 'UMUDUGUDU_LEADER', entityId: a.user_id });
  return { assignment_id: a.assignment_id, activation: { code, valid_days: ACTIVATION_DAYS } };
}

/** End a term (so that another leader can be added). The account is deactivated when it holds no other position. */
async function endTerm(tx, ctx, assignmentId, reason) {
  const a = await loadAssignment(tx, ctx.actor, assignmentId);
  if (a.position !== POSITION) throw conflict('Only the Umudugudu Leader position is managed here');
  if (a.status !== 'active') throw conflict(`This assignment is ${a.status}`);
  await tx.query(`UPDATE ums_leadership_assignments SET status = 'revoked', end_date = CURRENT_DATE, end_reason = $2 WHERE assignment_id = $1`, [a.assignment_id, reason]);
  const left = (await tx.query(`SELECT count(*)::int n FROM ums_leadership_assignments WHERE user_id = $1 AND status = 'active'`, [a.user_id])).rows[0].n;
  if (left === 0) {
    await tx.query(`UPDATE ums_users SET usr_status = 'deactivated' WHERE usr_id = $1`, [a.user_id]);
    await tx.query(`UPDATE ums_password_resets SET status = 'expired', closed_at = now() WHERE user_id = $1 AND status IN ('requested', 'issued')`, [a.user_id]);
  }
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'UMUDUGUDU_LEADER_TERM_ENDED', entityType: 'UMUDUGUDU_LEADER', entityId: a.user_id, reason,
    newValues: { assignment_id: a.assignment_id, village_code: a.village_code } });
  await notifications.notify(tx, await notifications.akagaliLeaderIds(tx, a.cell_code), { type: 'leader_ended', title: `Umudugudu Leader term ended: ${a.village_name}`,
    body: `The term of the Umudugudu Leader of ${a.village_name} was ended by ${ctx.actor.username}. Reason: ${reason}`, villageCode: a.village_code, cellCode: a.cell_code, createdBy: ctx.actor.userId });
  return { assignment_id: a.assignment_id, status: 'revoked' };
}

module.exports = { komite, addLeader, reissueActivation, endTerm, POSITION };
