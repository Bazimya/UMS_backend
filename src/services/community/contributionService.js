'use strict';
/**
 * Contributions (Umusanzu, Umutekano, Ejoheza, Igiceri) and payments.
 *  - Amounts come from versioned rates (most specific scope, latest effective month); nothing is hard-coded.
 *  - A household owes one amount per type per month, counted from the month it was registered (assumption to confirm).
 *  - A month cannot be paid twice: periods of pending/successful payments are unique per household and type.
 *  - Payments get a unique reference, may carry an idempotency key, and settle only once (unique provider reference).
 */
const crypto = require('crypto');
const { pool } = require('../../db');
const audit = require('../../lib/audit');
const { P } = require('../../lib/authz/permissions');
const { rowScopeSql, householdJurisdiction, isiboJurisdiction, akagaliJurisdiction } = require('../../lib/authz');
const { AppError, conflict, forbidden, invalid, notFound, pageResult } = require('../../lib/http');
const providers = require('./paymentProviders');

const monthKey = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
const addMonths = (key, n) => { const [y, m] = key.split('-').map(Number); const d = new Date(Date.UTC(y, m - 1 + n, 1)); return monthKey(d); };
const monthStartDate = (key) => `${key}-01`;
const SPECIFICITY = { ISIBO: 3, AKAGALI: 2, PLATFORM: 1 };

/** Resolves the monthly amount for a month from a list of applicable rate rows. */
function priceFor(rates, period) {
  const start = monthStartDate(period);
  const ok = rates.filter((r) => String(r.cr_effective_from) <= start);
  ok.sort((a, b) => SPECIFICITY[b.cr_scope_type] - SPECIFICITY[a.cr_scope_type] || String(b.cr_effective_from).localeCompare(String(a.cr_effective_from)) || b.cr_id - a.cr_id);
  return ok.length ? Number(ok[0].cr_monthly_amount) : null;
}

async function householdContext(db, householdId) {
  const r = (await db.query(
    `SELECT h.hh_id, h.hh_isibo_code, h.hh_created_at, h.hh_status, v.cell_code FROM ums_households h JOIN ums_isibo i ON i.isibo_code = h.hh_isibo_code
       JOIN ums_village v ON v.village_code = i.isibo_village_code WHERE h.hh_id = $1`, [householdId])).rows[0];
  if (!r) throw notFound('Household not found');
  return r;
}
async function ratesFor(db, type, hh) {
  return (await db.query(
    `SELECT * FROM ums_contribution_rates WHERE cr_type = $1 AND ((cr_scope_type = 'ISIBO' AND cr_scope_id = $2) OR (cr_scope_type = 'AKAGALI' AND cr_scope_id = $3) OR cr_scope_type = 'PLATFORM')`,
    [type, hh.hh_isibo_code, hh.cell_code])).rows;
}

/** Balance of one household: per active type, what is paid, pending, due and outstanding. */
async function balance(db, householdId) {
  const hh = await householdContext(db, householdId);
  const types = (await db.query('SELECT * FROM ums_contribution_types WHERE ct_active ORDER BY ct_code COLLATE "C"')).rows;
  const periods = (await db.query(
    `SELECT pp.pp_type, pp.pp_period, pay.pay_status FROM ums_payment_periods pp JOIN ums_payments pay ON pay.pay_id = pp.pp_payment_id WHERE pp.pp_household_id = $1 AND pp.pp_active`, [householdId])).rows;
  const now = monthKey(new Date());
  const startKey = monthKey(new Date(hh.hh_created_at));
  const out = [];
  for (const t of types) {
    const rates = await ratesFor(db, t.ct_code, hh);
    const mine = periods.filter((p) => p.pp_type === t.ct_code);
    const taken = new Map(mine.map((p) => [p.pp_period, p.pay_status]));
    const dueUnpaid = [];
    for (let k = startKey; k <= now; k = addMonths(k, 1)) if (!taken.has(k)) dueUnpaid.push({ period: k, amount: priceFor(rates, k) });
    const unpriced = dueUnpaid.some((d) => d.amount === null);
    let next = startKey;
    while (taken.has(next)) next = addMonths(next, 1);
    out.push({
      type: t.ct_code, name: t.ct_name, monthly_amount: priceFor(rates, now), paid_months: mine.filter((p) => p.pay_status === 'SUCCESSFUL').length,
      pending_months: mine.filter((p) => p.pay_status === 'PENDING').length, due_unpaid_months: dueUnpaid.length,
      outstanding_amount: unpriced ? null : dueUnpaid.reduce((a, d) => a + d.amount, 0), rate_missing: priceFor(rates, now) === null, next_period: next });
  }
  return { household_id: householdId, as_of_period: now, types: out };
}

