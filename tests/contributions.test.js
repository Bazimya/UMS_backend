'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let env; let srv; let w; let a1; let a2; let b1;
const q = (s, p) => env.db.pool.query(s, p);
const thisMonth = () => new Date().toISOString().slice(0, 7);
const monthsAgo = (n) => { const d = new Date(); d.setUTCMonth(d.getUTCMonth() - n, 1); return d.toISOString().slice(0, 7); };
const first = (ym) => `${ym}-01`;
const pay = (c, over = {}) => c.post('/api/contributions/payments', { type: 'UMUSANZU', months: 1, ...over });

before(async () => {
  env = await h.setupDb(); srv = await h.startServer(); w = await h.buildWorld(env, srv);
  const mk = async (leader) => { const body = h.adultBody(); const head = await h.registerHead(leader.client, body); return { ...head, ...(await h.activate(srv, head.code, body)) }; };
  a1 = await mk(w.isiboA1); a2 = await mk(w.isiboA2); b1 = await mk(w.isiboB1);
  // the households were registered 3 months ago, so balances have a history
  await q(`UPDATE ums_households SET hh_created_at = now() - interval '3 months'`);
});
after(async () => { await srv.close(); await env.teardown(); });

test('types and rates: Igiceri stays inactive until confirmed; only Admin sets rates; the most specific, latest rate wins; rates are never edited', async () => {
  const types = (await w.admin.client.get('/api/contributions/types')).body.data;
  assert.deepEqual(types.map((t) => [t.code, t.active]), [['EJOHEZA', true], ['IGICERI', false], ['UMUSANZU', true], ['UMUTEKANO', true]]);
  const rate = { type: 'UMUSANZU', scope_type: 'PLATFORM', monthly_amount: 1000, effective_from: first(monthsAgo(6)), reason: 'Default platform rate' };
  assert.equal((await w.isiboA1.client.post('/api/contributions/rates', rate)).status, 403, 'leaders do not set rates');
  assert.equal((await a1.client.post('/api/contributions/rates', rate)).status, 403);
  assert.equal((await w.admin.client.post('/api/contributions/rates', { ...rate, effective_from: '2026-05-15' })).status, 422, 'rates start on the first of a month');
  assert.equal((await w.admin.client.post('/api/contributions/rates', { ...rate, monthly_amount: 0 })).status, 422);
  assert.equal((await w.admin.client.post('/api/contributions/rates', { ...rate, scope_type: 'ISIBO' })).status, 422, 'scope_id needed');
  assert.equal((await w.admin.client.post('/api/contributions/rates', { ...rate, scope_type: 'ISIBO', scope_id: 999999 })).status, 404);
  assert.equal((await w.admin.client.post('/api/contributions/rates', { ...rate, reason: 'x' })).status, 422);
  assert.equal((await w.admin.client.post('/api/contributions/rates', rate)).status, 201);
  assert.equal((await w.admin.client.post('/api/contributions/rates', { type: 'UMUTEKANO', scope_type: 'PLATFORM', monthly_amount: 500, effective_from: first(monthsAgo(6)), reason: 'Default security rate' })).status, 201);
  assert.equal((await w.admin.client.post('/api/contributions/rates', { type: 'UMUSANZU', scope_type: 'ISIBO', scope_id: w.geo.isiboA2, monthly_amount: 1500, effective_from: first(monthsAgo(6)), reason: 'Isibo A2 has a higher rate' })).status, 201);
  assert.equal((await w.admin.client.post('/api/contributions/rates', { type: 'UMUSANZU', scope_type: 'PLATFORM', monthly_amount: 1200, effective_from: first(monthsAgo(1)), reason: 'Increase from last month' })).status, 201);
  assert.equal((await w.isiboA1.client.get('/api/contributions/rates?type=UMUSANZU')).body.data.length, 3, 'leaders may read the rates');
  for (const m of ['PATCH', 'PUT', 'DELETE']) assert.equal((await w.admin.client.call(m, '/api/contributions/rates/1', {})).status, 404, `no ${m}`);
  // Igiceri
  assert.equal((await pay(a1.client, { type: 'IGICERI' })).status, 409, 'cannot be paid while its rules are unconfirmed');
  assert.equal((await w.isiboA1.client.patch('/api/contributions/types/IGICERI', { active: true, reason: 'leader trying' })).status, 403);
});

