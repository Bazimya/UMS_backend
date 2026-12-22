'use strict';
/**
 * Households and residents (specification sections 4-6).
 *
 *  - The Isibo Leader registers a Household Head (who then adds members) or individual residents. Leaders can READ
 *    records in their jurisdiction but never edit personal data; they ask the Household Head for corrections.
 *  - Adults need a National ID to receive an account; adults without one and children are recorded for statistics.
 *  - Accounts are created by the resident through a one-time activation code. Nobody else ever sees or sets a password.
 *  - Nothing is deleted: removal is a status with a recorded reason; registrations are kept as history.
 */
const crypto = require('crypto');
const { pool } = require('../../db');
const audit = require('../../lib/audit');
const { P, ROLES, SCOPE } = require('../../lib/authz/permissions');
const { rowScopeSql, isiboJurisdiction, householdJurisdiction } = require('../../lib/authz');
const { AppError, conflict, forbidden, invalid, notFound, pageResult } = require('../../lib/http');
const { maskNid, ageYears, categoryOf } = require('../../lib/pii');
const settings = require('./settingsService');
const accounts = require('../admin/accountService');

const FROM = `
  FROM ums_residents r
  JOIN ums_households h ON h.hh_id = r.res_household_id
  JOIN ums_isibo i ON i.isibo_code = h.hh_isibo_code
  JOIN ums_village v ON v.village_code = i.isibo_village_code
  JOIN ums_cell c ON c.c_cell_code = v.cell_code`;
const COLS = 'r.*, h.hh_isibo_code, h.hh_status, h.hh_house_number, i.isibo_name, v.cell_code, c.c_cell_name';

const jurOf = (r) => ({ scopeType: SCOPE.ISIBO, scopeId: r.hh_isibo_code, akagaliId: r.cell_code, householdId: r.res_household_id });

/** self = the person's own household (full details); leader = jurisdiction read (ID masked); minimal = name and unit only. */
function shape(r, mode, adultAge) {
  const base = {
    id: r.res_id, household_id: r.res_household_id, first_name: r.res_first_name, last_name: r.res_last_name,
    age_category: categoryOf(r.res_dob, r.res_national_id, adultAge), verification: r.res_verification, status: r.res_status,
    isibo: { code: r.hh_isibo_code, name: r.isibo_name }, akagali: { code: r.cell_code, name: r.c_cell_name } };
  if (mode === 'minimal') return base;
  return {
    ...base, gender: r.res_gender, date_of_birth: r.res_dob, relationship: r.res_relationship, is_head: r.res_is_head,
    national_id: mode === 'self' ? r.res_national_id : maskNid(r.res_national_id), has_national_id: Boolean(r.res_national_id),
    phone: r.res_phone, email: r.res_email, has_account: Boolean(r.res_user_id),
    verification_detail: { status: r.res_verification, verified_at: r.res_verified_at, note: r.res_verification_note },
    removal: r.res_status === 'REMOVED' ? { reason: r.res_removed_reason, note: r.res_removed_note, at: r.res_removed_at } : null,
    household: { id: r.res_household_id, house_number: r.hh_house_number, status: r.hh_status }, created_at: r.res_created_at };
}
const auditView = (r, adultAge) => ({
  household_id: r.res_household_id, first_name: r.res_first_name, last_name: r.res_last_name, gender: r.res_gender, date_of_birth: r.res_dob,
  national_id: maskNid(r.res_national_id), phone: r.res_phone ? '***' + r.res_phone.slice(-3) : null, relationship: r.res_relationship, age_category: categoryOf(r.res_dob, r.res_national_id, adultAge) });

async function loadResident(db, id, { lock = false } = {}) {
  return (await db.query(`SELECT ${COLS} ${FROM} WHERE r.res_id = $1 ${lock ? 'FOR UPDATE OF r' : ''}`, [id])).rows[0] || null;
}
async function requireResident(db, actor, id, perms, opts) {
  const r = await loadResident(db, id, opts);
  if (!r) throw notFound('Resident not found');
  const selfOk = actor.householdId === r.res_household_id;
  const covered = perms.some((p) => actor.covers(p, jurOf(r)));
  if (!selfOk && !covered) throw notFound('Resident not found');          // outside the jurisdiction: same answer as "missing"
  return r;
}
function modeFor(actor, r) {
  if (actor.householdId === r.res_household_id) return 'self';
  if (actor.covers(P.RESIDENT_READ, jurOf(r))) return 'leader';
  if (actor.covers(P.RESIDENT_SEARCH, jurOf(r))) return 'minimal';
  return null;
}