async function householdSummary(actor, householdId) {
  const jur = await householdJurisdiction(householdId, pool);
  if (!jur || !(actor.householdId === householdId || actor.covers(P.CONTRIBUTION_READ, jur))) throw notFound('Household not found');
  return balance(pool, householdId);
}

/* ------------------------------------------------------------------ rates and types */
async function types() { return (await pool.query('SELECT ct_code AS code, ct_name AS name, ct_description AS description, ct_active AS active FROM ums_contribution_types ORDER BY ct_code COLLATE "C"')).rows; }

async function setTypeActive(tx, ctx, code, active, reason) {
  const t = (await tx.query('SELECT * FROM ums_contribution_types WHERE ct_code = $1 FOR UPDATE', [code])).rows[0];
  if (!t) throw notFound('Contribution type not found');
  if (t.ct_active === active) throw conflict(`This type is already ${active ? 'active' : 'inactive'}`);
  await tx.query('UPDATE ums_contribution_types SET ct_active = $2 WHERE ct_code = $1', [code, active]);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: active ? 'CONTRIBUTION_TYPE_ACTIVATED' : 'CONTRIBUTION_TYPE_DEACTIVATED', entityType: 'CONTRIBUTION_TYPE', entityId: code, reason, oldValues: { active: t.ct_active }, newValues: { active } });
  return { code, active };
}

async function setRate(tx, ctx, input) {
  if (!(await tx.query('SELECT 1 FROM ums_contribution_types WHERE ct_code = $1', [input.type])).rowCount) throw notFound('Contribution type not found');
  if (input.scope_type === 'PLATFORM' && input.scope_id !== undefined) throw invalid({ scope_id: 'must be omitted for a platform-wide rate' });
  if (input.scope_type !== 'PLATFORM') {
    if (input.scope_id === undefined) throw invalid({ scope_id: 'is required' });
    const j = input.scope_type === 'ISIBO' ? await isiboJurisdiction(input.scope_id, tx) : await akagaliJurisdiction(input.scope_id, tx);
    if (!j) throw notFound('Unit not found');
  }
  if (!/^\d{4}-\d{2}-01$/.test(input.effective_from)) throw invalid({ effective_from: 'must be the first day of a month (YYYY-MM-01)' });
  const id = (await tx.query(
    `INSERT INTO ums_contribution_rates (cr_type, cr_scope_type, cr_scope_id, cr_monthly_amount, cr_effective_from, cr_set_by, cr_reason) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING cr_id`,
    [input.type, input.scope_type, input.scope_id ?? null, input.monthly_amount, input.effective_from, ctx.actor.userId, input.reason])).rows[0].cr_id;
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'CONTRIBUTION_RATE_SET', entityType: 'CONTRIBUTION_RATE', entityId: id, reason: input.reason,
    newValues: { type: input.type, scope_type: input.scope_type, scope_id: input.scope_id ?? null, monthly_amount: input.monthly_amount, effective_from: input.effective_from } });
  return { id };
}