test('balances: months owed since registration, priced by the right rate, with outstanding amounts and a next period', async () => {
  const s1 = (await a1.client.get('/api/contributions/summary')).body.data;
  const um1 = s1.types.find((t) => t.type === 'UMUSANZU');
  // registered 3 months ago -> 4 months due; the platform rate was 1000 until last month, then 1200
  assert.equal(um1.due_unpaid_months, 4);
  assert.equal(um1.outstanding_amount, 1000 * 2 + 1200 * 2, 'the rate in force each month is used');
  assert.equal(um1.monthly_amount, 1200);
  assert.equal(um1.paid_months, 0);
  const um2 = (await a2.client.get('/api/contributions/summary')).body.data.types.find((t) => t.type === 'UMUSANZU');
  assert.equal(um2.outstanding_amount, 1500 * 4, 'the Isibo-specific rate beats the platform rate');
  const ej = (await a1.client.get('/api/contributions/summary')).body.data.types.find((t) => t.type === 'EJOHEZA');
  assert.equal(ej.rate_missing, true);
  assert.equal(ej.outstanding_amount, null, 'no rate set: the amount is unknown, not zero');
  assert.deepEqual((await a1.client.get('/api/contributions/summary')).body.data.types.map((t) => t.type), ['EJOHEZA', 'UMUSANZU', 'UMUTEKANO'], 'only active types');
  assert.equal((await w.isiboA1.client.get(`/api/contributions/households/${a1.householdId}/summary`)).status, 200);
  assert.equal((await w.isiboA2.client.get(`/api/contributions/households/${a1.householdId}/summary`)).status, 404, 'other Isibo');
  assert.equal((await w.akagaliA.client.get(`/api/contributions/households/${a1.householdId}/summary`)).status, 200);
  assert.equal((await a2.client.get(`/api/contributions/households/${a1.householdId}/summary`)).status, 403, 'a resident cannot read other households');
  assert.equal((await srv.newClient().get('/api/contributions/summary')).status, 401);
  assert.equal((await w.isiboA1.client.get('/api/contributions/summary')).status, 403, 'leaders have no household of their own');
});

test('paying: periods are chosen server side, one month cannot be paid twice, idempotency keys replay safely, concurrent requests cannot double-book', async () => {
  const r = await pay(a1.client, { months: 2, idempotency_key: 'pay-key-0001' });
  assert.equal(r.status, 201, r.text);
  const p = r.body.data;
  assert.equal(p.status, 'PENDING');
  assert.deepEqual(p.periods.map((x) => x.period), [monthsAgo(3), monthsAgo(2)], 'the oldest unpaid months first');
  assert.equal(p.amount, 2000);
  assert.match(p.reference, /^UMS-\d{8}-[0-9A-F]{8}$/);
  assert.ok(r.body.next_step.message.includes('No online payment provider'), 'honest about the missing provider');
  const again = await pay(a1.client, { months: 2, idempotency_key: 'pay-key-0001' });
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);
  assert.equal(again.body.data.id, p.id, 'the same request returns the same payment');
  assert.equal((await pay(a1.client, { months: 3, idempotency_key: 'pay-key-0001' })).status, 409, 'same key, different request');
  assert.equal((await q('SELECT count(*)::int n FROM ums_payments WHERE pay_household_id = $1', [a1.householdId])).rows[0].n, 1);
  // the next payment continues after the pending months
  const next = await pay(a1.client, { months: 1 });
  assert.deepEqual(next.body.data.periods.map((x) => x.period), [monthsAgo(1)]);
  // concurrency: two simultaneous requests get different months and never the same one
  const [x, y] = await Promise.all([pay(a1.client, { type: 'UMUTEKANO', months: 1 }), pay(a1.client, { type: 'UMUTEKANO', months: 1 })]);
  assert.deepEqual([x.status, y.status], [201, 201]);
  assert.notEqual(x.body.data.periods[0].period, y.body.data.periods[0].period, 'no month is booked twice');
  assert.equal((await q(`SELECT count(*)::int n FROM (SELECT pp_period FROM ums_payment_periods WHERE pp_household_id = $1 AND pp_type = 'UMUTEKANO' AND pp_active GROUP BY pp_period HAVING count(*) > 1) d`, [a1.householdId])).rows[0].n, 0);
  await assert.rejects(q(`INSERT INTO ums_payment_periods (pp_payment_id, pp_household_id, pp_type, pp_period, pp_amount) VALUES ($1,$2,'UMUSANZU',$3,1)`, [p.id, a1.householdId, monthsAgo(3)]), /duplicate key/, 'the database refuses a duplicate month as well');
  // validation and authorisation
  assert.equal((await pay(a1.client, { months: 0 })).status, 422);
  assert.equal((await pay(a1.client, { months: 13 })).status, 422);
  assert.equal((await pay(a1.client, { type: 'RENT' })).status, 422);
  assert.equal((await pay(a1.client, { type: 'EJOHEZA' })).status, 409, 'no rate for Ejoheza yet');
  assert.equal((await pay(w.isiboA1.client)).status, 403, 'leaders do not pay for households');
  assert.equal((await pay(w.admin.client)).status, 403);
  assert.equal((await pay(srv.newClient())).status, 401);
  const capBody = h.adultBody(); const capHead = await h.registerHead(w.isiboA1.client, capBody); const cap = await h.activate(srv, capHead.code, capBody);
  assert.equal((await pay(cap.client, { months: 12 })).status, 201);
  assert.equal((await pay(cap.client, { months: 12 })).status, 409, 'at most 12 months ahead');
  const dep = await h.registerHead(w.isiboA1.client, h.adultBody());
  const member = await a1.client.post('/api/household/members', h.adultBody());
  const memberClient = (await h.activate(srv, member.body.data.activation.code, (await q('SELECT res_national_id AS national_id, res_dob::text AS date_of_birth FROM ums_residents ORDER BY res_id DESC LIMIT 1')).rows[0])).client;
  assert.equal((await pay(memberClient)).status, 403, 'only the Household Head pays');
  assert.ok(dep.householdId);
});

