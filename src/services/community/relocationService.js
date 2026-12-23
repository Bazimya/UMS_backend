'use strict';
/**
 * Relocation of a household between Isibo units (specification section 5):
 *   1. the Household Head requests it            -> REQUESTED
 *   2. the CURRENT Isibo Leader reviews it and approves closure of the old registration -> CLOSURE_APPROVED (household IN_TRANSFER)
 *   3. the NEW Isibo Leader registers the household in the new Isibo within the target period -> COMPLETED
 *   4. if that takes longer than the configured hours (default 24), an explanation is mandatory.
 * Old registrations are kept as history; residents and accounts are never deleted.
 */
const { pool } = require('../../db');
const audit = require('../../lib/audit');
const { P, SCOPE } = require('../../lib/authz/permissions');
const { rowScopeSql, isiboJurisdiction, householdJurisdiction } = require('../../lib/authz');
const { conflict, forbidden, invalid, notFound, pageResult } = require('../../lib/http');
const settings = require('./settingsService');

const SELECT = `
  SELECT rl.*, fi.isibo_name AS from_name, ti.isibo_name AS to_name, fv.cell_code AS from_cell, tv.cell_code AS to_cell,
         trim(rq.ap_first_name || ' ' || rq.ap_last_name) AS requester_name
    FROM ums_relocation_requests rl
    JOIN ums_isibo fi ON fi.isibo_code = rl.rl_from_isibo JOIN ums_village fv ON fv.village_code = fi.isibo_village_code
    JOIN ums_isibo ti ON ti.isibo_code = rl.rl_to_isibo JOIN ums_village tv ON tv.village_code = ti.isibo_village_code
    LEFT JOIN ums_account_profiles rq ON rq.ap_user_id = rl.rl_requested_by`;

const fromJur = (r) => ({ scopeType: SCOPE.ISIBO, scopeId: r.rl_from_isibo, akagaliId: r.from_cell, householdId: r.rl_household_id });
const toJur = (r) => ({ scopeType: SCOPE.ISIBO, scopeId: r.rl_to_isibo, akagaliId: r.to_cell, householdId: r.rl_household_id });

function canSee(actor, r) {
  if (actor.householdId === r.rl_household_id) return true;
  return [P.RELOCATION_READ, P.RELOCATION_REVIEW].some((p) => actor.covers(p, fromJur(r))) ||
    [P.RELOCATION_READ, P.RELOCATION_REGISTER].some((p) => actor.covers(p, toJur(r)));
}

async function shape(db, r, hours) {
  const closed = r.rl_closed_at ? new Date(r.rl_closed_at) : null;
  const end = r.rl_completed_at ? new Date(r.rl_completed_at) : new Date();
  const elapsed = closed ? (end - closed) / 3600000 : null;
  return {
    id: r.rl_id, household_id: r.rl_household_id, status: r.rl_status, reason: r.rl_reason,
    from_isibo: { code: r.rl_from_isibo, name: r.from_name }, to_isibo: { code: r.rl_to_isibo, name: r.to_name },
    requested_by: { user_id: r.rl_requested_by, name: r.requester_name }, requested_at: r.rl_created_at,
    review: r.rl_reviewed_at ? { by: r.rl_reviewed_by, at: r.rl_reviewed_at, note: r.rl_review_note } : null,
    old_registration_closed_at: r.rl_closed_at, completed_at: r.rl_completed_at, delay_explanation: r.rl_delay_explanation,
    target_hours: hours, hours_since_closure: elapsed === null ? null : Math.round(elapsed * 10) / 10,
    overdue: r.rl_status === 'CLOSURE_APPROVED' && elapsed > hours };
}

async function load(db, actor, id, lock) {
  const r = (await db.query(`${SELECT} WHERE rl.rl_id = $1 ${lock ? 'FOR UPDATE OF rl' : ''}`, [id])).rows[0];
  if (!r || !canSee(actor, r)) throw notFound('Relocation request not found');
  return r;
}