async function listRates(f, page) {
  const params = []; const where = [];
  if (f.type) { params.push(f.type); where.push(`cr_type = $${params.length}`); }
  if (f.scope_type) { params.push(f.scope_type); where.push(`cr_scope_type = $${params.length}`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (await pool.query(`SELECT count(*)::int n FROM ums_contribution_rates ${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(`SELECT * FROM ums_contribution_rates ${w} ORDER BY cr_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows.map((r) => ({ id: r.cr_id, type: r.cr_type, scope: { type: r.cr_scope_type, id: r.cr_scope_id }, monthly_amount: Number(r.cr_monthly_amount), effective_from: r.cr_effective_from, set_by: r.cr_set_by, reason: r.cr_reason, created_at: r.cr_created_at })), total, page);
}

/* ------------------------------------------------------------------ payments */
const reference = () => `UMS-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

async function payShape(db, p) {
  const periods = (await db.query('SELECT pp_period, pp_amount FROM ums_payment_periods WHERE pp_payment_id = $1 ORDER BY pp_period', [p.pay_id])).rows;
  return {
    id: p.pay_id, reference: p.pay_reference, household_id: p.pay_household_id, type: p.pay_type, months: p.pay_months, amount: Number(p.pay_amount), status: p.pay_status,
    periods: periods.map((x) => ({ period: x.pp_period, amount: Number(x.pp_amount) })), provider: p.pay_provider, provider_reference: p.pay_provider_ref,
    created_at: p.pay_created_at, completed_at: p.pay_completed_at, note: p.pay_note };
}

async function initiate(tx, ctx, { type, months, idempotency_key: key }) {
  const hhId = ctx.actor.householdId;
  const jur = hhId ? await householdJurisdiction(hhId, tx) : null;
  if (!jur || !ctx.actor.covers(P.CONTRIBUTION_PAY, jur)) throw forbidden('Only a Household Head can pay contributions');
  await tx.query('SELECT 1 FROM ums_households WHERE hh_id = $1 FOR UPDATE', [hhId]);          // serialises concurrent payments of one household
  if (key) {
    const ex = (await tx.query('SELECT * FROM ums_payments WHERE pay_household_id = $1 AND pay_idempotency_key = $2', [hhId, key])).rows[0];
    if (ex) {
      if (ex.pay_type !== type || ex.pay_months !== months) throw conflict('This idempotency key was already used for a different payment');
      return { payment: await payShape(tx, ex), replayed: true };
    }
  }
  const t = (await tx.query('SELECT * FROM ums_contribution_types WHERE ct_code = $1', [type])).rows[0];
  if (!t) throw notFound('Contribution type not found');
  if (!t.ct_active) throw conflict(`${t.ct_name} cannot be paid yet: its rules have not been confirmed`);
  const hh = await householdContext(tx, hhId);
  if (hh.hh_status !== 'ACTIVE') throw conflict('The household cannot pay while it is in transfer');
  const rates = await ratesFor(tx, type, hh);
  const taken = new Set((await tx.query('SELECT pp_period FROM ums_payment_periods WHERE pp_household_id = $1 AND pp_type = $2 AND pp_active', [hhId, type])).rows.map((r) => r.pp_period));
  const horizon = addMonths(monthKey(new Date()), 12);
  const chosen = [];
  for (let k = monthKey(new Date(hh.hh_created_at)); chosen.length < months; k = addMonths(k, 1)) {
    if (k > horizon) throw conflict('Contributions can be paid at most 12 months ahead');
    if (!taken.has(k)) chosen.push(k);
  }
  const priced = chosen.map((k) => ({ period: k, amount: priceFor(rates, k) }));
  if (priced.some((p) => p.amount === null)) throw conflict(`No ${t.ct_name} amount has been set for these months yet. Please ask an administrator.`);
  const total = priced.reduce((a, p) => a + p.amount, 0);
  const pay = (await tx.query(
    `INSERT INTO ums_payments (pay_reference, pay_household_id, pay_type, pay_months, pay_amount, pay_idempotency_key, pay_initiated_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [reference(), hhId, type, months, total, key ?? null, ctx.actor.userId])).rows[0];
  for (const p of priced) await tx.query('INSERT INTO ums_payment_periods (pp_payment_id, pp_household_id, pp_type, pp_period, pp_amount) VALUES ($1,$2,$3,$4,$5)', [pay.pay_id, hhId, type, p.period, p.amount]);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'PAYMENT_INITIATED', entityType: 'PAYMENT', entityId: pay.pay_id, newValues: { reference: pay.pay_reference, type, months, amount: total, periods: chosen } });
  return { payment: await payShape(tx, pay), replayed: false,
    next_step: providers.names().length ? { providers: providers.names() } : { provider: null, message: 'No online payment provider is configured yet. The payment is recorded as pending and is completed when an administrator confirms it.' } };
}