/* ------------------------------------------------------------------ input checks */
function checkPerson(input, adultAge) {
  const dob = new Date(`${input.date_of_birth}T00:00:00Z`);
  if (Number.isNaN(dob.getTime()) || dob.toISOString().slice(0, 10) !== input.date_of_birth) throw invalid({ date_of_birth: 'is not a valid date' });
  if (dob > new Date() || dob.getUTCFullYear() < 1900) throw invalid({ date_of_birth: 'is out of range' });
  const category = categoryOf(input.date_of_birth, input.national_id, adultAge);
  if (category === 'ADULT_WITH_ID' && !input.phone) throw invalid({ phone: 'is required for an adult who will receive an account (the activation code is sent to it)' });
  return category;
}

async function duplicateChecks(tx, input, isiboJur) {
  if (input.national_id && (await tx.query('SELECT 1 FROM ums_residents WHERE res_national_id = $1', [input.national_id])).rowCount) {
    throw conflict('This National ID is already registered. If the person moved from another Isibo, use the relocation process.');
  }
  if (!input.confirm_not_duplicate) {
    const dup = await tx.query(
      `SELECT 1 FROM ums_residents r JOIN ums_households h ON h.hh_id = r.res_household_id JOIN ums_isibo i ON i.isibo_code = h.hh_isibo_code
         JOIN ums_village v ON v.village_code = i.isibo_village_code
        WHERE v.cell_code = $1 AND lower(r.res_first_name) = lower($2) AND lower(r.res_last_name) = lower($3) AND r.res_dob = $4 AND r.res_gender = $5 LIMIT 1`,
      [isiboJur.akagaliId, input.first_name, input.last_name, input.date_of_birth, input.gender]);
    if (dup.rowCount) throw new AppError(409, 'DUPLICATE_SUSPECTED', 'A resident with the same name, date of birth and gender is already registered in this Akagali. If this is a different person, repeat the request with confirm_not_duplicate set to true.');
  }
}

async function insertResident(tx, ctx, { householdId, jur, input, relationship, adultAge }) {
  const category = checkPerson(input, adultAge);
  await duplicateChecks(tx, input, jur);
  const isHead = relationship === 'HEAD';
  if (isHead && category !== 'ADULT_WITH_ID') throw invalid({ national_id: 'A Household Head must be an adult with a National ID (the head manages the account)' });
  const id = (await tx.query(
    `INSERT INTO ums_residents (res_household_id, res_first_name, res_last_name, res_gender, res_dob, res_national_id, res_phone, res_email, res_relationship, res_is_head, res_registered_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING res_id`,
    [householdId, input.first_name, input.last_name, input.gender, input.date_of_birth, input.national_id ?? null, input.phone ?? null, input.email ?? null,
      relationship, isHead, ctx.actor.userId])).rows[0].res_id;
  const r = await loadResident(tx, id);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'RESIDENT_REGISTERED', entityType: 'RESIDENT', entityId: id, newValues: auditView(r, adultAge) });
  let activation = null;
  if (category === 'ADULT_WITH_ID') activation = await issueInvitation(tx, ctx, id);
  return { id, category, activation };
}

/* ------------------------------------------------------------------ registration */
const { resolveIsibo } = require('./access');

/** Option 1: register a Household Head (creates the household). */
async function registerHousehold(tx, ctx, input) {
  const adultAge = await settings.get(tx, 'adult_age_years');
  const j = await resolveIsibo(tx, ctx.actor, P.RESIDENT_REGISTER, input.isibo_code);
  const hh = (await tx.query('INSERT INTO ums_households (hh_isibo_code, hh_house_number, hh_registered_by) VALUES ($1,$2,$3) RETURNING hh_id', [j.scopeId, input.house_number ?? null, ctx.actor.userId])).rows[0].hh_id;
  await tx.query('INSERT INTO ums_household_registrations (hr_household_id, hr_isibo_code, hr_registered_by) VALUES ($1,$2,$3)', [hh, j.scopeId, ctx.actor.userId]);
  const res = await insertResident(tx, ctx, { householdId: hh, jur: j, input, relationship: 'HEAD', adultAge });
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'HOUSEHOLD_REGISTERED', entityType: 'HOUSEHOLD', entityId: hh, newValues: { isibo_code: j.scopeId, house_number: input.house_number ?? null } });
  return { household_id: hh, resident_id: res.id, activation: res.activation };
}