async function request(tx, ctx, { to_isibo: toIsibo, reason }) {
  const hhId = ctx.actor.householdId;
  const jur = hhId ? await householdJurisdiction(hhId, tx) : null;
  if (!jur || !ctx.actor.covers(P.RELOCATION_REQUEST, jur)) throw forbidden('Only a Household Head can request relocation of their household');
  const hh = (await tx.query('SELECT hh_status FROM ums_households WHERE hh_id = $1 FOR UPDATE', [hhId])).rows[0];
  if (hh.hh_status !== 'ACTIVE') throw conflict('This household cannot start a relocation now');
  if (toIsibo === jur.scopeId) throw invalid({ to_isibo: 'must be a different Isibo from the current one' });
  const toJur = await isiboJurisdiction(toIsibo, tx);
  if (!toJur) throw notFound('Isibo not found');
  const id = (await tx.query(
    'INSERT INTO ums_relocation_requests (rl_household_id, rl_from_isibo, rl_to_isibo, rl_requested_by, rl_reason) VALUES ($1,$2,$3,$4,$5) RETURNING rl_id',
    [hhId, jur.scopeId, toIsibo, ctx.actor.userId, reason])).rows[0].rl_id;
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'RELOCATION_REQUESTED', entityType: 'RELOCATION', entityId: id, reason, newValues: { household_id: hhId, from_isibo: jur.scopeId, to_isibo: toIsibo } });
  // the Akagali Leader(s) of both Akagali hear about it (same transaction as the request)
  const notifications = require('../notificationService');
  const fromIsibo = await isiboJurisdiction(jur.scopeId, tx);
  const cells = [...new Set([jur.akagaliId, toJur.akagaliId])];
  for (const cell of cells) {
    await notifications.notify(tx, await notifications.akagaliLeaderIds(tx, cell), { type: 'relocation', title: 'Relocation requested',
      body: `A household asks to move from ${fromIsibo.name} to ${toJur.name}.`, cellCode: cell, data: { relocation_id: id }, createdBy: ctx.actor.userId });
  }
  return id;
}

async function cancel(tx, ctx, id) {
  const r = await load(tx, ctx.actor, id, true);
  if (ctx.actor.householdId !== r.rl_household_id) throw forbidden();
  if (r.rl_status !== 'REQUESTED') throw conflict('Only a request that has not been reviewed can be cancelled');
  await tx.query(`UPDATE ums_relocation_requests SET rl_status = 'CANCELLED', rl_updated_at = now() WHERE rl_id = $1`, [id]);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'RELOCATION_CANCELLED', entityType: 'RELOCATION', entityId: id });
}

/** Current Isibo Leader: approve closure of the old registration, or reject. */
async function review(tx, ctx, id, { decision, note }) {
  const r = await load(tx, ctx.actor, id, true);
  if (!ctx.actor.covers(P.RELOCATION_REVIEW, fromJur(r))) throw forbidden('Only the leader of the current Isibo can review this request');
  if (r.rl_status !== 'REQUESTED') throw conflict(`This request is already ${r.rl_status.toLowerCase().replace('_', ' ')}`);
  if (decision === 'REJECT') {
    await tx.query(`UPDATE ums_relocation_requests SET rl_status = 'REJECTED', rl_reviewed_by = $2, rl_reviewed_at = now(), rl_review_note = $3, rl_updated_at = now() WHERE rl_id = $1`, [id, ctx.actor.userId, note]);
  } else {
    const open = await tx.query(
      `UPDATE ums_household_registrations SET hr_ended_at = now(), hr_end_reason = 'RELOCATION', hr_closed_by = $2 WHERE hr_household_id = $1 AND hr_ended_at IS NULL RETURNING hr_id`, [r.rl_household_id, ctx.actor.userId]);
    if (!open.rowCount) throw conflict('The household has no open registration to close');
    await tx.query(`UPDATE ums_households SET hh_status = 'IN_TRANSFER', hh_updated_at = now() WHERE hh_id = $1`, [r.rl_household_id]);
    await tx.query(`UPDATE ums_relocation_requests SET rl_status = 'CLOSURE_APPROVED', rl_reviewed_by = $2, rl_reviewed_at = now(), rl_review_note = $3, rl_closed_at = now(), rl_updated_at = now() WHERE rl_id = $1`, [id, ctx.actor.userId, note ?? null]);
  }
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: decision === 'APPROVE' ? 'RELOCATION_CLOSURE_APPROVED' : 'RELOCATION_REJECTED', entityType: 'RELOCATION', entityId: id, reason: note,
    oldValues: { status: 'REQUESTED' }, newValues: { status: decision === 'APPROVE' ? 'CLOSURE_APPROVED' : 'REJECTED' } });
}