async function closePayment(tx, ctx, id, status, { provider, provider_reference: ref, note }, byProvider = false) {
  const p = (await tx.query('SELECT * FROM ums_payments WHERE pay_id = $1 FOR UPDATE', [id])).rows[0];
  if (!p) throw notFound('Payment not found');
  if (p.pay_status !== 'PENDING') throw conflict(`This payment is already ${p.pay_status.toLowerCase()}`);
  await tx.query(
    `UPDATE ums_payments SET pay_status = $2, pay_provider = $3, pay_provider_ref = $4, pay_completed_at = now(), pay_completed_by = $5, pay_note = $6 WHERE pay_id = $1`,
    [id, status, provider ?? null, ref ?? null, ctx.actor ? ctx.actor.userId : null, note ?? null]);
  if (status !== 'SUCCESSFUL') await tx.query('UPDATE ums_payment_periods SET pp_active = false WHERE pp_payment_id = $1', [id]);     // frees the months
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: `PAYMENT_${status}`, entityType: 'PAYMENT', entityId: id, reason: note,
    oldValues: { status: 'PENDING' }, newValues: { status, provider: provider ?? null, provider_reference: ref ?? null, via: byProvider ? 'provider callback' : 'administrator' } });
  return payShape(tx, (await tx.query('SELECT * FROM ums_payments WHERE pay_id = $1', [id])).rows[0]);
}

const confirm = (tx, ctx, id, input) => closePayment(tx, ctx, id, 'SUCCESSFUL', { provider: input.provider.toUpperCase(), provider_reference: input.provider_reference, note: input.note });
const fail = (tx, ctx, id, reason) => closePayment(tx, ctx, id, 'FAILED', { note: reason });

async function cancel(tx, ctx, id) {
  const p = (await tx.query('SELECT pay_household_id FROM ums_payments WHERE pay_id = $1', [id])).rows[0];
  if (!p || ctx.actor.householdId !== p.pay_household_id) throw notFound('Payment not found');
  return closePayment(tx, ctx, id, 'CANCELLED', { note: 'Cancelled by the household' });
}

/** Provider callback: the adapter verifies authenticity; the payment settles once. */
async function handleCallback(tx, providerName, body, headers, ip) {
  const adapter = providers.get(providerName);
  if (!adapter) throw notFound('Unknown payment provider');
  let ev;
  try { ev = await adapter.parseCallback(body, headers); } catch (_) { throw new AppError(400, 'INVALID_CALLBACK', 'The callback could not be verified'); }
  const p = (await tx.query('SELECT pay_id FROM ums_payments WHERE pay_reference = $1', [ev.reference])).rows[0];
  if (!p) throw notFound('Payment not found');
  const ctx = { actor: null, ip };
  return closePayment(tx, ctx, p.pay_id, ev.status === 'SUCCESSFUL' ? 'SUCCESSFUL' : 'FAILED', { provider: String(providerName).toUpperCase(), provider_reference: ev.provider_reference, note: ev.note }, true);
}

