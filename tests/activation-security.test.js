'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const h = require('./helpers');

let env; let srv; let w;
const q = (s, p) => env.db.pool.query(s, p);
before(async () => { env = await h.setupDb(); srv = await h.startServer(); w = await h.buildWorld(env, srv); });
after(async () => { delete process.env.INVITATION_DELIVERY; await srv.close(); await env.teardown(); });

const activateBody = (b, code, over = {}) => ({ code, national_id: b.national_id, date_of_birth: b.date_of_birth, username: h.uniq('act'), password: h.PASSWORD, ...over });

test('codes: cryptographically random, 60 bits, unambiguous alphabet, only a SHA-256 hash is stored, the database never holds the plaintext', async () => {
  const codes = [];
  for (let i = 0; i < 25; i += 1) { const b = h.adultBody(); const r = await h.registerHead(w.isiboA1.client, b); codes.push({ code: r.code, id: r.residentId }); }
  assert.equal(new Set(codes.map((c) => c.code)).size, 25);
  for (const { code } of codes) assert.match(code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/, 'no 0/O/1/I/l look-alikes');
  // 12 symbols from a 32-symbol alphabet = 60 bits; 256 % 32 == 0 so there is no modulo bias in the byte -> symbol mapping
  assert.equal(256 % 32, 0);
  const counts = new Map(); for (const { code } of codes) for (const ch of code.replace(/-/g, '')) counts.set(ch, (counts.get(ch) || 0) + 1);
  assert.ok(counts.size >= 28, 'symbols are spread over the alphabet');
  const stored = (await q('SELECT inv_resident_id, inv_code_hash FROM ums_account_invitations WHERE inv_resident_id = ANY($1::int[])', [codes.map((c) => c.id)])).rows;
  for (const { code, id } of codes) assert.equal(stored.find((s) => s.inv_resident_id === id).inv_code_hash, crypto.createHash('sha256').update(code).digest('hex'));
  const everything = JSON.stringify([(await q('SELECT * FROM ums_account_invitations')).rows, (await q('SELECT * FROM ums_notification_outbox')).rows, (await q('SELECT * FROM ums_audit_logs')).rows]);
  for (const { code } of codes) assert.ok(!everything.includes(code), 'no plaintext code anywhere in the database (hand-over mode)');
});

test('wrong identity details: each try is counted and COMMITTED, the code locks after the configured number, re-issuing restores access, every failure is audited', async () => {
  const b = h.adultBody(); const head = await h.registerHead(w.isiboA1.client, b);
  const anon = srv.newClient();
  const bad = (over) => anon.post('/api/auth/activate', activateBody(b, head.code, over));
  for (let i = 1; i <= 4; i += 1) {
    const r = await bad({ date_of_birth: '1970-01-01' });
    assert.equal(r.status, 400); assert.equal(r.body.error.code, 'INVALID_ACTIVATION');
    assert.equal((await q('SELECT inv_failed_attempts n FROM ums_account_invitations WHERE inv_resident_id = $1', [head.residentId])).rows[0].n, i, 'the counter survives the failed request');
  }
  const fifth = await bad({ national_id: h.nid() });
  assert.equal(fifth.status, 400);
  assert.ok((await q('SELECT inv_revoked_at FROM ums_account_invitations WHERE inv_resident_id = $1', [head.residentId])).rows[0].inv_revoked_at, 'the code is now revoked');
  const right = await bad({});
  assert.equal(right.status, 400, 'even the correct details no longer work with a locked code');
  assert.deepEqual(right.body, fifth.body, 'same generic answer for every failure');
  const log = (await q(`SELECT audit_action FROM ums_audit_logs WHERE audit_entity_type = 'RESIDENT' AND audit_entity_id = $1 AND audit_action LIKE 'ACTIVATION_%' ORDER BY audit_id`, [String(head.residentId)])).rows.map((r) => r.audit_action);
  assert.deepEqual(log, ['ACTIVATION_FAILED', 'ACTIVATION_FAILED', 'ACTIVATION_FAILED', 'ACTIVATION_FAILED', 'ACTIVATION_CODE_LOCKED']);
  const re = await w.isiboA1.client.post(`/api/residents/${head.residentId}/invitations`);
  assert.equal(re.status, 201);
  assert.equal((await anon.post('/api/auth/activate', activateBody(b, re.body.data.code))).status, 201, 'a re-issued code works');
  // the limit is a setting
  assert.equal((await w.senior.patch('/api/settings/invitation_max_failed_attempts', { value: 2, reason: 'Stricter during the pilot' })).status, 200);
  const b2 = h.adultBody(); const h2 = await h.registerHead(w.isiboA1.client, b2);
  await anon.post('/api/auth/activate', activateBody(b2, h2.code, { date_of_birth: '1970-01-01' }));
  await anon.post('/api/auth/activate', activateBody(b2, h2.code, { date_of_birth: '1970-01-02' }));
  assert.equal((await anon.post('/api/auth/activate', activateBody(b2, h2.code))).status, 400, 'locked after two tries');
  await w.senior.patch('/api/settings/invitation_max_failed_attempts', { value: 5, reason: 'Back to the default' });
});