/** New Isibo Leader: register the household in the new Isibo. Late completion needs an explanation. */
async function complete(tx, ctx, id, { house_number: house, delay_explanation: explanation }) {
  const r = await load(tx, ctx.actor, id, true);
  if (!ctx.actor.covers(P.RELOCATION_REGISTER, toJur(r))) throw forbidden('Only the leader of the new Isibo can register the household');
  if (r.rl_status !== 'CLOSURE_APPROVED') throw conflict('The current Isibo Leader has not approved closure of the old registration yet');
  const hours = await settings.get(tx, 'relocation_completion_hours');
  const elapsed = (Date.now() - new Date(r.rl_closed_at).getTime()) / 3600000;
  if (elapsed > hours && !explanation) throw invalid({ delay_explanation: `is required: more than ${hours} hours passed since the old registration was closed` });
  await tx.query('INSERT INTO ums_household_registrations (hr_household_id, hr_isibo_code, hr_registered_by) VALUES ($1,$2,$3)', [r.rl_household_id, r.rl_to_isibo, ctx.actor.userId]);
  await tx.query(`UPDATE ums_households SET hh_isibo_code = $2, hh_status = 'ACTIVE', hh_house_number = COALESCE($3, hh_house_number), hh_updated_at = now() WHERE hh_id = $1`, [r.rl_household_id, r.rl_to_isibo, house ?? null]);
  await tx.query(`UPDATE ums_relocation_requests SET rl_status = 'COMPLETED', rl_completed_by = $2, rl_completed_at = now(), rl_delay_explanation = $3, rl_updated_at = now() WHERE rl_id = $1`, [id, ctx.actor.userId, elapsed > hours ? explanation : null]);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'RELOCATION_COMPLETED', entityType: 'RELOCATION', entityId: id, reason: elapsed > hours ? explanation : null,
    newValues: { household_id: r.rl_household_id, isibo_code: r.rl_to_isibo, hours_since_closure: Math.round(elapsed * 10) / 10, late: elapsed > hours } });
}

async function list(actor, f, page) {
  const hours = await settings.get(pool, 'relocation_completion_hours');
  const params = [];
  const fromScope = rowScopeSql(actor, P.RELOCATION_READ, { cell: 'fv.cell_code', isibo: 'rl.rl_from_isibo' }, params);
  const toScope = rowScopeSql(actor, P.RELOCATION_READ, { cell: 'tv.cell_code', isibo: 'rl.rl_to_isibo' }, params);
  const reviewScope = rowScopeSql(actor, P.RELOCATION_REVIEW, { isibo: 'rl.rl_from_isibo' }, params);
  const regScope = rowScopeSql(actor, P.RELOCATION_REGISTER, { isibo: 'rl.rl_to_isibo' }, params);
  let ownSql = 'FALSE';
  if (actor.householdId !== null) { params.push(actor.householdId); ownSql = `rl.rl_household_id = $${params.length}`; }
  const where = [`(${fromScope} OR ${toScope} OR ${reviewScope} OR ${regScope} OR ${ownSql})`];
  if (f.status) { params.push(f.status); where.push(`rl.rl_status = $${params.length}`); }
  if (f.direction === 'outgoing' && f.isibo_code !== undefined) { params.push(f.isibo_code); where.push(`rl.rl_from_isibo = $${params.length}`); }
  if (f.direction === 'incoming' && f.isibo_code !== undefined) { params.push(f.isibo_code); where.push(`rl.rl_to_isibo = $${params.length}`); }
  if (f.overdue) where.push(`(rl.rl_status = 'CLOSURE_APPROVED' AND rl.rl_closed_at < now() - interval '${Number(hours)} hours')`);
  const w = where.join(' AND ');
  const total = (await pool.query(`SELECT count(*)::int n FROM ums_relocation_requests rl JOIN ums_isibo fi ON fi.isibo_code = rl.rl_from_isibo JOIN ums_village fv ON fv.village_code = fi.isibo_village_code
      JOIN ums_isibo ti ON ti.isibo_code = rl.rl_to_isibo JOIN ums_village tv ON tv.village_code = ti.isibo_village_code WHERE ${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(`${SELECT} WHERE ${w} ORDER BY rl.rl_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(await Promise.all(rows.map((r) => shape(pool, r, hours))), total, page);
}

async function get(actor, id) {
  const hours = await settings.get(pool, 'relocation_completion_hours');
  const r = await load(pool, actor, id, false);
  const out = await shape(pool, r, hours);
  const members = canSee(actor, r) ? (await pool.query(`SELECT res_id, res_first_name, res_last_name, res_is_head FROM ums_residents WHERE res_household_id = $1 AND res_status = 'ACTIVE' ORDER BY res_is_head DESC, res_id`, [r.rl_household_id])).rows : [];
  return { ...out, members: members.map((m) => ({ id: m.res_id, name: `${m.res_first_name} ${m.res_last_name}`, is_head: m.res_is_head })) };
}

/** Used by the attachment service: may this actor attach / read documents of the request? */
async function documentAccess(db, actor, id, write) {
  const r = (await db.query(`${SELECT} WHERE rl.rl_id = $1`, [id])).rows[0];
  if (!r) return false;
  if (write) return actor.householdId === r.rl_household_id && r.rl_status === 'REQUESTED';
  return canSee(actor, r);
}

module.exports = { request, cancel, review, complete, list, get, documentAccess };

require('./attachmentService').register('RELOCATION', { access: documentAccess });