async function listPayments(actor, f, page) {
  const params = [];
  const leader = rowScopeSql(actor, P.CONTRIBUTION_READ, { cell: 'v.cell_code', isibo: 'h.hh_isibo_code' }, params);
  const admin = rowScopeSql(actor, P.PAYMENT_CONFIRM, { cell: 'v.cell_code', isibo: 'h.hh_isibo_code' }, params);
  let own = 'FALSE';
  if (actor.householdId !== null) { params.push(actor.householdId); own = `p.pay_household_id = $${params.length}`; }
  const where = [`(${leader} OR ${admin} OR ${own})`];
  const add = (sql, val) => { params.push(val); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.status) add('p.pay_status = ?', f.status);
  if (f.type) add('p.pay_type = ?', f.type);
  if (f.household_id !== undefined) add('p.pay_household_id = ?', f.household_id);
  if (f.isibo_code !== undefined) add('h.hh_isibo_code = ?', f.isibo_code);
  if (f.from) add('p.pay_created_at >= ?', f.from);
  if (f.to) add('p.pay_created_at <= ?', f.to);
  const base = `FROM ums_payments p JOIN ums_households h ON h.hh_id = p.pay_household_id JOIN ums_isibo i ON i.isibo_code = h.hh_isibo_code JOIN ums_village v ON v.village_code = i.isibo_village_code WHERE ${where.join(' AND ')}`;
  const total = (await pool.query(`SELECT count(*)::int n ${base}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(`SELECT p.* ${base} ORDER BY p.pay_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(await Promise.all(rows.map((r) => payShape(pool, r))), total, page);
}

async function getPayment(actor, id) {
  const p = (await pool.query('SELECT * FROM ums_payments WHERE pay_id = $1', [id])).rows[0];
  if (!p) throw notFound('Payment not found');
  const jur = await householdJurisdiction(p.pay_household_id, pool);
  const ok = actor.householdId === p.pay_household_id || actor.covers(P.CONTRIBUTION_READ, jur) || actor.covers(P.PAYMENT_CONFIRM, jur);
  if (!ok) throw notFound('Payment not found');
  return payShape(pool, p);
}

/* ------------------------------------------------------------------ report */
/** Collected, pending and outstanding totals per type (optionally per Isibo) for the caller's jurisdiction. */
async function collectionReport(actor, f) {
  const params = [];
  const scope = rowScopeSql(actor, P.CONTRIBUTION_REPORT, { cell: 'v.cell_code', isibo: 'h.hh_isibo_code' }, params);
  const where = [scope, `h.hh_status <> 'CLOSED'`];
  if (f.isibo_code !== undefined) { params.push(f.isibo_code); where.push(`h.hh_isibo_code = $${params.length}`); }
  if (f.akagali_code !== undefined) { params.push(f.akagali_code); where.push(`v.cell_code = $${params.length}`); }
  const w = where.join(' AND ');
  const byIsibo = f.group_by === 'isibo';
  const gcol = byIsibo ? 'hh_isibo_code' : "NULL::int";
  const range = [];
  const rp = [...params];
  if (f.from) { rp.push(f.from); range.push(`p.pay_completed_at >= $${rp.length}`); }
  if (f.to) { rp.push(f.to); range.push(`p.pay_completed_at <= $${rp.length}`); }
  const paid = (await pool.query(
    `SELECT p.pay_type AS type, ${byIsibo ? 'h.hh_isibo_code' : 'NULL::int'} AS isibo,
            COALESCE(sum(p.pay_amount) FILTER (WHERE p.pay_status = 'SUCCESSFUL'), 0) AS collected, COALESCE(sum(p.pay_amount) FILTER (WHERE p.pay_status = 'PENDING'), 0) AS pending,
            count(*) FILTER (WHERE p.pay_status = 'SUCCESSFUL')::int AS payments
       FROM ums_payments p JOIN ums_households h ON h.hh_id = p.pay_household_id JOIN ums_isibo i ON i.isibo_code = h.hh_isibo_code JOIN ums_village v ON v.village_code = i.isibo_village_code
      WHERE ${w} ${range.length ? `AND (p.pay_status <> 'SUCCESSFUL' OR (${range.join(' AND ')}))` : ''} GROUP BY 1, 2`, rp)).rows;
  const out = (await pool.query(
    `WITH hh AS (
       SELECT h.hh_id, h.hh_isibo_code, v.cell_code, date_trunc('month', h.hh_created_at AT TIME ZONE 'UTC')::date AS start_m
         FROM ums_households h JOIN ums_isibo i ON i.isibo_code = h.hh_isibo_code JOIN ums_village v ON v.village_code = i.isibo_village_code WHERE ${w}),
     due AS (
       SELECT hh.*, t.ct_code, m::date AS month_start, to_char(m, 'YYYY-MM') AS period FROM hh CROSS JOIN ums_contribution_types t
         CROSS JOIN LATERAL generate_series(hh.start_m, date_trunc('month', now() AT TIME ZONE 'UTC')::date, interval '1 month') m WHERE t.ct_active),
     priced AS (
       SELECT d.*, (SELECT r.cr_monthly_amount FROM ums_contribution_rates r WHERE r.cr_type = d.ct_code AND r.cr_effective_from <= d.month_start
           AND ((r.cr_scope_type = 'ISIBO' AND r.cr_scope_id = d.hh_isibo_code) OR (r.cr_scope_type = 'AKAGALI' AND r.cr_scope_id = d.cell_code) OR r.cr_scope_type = 'PLATFORM')
          ORDER BY CASE r.cr_scope_type WHEN 'ISIBO' THEN 3 WHEN 'AKAGALI' THEN 2 ELSE 1 END DESC, r.cr_effective_from DESC, r.cr_id DESC LIMIT 1) AS amount FROM due d)
     SELECT p.ct_code AS type, ${byIsibo ? 'p.hh_isibo_code' : 'NULL::int'} AS isibo,
            COALESCE(sum(p.amount) FILTER (WHERE pp.pp_id IS NULL), 0) AS outstanding, count(*) FILTER (WHERE pp.pp_id IS NULL AND p.amount IS NOT NULL)::int AS unpaid_months,
            count(*) FILTER (WHERE pp.pp_id IS NULL AND p.amount IS NULL)::int AS months_without_rate
       FROM priced p LEFT JOIN ums_payment_periods pp ON pp.pp_household_id = p.hh_id AND pp.pp_type = p.ct_code AND pp.pp_period = p.period AND pp.pp_active GROUP BY 1, 2`, params)).rows;
  const key = (r) => `${r.type}|${r.isibo ?? ''}`;
  const map = new Map();
  for (const r of paid) map.set(key(r), { type: r.type, isibo_code: r.isibo, collected: Number(r.collected), pending: Number(r.pending), payments: r.payments, outstanding: 0, unpaid_months: 0, months_without_rate: 0 });
  for (const r of out) {
    const e = map.get(key(r)) || { type: r.type, isibo_code: r.isibo, collected: 0, pending: 0, payments: 0 };
    map.set(key(r), { ...e, outstanding: Number(r.outstanding), unpaid_months: r.unpaid_months, months_without_rate: r.months_without_rate });
  }
  return { currency_note: 'Amounts are in the currency configured for the rates (RWF assumed).', rows: [...map.values()].sort((a, b) => `${a.type}${a.isibo_code ?? ''}`.localeCompare(`${b.type}${b.isibo_code ?? ''}`)) , gcol };
}

module.exports = { balance, householdSummary, types, setTypeActive, setRate, listRates, initiate, confirm, fail, cancel, handleCallback, listPayments, getPayment, collectionReport, priceFor, addMonths, monthKey };