/** Option 2 (leader) and "head adds a member": adds a resident to an existing household. */
async function addResident(tx, ctx, householdId, input) {
  const adultAge = await settings.get(tx, 'adult_age_years');
  const jur = await householdJurisdiction(householdId, tx);
  if (!jur) throw notFound('Household not found');
  const byLeader = ctx.actor.covers(P.RESIDENT_REGISTER, jur);
  const byHead = ctx.actor.householdId === householdId && ctx.actor.covers(P.HOUSEHOLD_MANAGE, jur);
  if (!byLeader && !byHead) throw notFound('Household not found');
  const hh = (await tx.query('SELECT hh_status FROM ums_households WHERE hh_id = $1 FOR UPDATE', [householdId])).rows[0];
  if (hh.hh_status !== 'ACTIVE') throw conflict('Residents can only be added to an active household (this one is in transfer or closed)');
  if (input.relationship === 'HEAD') throw invalid({ relationship: 'A household has one Household Head, registered together with the household' });
  const isiboJ = await isiboJurisdiction(jur.scopeId, tx);
  const res = await insertResident(tx, ctx, { householdId, jur: isiboJ, input, relationship: input.relationship || 'OTHER', adultAge });
  return { resident_id: res.id, activation: res.activation };
}

/** Individual registration: an existing household, or (adults with a National ID only) a new one-person household. */
async function registerIndividual(tx, ctx, input) {
  if (input.household_id !== undefined) return addResident(tx, ctx, input.household_id, input);
  const adultAge = await settings.get(tx, 'adult_age_years');
  if (categoryOf(input.date_of_birth, input.national_id, adultAge) !== 'ADULT_WITH_ID') {
    throw invalid({ household_id: 'is required: children and adults without a National ID must be attached to an existing household' });
  }
  return registerHousehold(tx, ctx, input);
}