test('knowing a resident\'s National ID and date of birth is not enough: without the code nothing activates, and guessing is throttled', async () => {
  const b = h.adultBody(); await h.registerHead(w.isiboA1.client, b);
  const anon = srv.newClient();
  assert.equal((await anon.post('/api/auth/activate', activateBody(b, 'AAAA-BBBB-CCCC'))).status, 400);
  assert.equal((await q('SELECT count(*)::int n FROM ums_residents WHERE res_national_id = $1 AND res_user_id IS NOT NULL', [b.national_id])).rows[0].n, 0);
  let last;
  for (let i = 0; i < 12; i += 1) last = await anon.post('/api/auth/activate', activateBody(b, `ZZZ${i}-BBBB-CCCC`));
  assert.equal(last.status, 429, 'repeated guessing from one address is throttled');
  require('../src/lib/loginThrottle').resetForTests();
});

test('single use and duplicate activation: concurrent activations of one code produce exactly one account', async () => {
  const b = h.adultBody(); const head = await h.registerHead(w.isiboA1.client, b);
  const results = await Promise.all([1, 2, 3, 4].map(() => srv.newClient().post('/api/auth/activate', activateBody(b, head.code))));
  assert.equal(results.filter((r) => r.status === 201).length, 1, JSON.stringify(results.map((r) => r.status)));
  assert.equal((await q('SELECT count(*)::int n FROM ums_account_profiles p JOIN ums_residents r ON r.res_user_id = p.ap_user_id WHERE r.res_id = $1', [head.residentId])).rows[0].n, 1);
  await assert.rejects(q('UPDATE ums_residents SET res_user_id = (SELECT res_user_id FROM ums_residents WHERE res_id = $1) WHERE res_id <> $1 AND res_national_id IS NOT NULL', [head.residentId]), /duplicate key|unique/i, 'one account cannot be attached to two residents');
  assert.equal((await w.isiboA1.client.post(`/api/residents/${head.residentId}/invitations`)).status, 409, 'an activated resident cannot be invited again');
});

test('impersonation signals: activation from an address the registering leader used is flagged for Admin review; the resident is told (outbox)', async () => {
  const b = h.adultBody(); const head = await h.registerHead(w.isiboA1.client, b);
  const r = await srv.newClient().post('/api/auth/activate', activateBody(b, head.code));
  assert.equal(r.status, 201);
  const flag = (await q(`SELECT * FROM ums_audit_logs WHERE audit_action = 'ACTIVATION_SUSPICIOUS' AND audit_entity_id = $1`, [String(head.residentId)])).rows;
  assert.equal(flag.length, 1, 'every activation in this test comes from the same machine as the leader');
  assert.equal(flag[0].audit_new.registrar_user_id, w.isiboA1.id);
  const seen = (await w.admin.client.get('/api/admin/audit-logs?action=ACTIVATION_SUSPICIOUS&limit=50')).body.data;
  assert.ok(seen.some((x) => x.entity.id === String(head.residentId)), 'visible to Admin through the audit log');
  assert.ok((await q(`SELECT 1 FROM ums_notification_outbox WHERE nt_kind = 'ACCOUNT_ACTIVATED_NOTICE' AND nt_recipient_phone = $1`, [b.phone])).rowCount, 'a notice for the resident is queued');
  assert.equal((await q('SELECT ap_must_change_password m FROM ums_account_profiles WHERE ap_user_id = $1', [r.body.data.user_id])).rows[0].m, false);
});

test('outbox delivery mode (for when a provider exists): the registrar never sees the code; only the outbox holds it', async () => {
  process.env.INVITATION_DELIVERY = 'outbox';
  try {
    const b = h.adultBody();
    const reg = await w.isiboA1.client.post('/api/households', b);
    assert.equal(reg.status, 201, reg.text);
    assert.equal(reg.body.data.activation.code, undefined, 'the leader is not given the code');
    assert.equal(reg.body.data.activation.delivery, 'OUTBOX');
    assert.doesNotMatch(reg.text, /[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}/);
    const msg = (await q(`SELECT nt_payload FROM ums_notification_outbox WHERE nt_kind = 'ACCOUNT_ACTIVATION' AND nt_recipient_phone = $1 ORDER BY nt_id DESC LIMIT 1`, [b.phone])).rows[0].nt_payload;
    assert.equal((await srv.newClient().post('/api/auth/activate', activateBody(b, msg.code))).status, 201, 'the sender delivers the code; the resident activates');
  } finally { delete process.env.INVITATION_DELIVERY; }
});