test('settlement: an Admin confirms a received payment once; references are unique; failed and cancelled payments release the months', async () => {
  const p = (await pay(a2.client, { months: 1 })).body.data;
  assert.equal((await w.isiboA2.client.post(`/api/contributions/payments/${p.id}/confirm`, { provider: 'MANUAL', provider_reference: 'RCPT-1' })).status, 403, 'leaders cannot confirm');
  assert.equal((await a2.client.post(`/api/contributions/payments/${p.id}/confirm`, { provider: 'MANUAL', provider_reference: 'RCPT-1' })).status, 403, 'residents cannot confirm their own payment');
  assert.equal((await w.admin.client.post(`/api/contributions/payments/${p.id}/confirm`, { provider: 'MANUAL' })).status, 422);
  const ok = await w.admin.client.post(`/api/contributions/payments/${p.id}/confirm`, { provider: 'MANUAL', provider_reference: 'RCPT-2026-0001', note: 'Cash received by the Isibo treasurer' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.data.status, 'SUCCESSFUL');
  assert.equal((await w.admin.client.post(`/api/contributions/payments/${p.id}/confirm`, { provider: 'MANUAL', provider_reference: 'RCPT-2026-0001' })).status, 409, 'a payment settles once');
  const s = (await a2.client.get('/api/contributions/summary')).body.data.types.find((t) => t.type === 'UMUSANZU');
  assert.equal(s.paid_months, 1);
  assert.equal(s.outstanding_amount, 1500 * 3);
  // the same provider reference cannot settle another payment
  const p2 = (await pay(a2.client, { months: 1 })).body.data;
  const dup = await w.admin.client.post(`/api/contributions/payments/${p2.id}/confirm`, { provider: 'MANUAL', provider_reference: 'RCPT-2026-0001' });
  assert.equal(dup.status, 409);
  assert.equal((await q('SELECT pay_status FROM ums_payments WHERE pay_id = $1', [p2.id])).rows[0].pay_status, 'PENDING', 'and the failed attempt leaves it pending');
  // failing / cancelling frees the month
  assert.equal((await w.admin.client.post(`/api/contributions/payments/${p2.id}/fail`, {})).status, 422, 'a reason is required');
  assert.equal((await w.admin.client.post(`/api/contributions/payments/${p2.id}/fail`, { reason: 'Provider reported failure' })).body.data.status, 'FAILED');
  const p3 = (await pay(a2.client, { months: 1 })).body.data;
  assert.equal(p3.periods[0].period, p2.periods[0].period, 'the released month is offered again');
  assert.equal((await a1.client.post(`/api/contributions/payments/${p3.id}/cancel`)).status, 404, 'another household cannot cancel it');
  assert.equal((await a2.client.post(`/api/contributions/payments/${p3.id}/cancel`)).body.data.status, 'CANCELLED');
  assert.equal((await a2.client.post(`/api/contributions/payments/${p.id}/cancel`)).status, 409, 'a settled payment cannot be cancelled');
  // audit trail
  const trail = (await q(`SELECT audit_action FROM ums_audit_logs WHERE audit_entity_type = 'PAYMENT' AND audit_entity_id = $1 ORDER BY audit_id`, [String(p.id)])).rows.map((r) => r.audit_action);
  assert.deepEqual(trail, ['PAYMENT_INITIATED', 'PAYMENT_SUCCESSFUL']);
  // the database refuses a successful payment without a provider reference
  await assert.rejects(q(`UPDATE ums_payments SET pay_status = 'SUCCESSFUL', pay_completed_at = now() WHERE pay_id = $1`, [p3.id]), /check constraint/i);
});

test('visibility of payments: households see their own, leaders their jurisdiction, Admin the confirmation queue', async () => {
  const mine = await a1.client.get('/api/contributions/payments?limit=100');
  assert.ok(mine.body.data.length >= 3 && mine.body.data.every((x) => x.household_id === a1.householdId));
  const lead = await w.isiboA1.client.get('/api/contributions/payments?limit=100');
  assert.ok(lead.body.data.every((x) => x.household_id === a1.householdId || x.household_id !== a2.householdId));
  assert.ok(!lead.body.data.some((x) => x.household_id === a2.householdId), 'other Isibo');
  assert.ok((await w.akagaliA.client.get('/api/contributions/payments?limit=100')).body.data.some((x) => x.household_id === a2.householdId), 'Akagali Leader sees the Akagali');
  assert.equal((await w.akagaliB.client.get('/api/contributions/payments?limit=100')).body.data.some((x) => x.household_id === a2.householdId), false);
  const queue = await w.admin.client.get('/api/contributions/payments?status=PENDING&limit=100');
  assert.ok(queue.body.data.length >= 2 && queue.body.data.every((x) => x.status === 'PENDING'));
  const pid = mine.body.data[0].id;
  assert.equal((await a2.client.get(`/api/contributions/payments/${pid}`)).status, 404);
  assert.equal((await w.isiboA2.client.get(`/api/contributions/payments/${pid}`)).status, 404);
  assert.equal((await w.isiboA1.client.get(`/api/contributions/payments/${pid}`)).status, 200);
  assert.equal((await b1.client.get('/api/contributions/payments')).body.data.length, 0);
  assert.equal((await w.admin.client.get('/api/contributions/payments?status=NOPE')).status, 422);
});

test('provider callbacks: unknown providers are refused; a registered adapter settles a payment exactly once', async () => {
  const anon = srv.newClient();
  assert.equal((await anon.post('/api/payments/callback/ACME', { reference: 'x' })).status, 404, 'no provider is registered yet');
  const providers = require('../src/services/community/paymentProviders');
  providers.register('ACME', { async parseCallback(body, headers) { if (headers['x-signature'] !== 'valid') throw Object.assign(new Error('bad'), { status: 400 }); return { reference: body.reference, provider_reference: body.txid, status: body.status }; } });
  const p = (await pay(b1.client, { type: 'UMUSANZU', months: 1 })).body.data;
  assert.equal((await b1.client.get('/api/contributions/payments')).body.data.length >= 1, true);
  const bad = await fetch(`${srv.base}/api/payments/callback/ACME`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': 'forged' }, body: JSON.stringify({ reference: p.reference, txid: 'T1', status: 'SUCCESSFUL' }) });
  assert.equal(bad.status, 400, 'a forged callback is refused');
  assert.equal((await q('SELECT pay_status FROM ums_payments WHERE pay_id = $1', [p.id])).rows[0].pay_status, 'PENDING');
  const good = () => fetch(`${srv.base}/api/payments/callback/ACME`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': 'valid' }, body: JSON.stringify({ reference: p.reference, txid: 'T1', status: 'SUCCESSFUL' }) });
  assert.equal((await good()).status, 200);
  assert.equal((await good()).status, 409, 'a repeated callback does not process the payment twice');
  const row = (await q('SELECT pay_status, pay_provider, pay_provider_ref FROM ums_payments WHERE pay_id = $1', [p.id])).rows[0];
  assert.deepEqual([row.pay_status, row.pay_provider, row.pay_provider_ref], ['SUCCESSFUL', 'ACME', 'T1']);
});

test('collection reports: collected, pending and outstanding totals limited to the caller\'s jurisdiction', async () => {
  const rep = async (c, qs = '') => (await c.get(`/api/contributions/reports/collection${qs}`));
  const a = await rep(w.isiboA1.client);
  assert.equal(a.status, 200, a.text);
  const um = a.body.data.find((r) => r.type === 'UMUSANZU');
  assert.ok(um.outstanding > 0 && um.collected === 0 && um.pending > 0, JSON.stringify(um));
  const ak = await rep(w.akagaliA.client, '&group_by=isibo'.replace('&', '?'));
  assert.ok(ak.body.data.some((r) => r.isibo_code === w.geo.isiboA2 && r.type === 'UMUSANZU' && r.collected === 1500), 'Akagali A: the confirmed payment of Isibo A2');
  assert.ok(ak.body.data.every((r) => [w.geo.isiboA1, w.geo.isiboA2].includes(r.isibo_code)), 'only Isibo units of their Akagali');
  const all = await rep(w.admin.client);
  assert.ok(all.body.data.find((r) => r.type === 'UMUSANZU').collected >= 1500);
  assert.equal((await rep(w.akagaliA.client, `?isibo_code=${w.geo.isiboB1}`)).body.data.length, 0, 'a filter cannot widen the scope');
  assert.equal((await rep(a1.client)).status, 403);
  assert.equal((await rep(srv.newClient())).status, 401);
  assert.doesNotMatch(JSON.stringify(all.body), /national|phone|first_name/i, 'reports carry no personal data');
});