/* ------------------------------------------------------------------ invitations / activation */
const hashCode = (code) => crypto.createHash('sha256').update(code).digest('hex');
function newCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(12);
  let out = '';
  for (let i = 0; i < 12; i += 1) out += alphabet[bytes[i] % alphabet.length];
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8)}`;
}

/**
 * Creates a one-time activation code for an adult with a National ID. Only its hash is stored. The code is returned ONCE
 * to the registrar (hand-over, no SMS provider is selected yet) and also queued in the outbox for a future sender.
 * The resident chooses the password at activation; the registrar never sees or sets it.
 */
async function issueInvitation(tx, ctx, residentId) {
  const r = await loadResident(tx, residentId, { lock: true });
  const adultAge = await settings.get(tx, 'adult_age_years');
  if (!r || r.res_status !== 'ACTIVE') throw notFound('Resident not found');
  if (r.res_user_id) throw conflict('This resident already has an active account');
  if (categoryOf(r.res_dob, r.res_national_id, adultAge) !== 'ADULT_WITH_ID' || !r.res_phone) throw conflict('Only adults with a National ID and a telephone number can receive an account');
  await tx.query('UPDATE ums_account_invitations SET inv_revoked_at = now() WHERE inv_resident_id = $1 AND inv_used_at IS NULL AND inv_revoked_at IS NULL', [residentId]);
  const code = newCode();
  const hours = await settings.get(tx, 'invitation_valid_hours');
  const exp = (await tx.query(
    `INSERT INTO ums_account_invitations (inv_resident_id, inv_code_hash, inv_created_by, inv_expires_at) VALUES ($1,$2,$3, now() + ($4 || ' hours')::interval) RETURNING inv_expires_at`,
    [residentId, hashCode(code), ctx.actor.userId, String(hours)])).rows[0].inv_expires_at;
  // the plaintext code is written to the outbox ONLY when a sender must deliver it (outbox mode); in hand-over mode the database never holds it
  const handover = (process.env.INVITATION_DELIVERY || 'handover') !== 'outbox';
  await tx.query(`INSERT INTO ums_notification_outbox (nt_kind, nt_recipient_phone, nt_recipient_email, nt_payload) VALUES ('ACCOUNT_ACTIVATION', $1, $2, $3)`,
    [r.res_phone, r.res_email, JSON.stringify(handover ? { delivery: 'HANDOVER', expires_at: exp } : { delivery: 'OUTBOX', code, expires_at: exp })]);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'INVITATION_ISSUED', entityType: 'RESIDENT', entityId: residentId, newValues: { expires_at: exp, delivery: handover ? 'HANDOVER' : 'OUTBOX' } });
  // INVITATION_DELIVERY=outbox (for when an SMS/e-mail provider exists): the registrar never sees the code, only the outbox sender does
  return handover ? { code, expires_at: exp } : { code: undefined, expires_at: exp, delivery: 'OUTBOX' };
}

async function invite(tx, ctx, residentId) {
  const r = await requireResident(tx, ctx.actor, residentId, [P.RESIDENT_INVITE]);
  if (ctx.actor.householdId !== r.res_household_id && !ctx.actor.covers(P.RESIDENT_INVITE, jurOf(r))) throw notFound('Resident not found');
  return issueInvitation(tx, ctx, residentId);
}

const BAD_ACTIVATION = () => new AppError(400, 'INVALID_ACTIVATION', 'The activation details are not valid or have expired');

/**
 * Public: the resident turns an invitation into an account and chooses their own password.
 * Returns { ok: false } (instead of throwing) for a valid code with wrong identity details, so the failed-attempt counter is COMMITTED;
 * the caller then answers with the same generic error as for any other failure.
 */
async function activate(tx, ctx, { code, national_id: nid, date_of_birth: dob, username, password }) {
  const inv = (await tx.query(
    `SELECT inv.*, r.res_id, r.res_household_id, r.res_national_id, r.res_dob, r.res_first_name, r.res_last_name, r.res_phone, r.res_email, r.res_is_head, r.res_user_id, r.res_status,
            h.hh_isibo_code
       FROM ums_account_invitations inv JOIN ums_residents r ON r.res_id = inv.inv_resident_id JOIN ums_households h ON h.hh_id = r.res_household_id
      WHERE inv.inv_code_hash = $1 FOR UPDATE OF inv, r`, [hashCode(String(code).toUpperCase().trim())])).rows[0];
  if (!inv || inv.inv_used_at || inv.inv_revoked_at || new Date(inv.inv_expires_at) < new Date() || inv.res_user_id || inv.res_status !== 'ACTIVE') throw BAD_ACTIVATION();
  if (inv.res_national_id !== nid || String(inv.res_dob) !== dob) {
    // someone holds a real code but does not know the resident's identity details: count it, and lock the code after too many tries
    const max = await settings.get(tx, 'invitation_max_failed_attempts');
    const n = inv.inv_failed_attempts + 1;
    await tx.query('UPDATE ums_account_invitations SET inv_failed_attempts = $2::int, inv_revoked_at = CASE WHEN $2::int >= $3::int THEN now() ELSE inv_revoked_at END WHERE inv_id = $1', [inv.inv_id, n, max]);
    await audit.record(tx, { actor: null, ip: ctx.ip, action: n >= max ? 'ACTIVATION_CODE_LOCKED' : 'ACTIVATION_FAILED', entityType: 'RESIDENT', entityId: inv.res_id,
      reason: n >= max ? 'Too many wrong identity details; the code was revoked and must be re-issued' : 'Valid code, wrong identity details', newValues: { attempts: n } });
    return { ok: false };
  }
  const roleCode = inv.res_is_head ? ROLES.HOUSEHOLD_HEAD : ROLES.RESIDENT;
  const userId = await accounts.createAccount(tx, { actor: { userId: null, username }, ip: ctx.ip }, {
    username, password, firstName: inv.res_first_name, lastName: inv.res_last_name, phone: inv.res_phone, email: inv.res_email, nationalId: inv.res_national_id,
    roleCode, scopeType: SCOPE.HOUSEHOLD, scopeId: inv.res_household_id, legacyIsibo: inv.hh_isibo_code, reason: 'Account activated by the resident', auditAction: 'RESIDENT_ACCOUNT_ACTIVATED' });
  await tx.query('UPDATE ums_account_profiles SET ap_must_change_password = false WHERE ap_user_id = $1', [userId]);
  await tx.query('UPDATE ums_residents SET res_user_id = $2, res_updated_at = now() WHERE res_id = $1', [inv.res_id, userId]);
  await tx.query('UPDATE ums_account_invitations SET inv_used_at = now() WHERE inv_id = $1', [inv.inv_id]);
  // impersonation signal: the activation came from an address the registrar used recently (they know the code, the ID and the birth date)
  if (ctx.ip && (await tx.query(`SELECT 1 FROM ums_audit_logs WHERE audit_actor_id = $1 AND audit_ip = $2 AND audit_at > now() - interval '72 hours' LIMIT 1`, [inv.inv_created_by, ctx.ip])).rowCount) {
    await audit.record(tx, { actor: { userId, username }, ip: ctx.ip, action: 'ACTIVATION_SUSPICIOUS', entityType: 'RESIDENT', entityId: inv.res_id,
      reason: 'Activated from an address used by the registering leader in the last 72 hours', newValues: { registrar_user_id: inv.inv_created_by } });
  }
  // tell the resident (delivered once a provider exists): "your account was activated - if this was not you, report it"
  if (inv.res_phone) await tx.query(`INSERT INTO ums_notification_outbox (nt_kind, nt_recipient_phone, nt_recipient_email, nt_payload) VALUES ('ACCOUNT_ACTIVATED_NOTICE', $1, $2, $3)`, [inv.res_phone, inv.res_email, JSON.stringify({ at: new Date().toISOString() })]);
  return { ok: true, user_id: userId, username };
}

/* ------------------------------------------------------------------ reading */
function searchScope(actor, params) {
  const read = rowScopeSql(actor, P.RESIDENT_READ, { cell: 'v.cell_code', isibo: 'h.hh_isibo_code' }, params);
  const search = rowScopeSql(actor, P.RESIDENT_SEARCH, { cell: 'v.cell_code', isibo: 'h.hh_isibo_code' }, params);
  return { read, search };
}

async function list(actor, f, page) {
  const adultAge = await settings.get(pool, 'adult_age_years');
  const params = [];
  const { read, search } = searchScope(actor, params);
  const own = actor.householdId;
  let ownSql = 'FALSE';
  if (own !== null) { params.push(own); ownSql = `r.res_household_id = $${params.length}`; }
  // rows the actor may see at all: leader read, minimal search, or own household
  const where = [`(${read} OR ${search} OR (${ownSql}))`];
  const add = (sql, val) => { params.push(val); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.status) add('r.res_status = ?', f.status); else where.push(`r.res_status = 'ACTIVE'`);
  if (f.q) {
    const like = `%${f.q.replace(/[\\%_]/g, '\\$&')}%`;
    params.push(like);
    where.push(`(r.res_first_name ILIKE $${params.length} OR r.res_last_name ILIKE $${params.length} OR (r.res_first_name || ' ' || r.res_last_name) ILIKE $${params.length})`);
  }
  if (f.national_id) add('r.res_national_id = ?', f.national_id);
  if (f.isibo_code !== undefined) add('h.hh_isibo_code = ?', f.isibo_code);
  if (f.akagali_code !== undefined) add('v.cell_code = ?', f.akagali_code);
  if (f.household_id !== undefined) add('r.res_household_id = ?', f.household_id);
  if (f.verification) add('r.res_verification = ?', f.verification);
  if (f.category) {
    params.push(adultAge);
    const a = params.length;
    where.push(`(CASE WHEN date_part('year', age(current_date, r.res_dob)) < $${a} THEN 'CHILD' WHEN r.res_national_id IS NULL THEN 'ADULT_NO_ID' ELSE 'ADULT_WITH_ID' END) = '${f.category}'`);
  }
  const w = where.join(' AND ');
  const total = (await pool.query(`SELECT count(*)::int n ${FROM} WHERE ${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(`SELECT ${COLS} ${FROM} WHERE ${w} ORDER BY r.res_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  const out = [];
  for (const r of rows) {
    const mode = modeFor(actor, r);
    if (mode) out.push(shape(r, mode, adultAge));
  }
  return pageResult(out, total, page);
}

/** Minimal-only actors (Admin) must give a search term; they cannot page through the whole population. */
const requiresTerm = (actor) => !actor.has(P.RESIDENT_READ) && actor.has(P.RESIDENT_SEARCH);

async function get(actor, id) {
  const adultAge = await settings.get(pool, 'adult_age_years');
  const r = await loadResident(pool, id);
  const mode = r && modeFor(actor, r);
  if (!mode) throw notFound('Resident not found');
  return shape(r, mode, adultAge);
}

async function listHouseholds(actor, f, page) {
  const params = [];
  const where = [rowScopeSql(actor, P.RESIDENT_READ, { cell: 'v.cell_code', isibo: 'h.hh_isibo_code' }, params)];
  const add = (sql, val) => { params.push(val); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.isibo_code !== undefined) add('h.hh_isibo_code = ?', f.isibo_code);
  if (f.akagali_code !== undefined) add('v.cell_code = ?', f.akagali_code);
  if (f.status) add('h.hh_status = ?', f.status);
  const w = where.join(' AND ');
  const base = `FROM ums_households h JOIN ums_isibo i ON i.isibo_code = h.hh_isibo_code JOIN ums_village v ON v.village_code = i.isibo_village_code JOIN ums_cell c ON c.c_cell_code = v.cell_code WHERE ${w}`;
  const total = (await pool.query(`SELECT count(*)::int n ${base}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(
    `SELECT h.hh_id, h.hh_house_number, h.hh_status, h.hh_created_at, i.isibo_code, i.isibo_name, c.c_cell_code, c.c_cell_name,
        (SELECT trim(r.res_first_name || ' ' || r.res_last_name) FROM ums_residents r WHERE r.res_household_id = h.hh_id AND r.res_is_head AND r.res_status = 'ACTIVE') AS head_name,
        (SELECT count(*)::int FROM ums_residents r WHERE r.res_household_id = h.hh_id AND r.res_status = 'ACTIVE') AS members,
        (SELECT count(*)::int FROM ums_residents r WHERE r.res_household_id = h.hh_id AND r.res_status = 'ACTIVE' AND r.res_verification = 'VERIFIED') AS verified
       ${base} ORDER BY h.hh_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows.map((r) => ({ id: r.hh_id, house_number: r.hh_house_number, status: r.hh_status, head_name: r.head_name, members: r.members, verified_members: r.verified,
    isibo: { code: r.isibo_code, name: r.isibo_name }, akagali: { code: r.c_cell_code, name: r.c_cell_name }, created_at: r.hh_created_at })), total, page);
}

async function getHousehold(actor, id) {
  const adultAge = await settings.get(pool, 'adult_age_years');
  const jur = await householdJurisdiction(id, pool);
  const own = actor.householdId === id;
  if (!jur || (!own && !actor.covers(P.RESIDENT_READ, jur))) throw notFound('Household not found');
  const mode = own ? 'self' : 'leader';
  const members = (await pool.query(`SELECT ${COLS} ${FROM} WHERE r.res_household_id = $1 ORDER BY r.res_is_head DESC, r.res_id`, [id])).rows;
  const regs = (await pool.query(
    `SELECT hr.*, i.isibo_name FROM ums_household_registrations hr JOIN ums_isibo i ON i.isibo_code = hr.hr_isibo_code WHERE hr.hr_household_id = $1 ORDER BY hr.hr_id`, [id])).rows;
  const open = (await pool.query(`SELECT count(*)::int n FROM ums_correction_requests WHERE cr_household_id = $1 AND cr_status = 'OPEN'`, [id])).rows[0].n;
  const first = members[0];
  return {
    id, house_number: first.hh_house_number, status: first.hh_status, isibo: { code: first.hh_isibo_code, name: first.isibo_name }, akagali: { code: first.cell_code, name: first.c_cell_name },
    members: members.map((m) => shape(m, mode, adultAge)), open_correction_requests: open,
    registrations: regs.map((x) => ({ isibo: { code: x.hr_isibo_code, name: x.isibo_name }, started_at: x.hr_started_at, ended_at: x.hr_ended_at, end_reason: x.hr_end_reason })) };
}

/* ------------------------------------------------------------------ changes */
const FIELD_MAP = { first_name: 'res_first_name', last_name: 'res_last_name', gender: 'res_gender', date_of_birth: 'res_dob', national_id: 'res_national_id', phone: 'res_phone', email: 'res_email', relationship: 'res_relationship' };

/** The Household Head corrects the household's own data. Leaders cannot call this (they use correction requests). */
async function updateMember(tx, ctx, id, changes) {
  const adultAge = await settings.get(tx, 'adult_age_years');
  const r = await loadResident(tx, id, { lock: true });
  if (!r || ctx.actor.householdId !== r.res_household_id || !ctx.actor.covers(P.HOUSEHOLD_MANAGE, jurOf(r))) throw notFound('Resident not found');
  if (r.res_status !== 'ACTIVE') throw conflict('A removed resident cannot be edited');
  if (changes.relationship !== undefined && (r.res_is_head || changes.relationship === 'HEAD')) throw invalid({ relationship: 'The Household Head role cannot be changed here' });
  if (changes.national_id !== undefined && r.res_user_id) throw conflict('The National ID of a resident with an account cannot be changed');
  const next = { ...r };
  const sets = []; const vals = [id]; const oldV = {}; const newV = {};
  for (const [k, col] of Object.entries(FIELD_MAP)) {
    if (changes[k] === undefined || changes[k] === r[col]) continue;
    vals.push(changes[k]); sets.push(`${col} = $${vals.length}`); next[col] = changes[k];
    oldV[k] = k === 'national_id' ? maskNid(r[col]) : r[col]; newV[k] = k === 'national_id' ? maskNid(changes[k]) : changes[k];
  }
  if (!sets.length) return shape(r, 'self', adultAge);
  checkPerson({ date_of_birth: next.res_dob, national_id: next.res_national_id, phone: next.res_phone }, adultAge);
  if (changes.national_id && (await tx.query('SELECT 1 FROM ums_residents WHERE res_national_id = $1 AND res_id <> $2', [changes.national_id, id])).rowCount) throw conflict('This National ID is already registered');
  await tx.query(`UPDATE ums_residents SET ${sets.join(', ')}, res_updated_at = now() WHERE res_id = $1`, vals);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'RESIDENT_UPDATED', entityType: 'RESIDENT', entityId: id, oldValues: oldV, newValues: newV });
  return shape(await loadResident(tx, id), 'self', adultAge);
}

async function verify(tx, ctx, id, { status, note }) {
  const adultAge = await settings.get(tx, 'adult_age_years');
  const r = await requireResident(tx, ctx.actor, id, [P.RESIDENT_VERIFY], { lock: true });
  if (!ctx.actor.covers(P.RESIDENT_VERIFY, jurOf(r))) throw forbidden();
  if (r.res_status !== 'ACTIVE') throw conflict('Only active residents can be verified');
  if (status === 'REJECTED' && !note) throw invalid({ note: 'is required when verification is rejected' });
  await tx.query('UPDATE ums_residents SET res_verification = $2, res_verified_by = $3, res_verified_at = now(), res_verification_note = $4, res_updated_at = now() WHERE res_id = $1', [id, status, ctx.actor.userId, note ?? null]);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: status === 'VERIFIED' ? 'RESIDENT_VERIFIED' : 'RESIDENT_VERIFICATION_REJECTED', entityType: 'RESIDENT', entityId: id, reason: note, oldValues: { verification: r.res_verification }, newValues: { verification: status } });
  return shape(await loadResident(tx, id), 'leader', adultAge);
}

/** Ends the association with the Isibo (status REMOVED + reason). The resident row and the account are kept. */
async function remove(tx, ctx, id, { reason_code: code, note }) {
  const adultAge = await settings.get(tx, 'adult_age_years');
  const r = await requireResident(tx, ctx.actor, id, [P.RESIDENT_REMOVE], { lock: true });
  if (!ctx.actor.covers(P.RESIDENT_REMOVE, jurOf(r))) throw forbidden();
  if (r.res_status === 'REMOVED') throw conflict('This resident is already removed');
  if (r.hh_status !== 'ACTIVE') throw conflict('Residents of a household in transfer cannot be removed');
  if (r.res_is_head) {
    const others = (await tx.query(`SELECT count(*)::int n FROM ums_residents WHERE res_household_id = $1 AND res_status = 'ACTIVE' AND res_id <> $2`, [r.res_household_id, id])).rows[0].n;
    if (others) throw conflict('The Household Head cannot be removed while other members remain in the household');
  }
  await tx.query(`UPDATE ums_residents SET res_status = 'REMOVED', res_removed_reason = $2, res_removed_note = $3, res_removed_by = $4, res_removed_at = now(), res_updated_at = now() WHERE res_id = $1`, [id, code, note, ctx.actor.userId]);
  await tx.query('UPDATE ums_account_invitations SET inv_revoked_at = now() WHERE inv_resident_id = $1 AND inv_used_at IS NULL AND inv_revoked_at IS NULL', [id]);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'RESIDENT_REMOVED_FROM_ISIBO', entityType: 'RESIDENT', entityId: id, reason: `${code}: ${note}`, oldValues: { status: 'ACTIVE' }, newValues: { status: 'REMOVED' } });
  return shape(await loadResident(tx, id), 'leader', adultAge);
}

/** Account deactivation / reactivation stays an Admin-controlled process. */
async function setAccountStatus(tx, ctx, id, active, reason) {
  const r = await loadResident(tx, id, { lock: true });
  if (!r || !ctx.actor.covers(P.RESIDENT_ACCOUNT_MANAGE, jurOf(r))) throw notFound('Resident not found');
  if (!r.res_user_id) throw conflict('This resident has no account');
  const prof = (await tx.query('SELECT ap_status FROM ums_account_profiles WHERE ap_user_id = $1', [r.res_user_id])).rows[0];
  const to = active ? 'ACTIVE' : 'INACTIVE';
  if (prof.ap_status === to) throw conflict(`The account is already ${to.toLowerCase()}`);
  await accounts.setStatus(tx, ctx, { userId: r.res_user_id, to, reason, action: active ? 'RESIDENT_ACCOUNT_REACTIVATED' : 'RESIDENT_ACCOUNT_DEACTIVATED' });
  return { resident_id: id, account_status: to };
}

/* ------------------------------------------------------------------ corrections (leader -> Household Head) */
async function requestCorrection(tx, ctx, householdId, { resident_id: residentId, field, note }) {
  const jur = await householdJurisdiction(householdId, tx);
  if (!jur || !ctx.actor.covers(P.CORRECTION_REQUEST, jur)) throw notFound('Household not found');
  if (residentId !== undefined && !(await tx.query('SELECT 1 FROM ums_residents WHERE res_id = $1 AND res_household_id = $2', [residentId, householdId])).rowCount) throw notFound('Resident not found in this household');
  const id = (await tx.query('INSERT INTO ums_correction_requests (cr_household_id, cr_resident_id, cr_field, cr_note, cr_requested_by) VALUES ($1,$2,$3,$4,$5) RETURNING cr_id', [householdId, residentId ?? null, field, note, ctx.actor.userId])).rows[0].cr_id;
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'CORRECTION_REQUESTED', entityType: 'HOUSEHOLD', entityId: householdId, reason: note, newValues: { correction_id: id, field, resident_id: residentId ?? null } });
  return { id };
}

const crShape = (r) => ({ id: r.cr_id, household_id: r.cr_household_id, resident_id: r.cr_resident_id, field: r.cr_field, note: r.cr_note, status: r.cr_status, created_at: r.cr_created_at, resolved_at: r.cr_resolved_at, resolution_note: r.cr_resolution_note });

async function listCorrections(actor, f, page) {
  const params = [];
  const own = actor.householdId;
  const read = rowScopeSql(actor, P.RESIDENT_READ, { cell: 'v.cell_code', isibo: 'h.hh_isibo_code' }, params);
  let ownSql = 'FALSE';
  if (own !== null) { params.push(own); ownSql = `cr.cr_household_id = $${params.length}`; }
  const where = [`(${read} OR ${ownSql})`];
  if (f.status) { params.push(f.status); where.push(`cr.cr_status = $${params.length}`); }
  if (f.household_id !== undefined) { params.push(f.household_id); where.push(`cr.cr_household_id = $${params.length}`); }
  const base = `FROM ums_correction_requests cr JOIN ums_households h ON h.hh_id = cr.cr_household_id JOIN ums_isibo i ON i.isibo_code = h.hh_isibo_code JOIN ums_village v ON v.village_code = i.isibo_village_code WHERE ${where.join(' AND ')}`;
  const total = (await pool.query(`SELECT count(*)::int n ${base}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(`SELECT cr.* ${base} ORDER BY cr.cr_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows.map(crShape), total, page);
}

async function resolveCorrection(tx, ctx, id, { status, note }) {
  const r = (await tx.query('SELECT * FROM ums_correction_requests WHERE cr_id = $1 FOR UPDATE', [id])).rows[0];
  if (!r || ctx.actor.householdId !== r.cr_household_id) throw notFound('Correction request not found');
  if (r.cr_status !== 'OPEN') throw conflict('This request is already closed');
  await tx.query('UPDATE ums_correction_requests SET cr_status = $2, cr_resolved_by = $3, cr_resolved_at = now(), cr_resolution_note = $4 WHERE cr_id = $1', [id, status, ctx.actor.userId, note ?? null]);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: `CORRECTION_${status}`, entityType: 'HOUSEHOLD', entityId: r.cr_household_id, reason: note, newValues: { correction_id: id } });
  return { id, status };
}

module.exports = { registerHousehold, registerIndividual, addResident, invite, activate, list, requiresTerm, get, listHouseholds, getHousehold, updateMember, verify, remove, setAccountStatus, requestCorrection, listCorrections, resolveCorrection, ageYears };
