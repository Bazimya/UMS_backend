'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let env; let srv; let w;
before(async () => { env = await h.setupDb(); srv = await h.startServer(); w = await h.buildWorld(env, srv); });
after(async () => { await srv.close(); await env.teardown(); });

const q = (s, p) => env.db.pool.query(s, p);
const audit = async (action) => (await q('SELECT * FROM ums_audit_logs WHERE audit_action = $1 ORDER BY audit_id', [action])).rows;

test('units: each role lists only the units inside its jurisdiction; anonymous and residents are refused', async () => {
  const all = await w.admin.client.get('/api/units/isibo?limit=100');
  assert.equal(all.status, 200);
  assert.equal(all.body.data.length, 3);
  assert.ok(all.body.data.every((u) => u.akagali.name && Array.isArray(u.leaders)));
  const a = await w.akagaliA.client.get('/api/units/isibo');
  assert.deepEqual(a.body.data.map((u) => u.code).sort(), [w.geo.isiboA1, w.geo.isiboA2].sort(), 'Akagali Leader sees the Isibo units of their own Akagali only');
  assert.ok(a.body.data.find((u) => u.code === w.geo.isiboA1).leaders.some((l) => l.user_id === w.isiboA1.id));
  assert.deepEqual((await w.isiboA1.client.get('/api/units/isibo')).body.data.map((u) => u.code), [w.geo.isiboA1], 'Isibo Leader sees only their own Isibo');
  assert.deepEqual((await w.akagaliA.client.get('/api/units/akagali')).body.data.map((u) => u.code), [w.geo.cellA]);
  assert.equal((await w.admin.client.get('/api/units/akagali')).body.data.length, 2);
  assert.equal((await w.akagaliA.client.get(`/api/units/isibo?akagali_code=${w.geo.cellB}`)).body.data.length, 0, 'a filter cannot widen the scope');
  assert.equal((await srv.newClient().get('/api/units/isibo')).status, 401);
  const staff = await h.mkStaff(srv, w.admin.client);
  assert.equal((await staff.client.get('/api/units/isibo')).status, 403);
});

test('registration option 1: the Isibo Leader registers a Household Head; the code is returned once and only its hash is stored', async () => {
  const body = h.adultBody({ house_number: 'H-12' });
  const r = await w.isiboA1.client.post('/api/households', body);
  assert.equal(r.status, 201, r.text);
  assert.match(r.body.data.activation.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.doesNotMatch(r.text, /password/i, 'no password is ever involved in registration');
  const hh = (await q('SELECT * FROM ums_households WHERE hh_id = $1', [r.body.data.household_id])).rows[0];
  assert.equal(hh.hh_isibo_code, w.geo.isiboA1, 'the Isibo comes from the leader, not from the request');
  assert.equal((await q('SELECT count(*)::int n FROM ums_household_registrations WHERE hr_household_id = $1 AND hr_ended_at IS NULL', [hh.hh_id])).rows[0].n, 1);
  const inv = (await q('SELECT * FROM ums_account_invitations WHERE inv_resident_id = $1', [r.body.data.resident_id])).rows[0];
  assert.notEqual(inv.inv_code_hash, r.body.data.activation.code);
  assert.equal(inv.inv_code_hash.length, 64);
  assert.equal((await q('SELECT count(*)::int n FROM ums_notification_outbox WHERE nt_kind = $1', ['ACCOUNT_ACTIVATION'])).rows[0].n >= 1, true, 'queued for a future sender');
  const a = (await audit('RESIDENT_REGISTERED')).at(-1);
  assert.doesNotMatch(JSON.stringify(a), new RegExp(body.national_id), 'the full National ID never reaches the audit log');
  assert.equal(a.audit_actor_id, w.isiboA1.id);
});

test('registration rules: only the Isibo Leader of that Isibo registers; head must be an adult with ID and phone; duplicates are caught', async () => {
  assert.equal((await w.isiboA1.client.post('/api/households', h.adultBody({ isibo_code: w.geo.isiboA2 }))).status, 403, 'another Isibo of the same Akagali');
  assert.equal((await w.isiboA1.client.post('/api/households', h.adultBody({ isibo_code: w.geo.isiboB1 }))).status, 403, 'an Isibo of another Akagali');
  assert.equal((await w.akagaliA.client.post('/api/households', h.adultBody({ isibo_code: w.geo.isiboA1 }))).status, 403, 'Akagali Leaders read, they do not register');
  assert.equal((await w.admin.client.post('/api/households', h.adultBody({ isibo_code: w.geo.isiboA1 }))).status, 403, 'Admin does not register residents');
  assert.equal((await srv.newClient().post('/api/households', h.adultBody())).status, 401);
  const bad = async (patch, field, status = 422) => {
    const r = await w.isiboA1.client.post('/api/households', h.adultBody(patch));
    assert.equal(r.status, status, `${field}: ${r.text}`);
    if (status === 422) assert.ok(r.body.error.details[field], field);
  };
  await bad({ date_of_birth: '2015-01-01' }, 'national_id');      // a child cannot be the head
  await bad({ national_id: undefined }, 'national_id');           // an adult without ID cannot be the head
  await bad({ phone: undefined }, 'phone');
  await bad({ date_of_birth: '2999-01-01' }, 'date_of_birth');
  await bad({ date_of_birth: '1990-02-31' }, 'date_of_birth');
  await bad({ date_of_birth: '12/04/1990' }, 'date_of_birth');
  await bad({ gender: 'X' }, 'gender');
  await bad({ national_id: '123' }, 'national_id');
  await bad({ first_name: '' }, 'first_name');
  const first = h.adultBody({ last_name: 'Duplicate' });
  assert.equal((await w.isiboA1.client.post('/api/households', first)).status, 201);
  assert.equal((await w.isiboA2.client.post('/api/households', { ...first })).status, 409, 'same National ID in another Isibo');
  const sameName = { ...first, national_id: h.nid() };
  const dup = await w.isiboA2.client.post('/api/households', sameName);
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error.code, 'DUPLICATE_SUSPECTED');
  assert.equal((await w.isiboA2.client.post('/api/households', { ...sameName, confirm_not_duplicate: true })).status, 201, 'the leader can confirm it is a different person');
});

test('activation: the resident sets their own password; wrong details, reused or expired codes are refused with one generic answer', async () => {
  const body = h.adultBody();
  const head = await h.registerHead(w.isiboA1.client, body);
  const anon = srv.newClient();
  const attempt = (over) => anon.post('/api/auth/activate', { code: head.code, national_id: body.national_id, date_of_birth: body.date_of_birth, username: h.uniq('act'), password: h.PASSWORD, ...over });
  const wrongNid = await attempt({ national_id: h.nid() });
  const wrongDob = await attempt({ date_of_birth: '1999-01-01' });
  const wrongCode = await attempt({ code: 'AAAA-BBBB-CCCC' });
  for (const r of [wrongNid, wrongDob, wrongCode]) { assert.equal(r.status, 400); assert.equal(r.body.error.code, 'INVALID_ACTIVATION'); }
  assert.deepEqual(wrongNid.body, wrongCode.body, 'no hint about which part was wrong');
  assert.equal((await attempt({ password: 'short' })).status, 422);
  const ok = await attempt({ username: 'head.' + h.uniq('u') });
  assert.equal(ok.status, 201, ok.text);
  assert.doesNotMatch(ok.text, /password|\$2[aby]\$/i);
  assert.equal((await attempt({})).status, 400, 'a code works once');
  // the account is real and limited to the household
  const c = srv.newClient();
  const login = await c.login(ok.body.data.username);
  assert.equal(login.status, 200);
  assert.deepEqual(login.body.data.roles.map((r) => [r.role, r.scope_type, r.scope_id]), [['HOUSEHOLD_HEAD', 'HOUSEHOLD', head.householdId]]);
  assert.equal(login.body.data.must_change_password, false, 'they chose the password themselves');
  for (const path of ['/api/admin/leaders', '/api/units/isibo', '/api/households', '/api/admin/dashboard']) assert.equal((await c.get(path)).status, 403, path);
  assert.equal((await q('SELECT res_user_id FROM ums_residents WHERE res_id = $1', [head.residentId])).rows[0].res_user_id, ok.body.data.user_id);
  // a leader cannot use the code (hash only) and cannot activate without the resident's details
  const inv = (await q('SELECT inv_code_hash, inv_used_at FROM ums_account_invitations WHERE inv_resident_id = $1', [head.residentId])).rows[0];
  assert.ok(inv.inv_used_at);
  // expired codes
  const b2 = h.adultBody(); const h2 = await h.registerHead(w.isiboA1.client, b2);
  await q(`UPDATE ums_account_invitations SET inv_expires_at = now() - interval '1 minute' WHERE inv_resident_id = $1`, [h2.residentId]);
  assert.equal((await anon.post('/api/auth/activate', { code: h2.code, national_id: b2.national_id, date_of_birth: b2.date_of_birth, username: h.uniq('x'), password: h.PASSWORD })).status, 400);
  // re-issuing revokes the old code
  const re = await w.isiboA1.client.post(`/api/residents/${h2.residentId}/invitations`);
  assert.equal(re.status, 201);
  assert.equal((await anon.post('/api/auth/activate', { code: h2.code, national_id: b2.national_id, date_of_birth: b2.date_of_birth, username: h.uniq('x'), password: h.PASSWORD })).status, 400, 'old code revoked');
  assert.equal((await anon.post('/api/auth/activate', { code: re.body.data.code, national_id: b2.national_id, date_of_birth: b2.date_of_birth, username: h.uniq('x'), password: h.PASSWORD })).status, 201);
  assert.equal((await w.isiboA2.client.post(`/api/residents/${h2.residentId}/invitations`)).status, 404, 'a leader of another Isibo cannot issue codes (and learns nothing)');
});

test('household members: the Head adds adults with ID (account-eligible), adults without ID and children; Isibo Leader can register individuals', async () => {
  const hb = h.adultBody(); const head = await h.registerHead(w.isiboA1.client, hb);
  const hc = (await h.activate(srv, head.code, hb)).client;
  const spouse = h.adultBody({ first_name: 'Bob', gender: 'MALE', relationship: 'SPOUSE' });
  const s = await hc.post('/api/household/members', spouse);
  assert.equal(s.status, 201, s.text);
  assert.ok(s.body.data.activation.code, 'an adult with an ID gets an activation code for their own account');
  const noId = await hc.post('/api/household/members', h.adultBody({ first_name: 'Carl', national_id: undefined, phone: undefined, relationship: 'PARENT' }));
  assert.equal(noId.status, 201);
  assert.equal(noId.body.data.activation, null, 'adults without a National ID are recorded but receive no account');
  const kid = await hc.post('/api/household/members', { first_name: 'Dina', last_name: 'Kid', gender: 'FEMALE', date_of_birth: '2016-06-01', relationship: 'CHILD' });
  assert.equal(kid.status, 201);
  assert.equal(kid.body.data.activation, null);
  assert.equal((await hc.post('/api/household/members', h.adultBody({ relationship: 'HEAD' }))).status, 422, 'one head per household');
  const mine = await hc.get('/api/household');
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.body.data.members.map((m) => m.age_category), ['ADULT_WITH_ID', 'ADULT_WITH_ID', 'ADULT_NO_ID', 'CHILD']);
  assert.equal(mine.body.data.members[0].national_id, hb.national_id, 'the household sees its own National IDs');
  // another household's head cannot touch this household
  const ob = h.adultBody(); const other = await h.registerHead(w.isiboA1.client, ob); const oc = (await h.activate(srv, other.code, ob)).client;
  assert.equal((await oc.post(`/api/households/${head.householdId}/residents`, h.adultBody())).status, 404);
  assert.equal((await oc.get(`/api/households/${head.householdId}`)).status, 404);
  assert.equal((await oc.get(`/api/residents/${head.residentId}`)).status, 404);
  assert.equal((await oc.patch(`/api/residents/${head.residentId}`, { phone: '0788999999' })).status, 404);
  // leader registers individuals
  const ind = await w.isiboA1.client.post('/api/residents', h.adultBody({ household_id: head.householdId, relationship: 'SIBLING' }));
  assert.equal(ind.status, 201, ind.text);
  assert.equal((await w.isiboA2.client.post('/api/residents', h.adultBody({ household_id: head.householdId }))).status, 404, 'cross-Isibo');
  const alone = await w.isiboA1.client.post('/api/residents', h.adultBody());
  assert.equal(alone.status, 201, 'an adult with an ID can be registered as a one-person household');
  assert.ok(alone.body.data.household_id);
  const childAlone = await w.isiboA1.client.post('/api/residents', { first_name: 'Eve', last_name: 'Kid', gender: 'FEMALE', date_of_birth: '2018-01-01' });
  assert.equal(childAlone.status, 422, 'children must be attached to a household');
});

test('privacy: leaders read within jurisdiction with masked IDs and cannot edit; Admin only gets a minimal name search; cross-jurisdiction access is a 404', async () => {
  const body = h.adultBody({ last_name: 'Privacy' }); const head = await h.registerHead(w.isiboA1.client, body);
  const lead = (await w.isiboA1.client.get(`/api/residents/${head.residentId}`)).body.data;
  assert.equal(lead.national_id, '************' + body.national_id.slice(-4));
  assert.equal(lead.phone, body.phone, 'the Isibo Leader may contact the household');
  assert.doesNotMatch(JSON.stringify(lead), new RegExp(body.national_id));
  assert.equal((await w.akagaliA.client.get(`/api/residents/${head.residentId}`)).status, 200, 'Akagali Leader reads across the Akagali');
  assert.equal((await w.isiboA2.client.get(`/api/residents/${head.residentId}`)).status, 404, 'other Isibo');
  assert.equal((await w.akagaliB.client.get(`/api/residents/${head.residentId}`)).status, 404, 'other Akagali');
  assert.equal((await w.isiboB1.client.get(`/api/households/${head.householdId}`)).status, 404);
  for (const c of [w.isiboA1.client, w.akagaliA.client, w.admin.client]) assert.equal((await c.patch(`/api/residents/${head.residentId}`, { phone: '0788777666', first_name: 'Hacked' })).status, 403, 'personal data is read-only for leaders and Admin');
  // list scoping
  const aList = await w.akagaliA.client.get('/api/residents?limit=100');
  assert.ok(aList.body.data.length >= 1 && aList.body.data.every((r) => r.akagali.code === w.geo.cellA));
  assert.equal((await w.akagaliA.client.get(`/api/residents?akagali_code=${w.geo.cellB}`)).body.data.length, 0, 'a filter cannot widen the scope');
  assert.ok((await w.isiboA1.client.get('/api/residents?limit=100')).body.data.every((r) => r.isibo.code === w.geo.isiboA1));
  assert.equal((await w.isiboA1.client.get(`/api/residents?national_id=${body.national_id}`)).body.data.length, 1, 'exact National ID lookup inside the jurisdiction');
  assert.equal((await w.isiboA2.client.get(`/api/residents?national_id=${body.national_id}`)).body.data.length, 0);
  // Admin: minimal search only
  assert.equal((await w.admin.client.get('/api/residents')).status, 422, 'Admin cannot browse the whole population');
  const s = await w.admin.client.get('/api/residents?q=Privacy');
  assert.equal(s.status, 200);
  assert.equal(s.body.data.length, 1);
  assert.deepEqual(Object.keys(s.body.data[0]).sort(), ['age_category', 'akagali', 'first_name', 'household_id', 'id', 'isibo', 'last_name', 'status', 'verification'], 'name and unit only');
  assert.equal((await w.admin.client.get('/api/households')).status, 403, 'households (with details) are not for Admin');
  assert.equal((await w.admin.client.get(`/api/residents/${head.residentId}`)).body.data.phone, undefined);
  assert.equal((await srv.newClient().get('/api/residents')).status, 401);
});

test('corrections: leaders ask the Household Head, who corrects the data and closes the request; every change is audited without full IDs', async () => {
  const body = h.adultBody({ last_name: 'Correct' }); const head = await h.registerHead(w.isiboA1.client, body);
  const hc = (await h.activate(srv, body && head.code, body)).client;
  const cr = await w.akagaliA.client.post(`/api/households/${head.householdId}/correction-requests`, { resident_id: head.residentId, field: 'phone', note: 'The telephone number seems wrong' });
  assert.equal(cr.status, 201, cr.text);
  assert.equal((await w.isiboA2.client.post(`/api/households/${head.householdId}/correction-requests`, { field: 'phone', note: 'not my Isibo' })).status, 404);
  assert.equal((await w.isiboA1.client.post(`/api/households/${head.householdId}/correction-requests`, { field: 'phone', note: 'x' })).status, 422);
  const mine = await hc.get('/api/correction-requests?status=OPEN');
  assert.equal(mine.body.data.length, 1);
  assert.equal((await w.isiboA1.client.post(`/api/correction-requests/${cr.body.data.id}/resolve`, { status: 'RESOLVED' })).status, 403, 'only the Household Head resolves');
  const up = await hc.patch(`/api/residents/${head.residentId}`, { phone: '0788222333', national_id: h.nid() });
  assert.equal(up.status, 409, 'the National ID of an account holder cannot change');
  const ok = await hc.patch(`/api/residents/${head.residentId}`, { phone: '0788222333' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.phone, '0788222333');
  assert.equal((await hc.post(`/api/correction-requests/${cr.body.data.id}/resolve`, { status: 'RESOLVED', note: 'Number corrected' })).status, 200);
  assert.equal((await hc.post(`/api/correction-requests/${cr.body.data.id}/resolve`, { status: 'RESOLVED' })).status, 409);
  const log = (await audit('RESIDENT_UPDATED')).at(-1);
  assert.equal(log.audit_old.phone, body.phone);
  assert.equal(log.audit_new.phone, '0788222333');
});

test('verification and removal: statuses, reasons, preserved records; account deactivation stays with Admin', async () => {
  const body = h.adultBody(); const head = await h.registerHead(w.isiboA1.client, body); const hc = (await h.activate(srv, head.code, body)).client;
  const kid = (await hc.post('/api/household/members', { first_name: 'Kim', last_name: 'Kid', gender: 'FEMALE', date_of_birth: '2017-03-03', relationship: 'CHILD' })).body.data.resident_id;
  assert.equal((await w.isiboA1.client.post(`/api/residents/${head.residentId}/verify`, { status: 'REJECTED' })).status, 422, 'a rejection needs a note');
  const v = await w.isiboA1.client.post(`/api/residents/${head.residentId}/verify`, { status: 'VERIFIED', note: 'Checked in person' });
  assert.equal(v.status, 200);
  assert.equal(v.body.data.verification, 'VERIFIED');
  assert.equal((await w.isiboA2.client.post(`/api/residents/${head.residentId}/verify`, { status: 'VERIFIED' })).status, 404);
  assert.equal((await w.akagaliA.client.post(`/api/residents/${head.residentId}/verify`, { status: 'VERIFIED' })).status, 403, 'Akagali Leader is read-only for residents');
  assert.equal((await hc.post(`/api/residents/${head.residentId}/verify`, { status: 'VERIFIED' })).status, 403, 'nobody verifies themselves');
  assert.equal((await w.isiboA1.client.get('/api/residents?verification=VERIFIED&limit=100')).body.data.some((r) => r.id === head.residentId), true);
  // removal
  assert.equal((await w.isiboA1.client.post(`/api/residents/${head.residentId}/remove`, { reason_code: 'DEATH', note: 'x' })).status, 422);
  const blocked = await w.isiboA1.client.post(`/api/residents/${head.residentId}/remove`, { reason_code: 'OTHER', note: 'Wrong person' });
  assert.equal(blocked.status, 409, 'the head cannot be removed while members remain');
  const rm = await w.isiboA1.client.post(`/api/residents/${kid}/remove`, { reason_code: 'RELOCATION', note: 'Moved abroad with relatives' });
  assert.equal(rm.status, 200, rm.text);
  assert.equal(rm.body.data.status, 'REMOVED');
  assert.equal(rm.body.data.removal.reason, 'RELOCATION');
  assert.equal((await q('SELECT count(*)::int n FROM ums_residents WHERE res_id = $1', [kid])).rows[0].n, 1, 'the record is preserved');
  assert.equal((await w.isiboA1.client.get('/api/residents?limit=100')).body.data.some((r) => r.id === kid), false, 'hidden from active lists');
  assert.equal((await w.isiboA1.client.get('/api/residents?status=REMOVED&limit=100')).body.data.some((r) => r.id === kid), true);
  assert.equal((await w.isiboA1.client.post(`/api/residents/${kid}/remove`, { reason_code: 'OTHER', note: 'again please' })).status, 409);
  // account control belongs to Admin
  assert.equal((await w.isiboA1.client.post(`/api/residents/${head.residentId}/account/deactivate`, { reason: 'leader trying' })).status, 403);
  const dec = await w.admin.client.post(`/api/residents/${head.residentId}/account/deactivate`, { reason: 'Account misuse confirmed' });
  assert.equal(dec.status, 200);
  assert.equal((await hc.get('/api/household')).status, 401, 'the session ends immediately');
  assert.equal((await q('SELECT count(*)::int n FROM ums_residents WHERE res_id = $1', [head.residentId])).rows[0].n, 1, 'deactivating an account never deletes the resident');
  assert.equal((await w.admin.client.post(`/api/residents/${head.residentId}/account/activate`, { reason: 'Misuse case closed' })).status, 200);
  assert.ok((await audit('RESIDENT_REMOVED_FROM_ISIBO')).length >= 1 && (await audit('RESIDENT_ACCOUNT_DEACTIVATED')).length >= 1);
});

test('relocation: request -> old Isibo Leader closes -> new Isibo Leader registers; 24 h rule; history is preserved', async () => {
  const body = h.adultBody(); const head = await h.registerHead(w.isiboA1.client, body); const hc = (await h.activate(srv, head.code, body)).client;
  const memberId = (await hc.post('/api/household/members', { first_name: 'Mia', last_name: 'Kid', gender: 'FEMALE', date_of_birth: '2012-02-02', relationship: 'CHILD' })).body.data.resident_id;
  assert.equal((await w.isiboA1.client.post('/api/relocations', { to_isibo: w.geo.isiboA2, reason: 'leader cannot request' })).status, 403);
  assert.equal((await hc.post('/api/relocations', { to_isibo: w.geo.isiboA1, reason: 'same Isibo as today' })).status, 422);
  assert.equal((await hc.post('/api/relocations', { to_isibo: 424242, reason: 'no such Isibo' })).status, 404);
  const rq = await hc.post('/api/relocations', { to_isibo: w.geo.isiboA2, reason: 'New job near the market' });
  assert.equal(rq.status, 201, rq.text);
  const id = rq.body.data.id;
  assert.equal(rq.body.data.status, 'REQUESTED');
  assert.equal((await hc.post('/api/relocations', { to_isibo: w.geo.isiboB1, reason: 'a second request' })).status, 409, 'one open request per household');
  // visibility
  assert.equal((await w.isiboA1.client.get(`/api/relocations/${id}`)).status, 200, 'current leader');
  assert.equal((await w.isiboA2.client.get(`/api/relocations/${id}`)).status, 200, 'receiving leader');
  assert.equal((await w.akagaliA.client.get(`/api/relocations/${id}`)).status, 200, 'Akagali Leader monitors movement');
  assert.equal((await w.isiboB1.client.get(`/api/relocations/${id}`)).status, 404, 'unrelated Isibo');
  assert.equal((await w.akagaliB.client.get(`/api/relocations/${id}`)).status, 404, 'unrelated Akagali');
  // review
  assert.equal((await w.isiboA2.client.post(`/api/relocations/${id}/review`, { decision: 'APPROVE' })).status, 403, 'only the CURRENT Isibo Leader reviews');
  assert.equal((await w.isiboA2.client.post(`/api/relocations/${id}/complete`, {})).status, 409, 'cannot register before closure is approved');
  assert.equal((await w.isiboA1.client.post(`/api/relocations/${id}/review`, { decision: 'REJECT' })).status, 422, 'rejection needs a note');
  const rev = await w.isiboA1.client.post(`/api/relocations/${id}/review`, { decision: 'APPROVE', note: 'Documents checked' });
  assert.equal(rev.status, 200, rev.text);
  assert.equal(rev.body.data.status, 'CLOSURE_APPROVED');
  assert.equal(rev.body.data.target_hours, 24);
  assert.equal(rev.body.data.overdue, false);
  assert.equal((await q('SELECT hh_status FROM ums_households WHERE hh_id = $1', [head.householdId])).rows[0].hh_status, 'IN_TRANSFER');
  assert.equal((await w.isiboA1.client.post(`/api/residents/${memberId}/remove`, { reason_code: 'OTHER', note: 'during transfer' })).status, 409, 'no changes while in transfer');
  assert.equal((await hc.post('/api/household/members', h.adultBody())).status, 409);
  assert.equal((await w.isiboA1.client.post(`/api/relocations/${id}/review`, { decision: 'APPROVE' })).status, 409);
  // late completion needs an explanation
  await q(`UPDATE ums_relocation_requests SET rl_closed_at = now() - interval '30 hours' WHERE rl_id = $1`, [id]);
  const overdue = await w.isiboA2.client.get('/api/relocations?overdue=true');
  assert.ok(overdue.body.data.some((r) => r.id === id && r.overdue), 'overdue transfers can be listed');
  const late = await w.isiboA2.client.post(`/api/relocations/${id}/complete`, {});
  assert.equal(late.status, 422);
  assert.ok(late.body.error.details.delay_explanation);
  assert.equal((await w.isiboA1.client.post(`/api/relocations/${id}/complete`, { delay_explanation: 'old leader trying to complete' })).status, 403);
  const done = await w.isiboA2.client.post(`/api/relocations/${id}/complete`, { delay_explanation: 'The family only arrived two days later', house_number: 'N-7' });
  assert.equal(done.status, 200, done.text);
  assert.equal(done.body.data.status, 'COMPLETED');
  assert.equal(done.body.data.delay_explanation, 'The family only arrived two days later');
  // result and history
  const hhNow = (await w.isiboA2.client.get(`/api/households/${head.householdId}`)).body.data;
  assert.equal(hhNow.isibo.code, w.geo.isiboA2);
  assert.equal(hhNow.status, 'ACTIVE');
  assert.equal(hhNow.members.length, 2, 'residents and accounts are untouched');
  assert.equal(hhNow.registrations.length, 2);
  assert.ok(hhNow.registrations[0].ended_at && hhNow.registrations[0].end_reason === 'RELOCATION' && hhNow.registrations[0].isibo.code === w.geo.isiboA1, 'the old registration is kept as history');
  assert.equal((await w.isiboA1.client.get(`/api/households/${head.householdId}`)).status, 404, 'the old leader no longer sees the household');
  assert.equal((await hc.get('/api/household')).status, 200, 'the account keeps working');
  const log = (await audit('RELOCATION_COMPLETED')).at(-1);
  assert.equal(log.audit_new.late, true);
  assert.equal(log.audit_reason, 'The family only arrived two days later');
  // a timely transfer needs no explanation; rejection and cancellation
  const b2 = h.adultBody(); const h2 = await h.registerHead(w.isiboA1.client, b2); const c2 = (await h.activate(srv, h2.code, b2)).client;
  const r2 = (await c2.post('/api/relocations', { to_isibo: w.geo.isiboB1, reason: 'Moving to the next Akagali' })).body.data.id;
  assert.equal((await w.isiboA1.client.post(`/api/relocations/${r2}/review`, { decision: 'REJECT', note: 'Incomplete documents' })).body.data.status, 'REJECTED');
  const r3 = (await c2.post('/api/relocations', { to_isibo: w.geo.isiboB1, reason: 'Trying again with documents' })).body.data.id;
  assert.equal((await c2.post(`/api/relocations/${r3}/cancel`)).body.data.status, 'CANCELLED');
  const r4 = (await c2.post('/api/relocations', { to_isibo: w.geo.isiboB1, reason: 'Final attempt to move' })).body.data.id;
  await w.isiboA1.client.post(`/api/relocations/${r4}/review`, { decision: 'APPROVE' });
  assert.equal((await w.isiboB1.client.post(`/api/relocations/${r4}/complete`, {})).status, 200, 'within 24 hours: no explanation required');
  assert.equal((await w.akagaliA.client.get(`/api/relocations?status=COMPLETED&limit=100`)).body.data.length >= 1, true);
});

test('attachments: validated private uploads, authorised downloads only, nothing is deleted', async () => {
  const body = h.adultBody(); const head = await h.registerHead(w.isiboA1.client, body); const hc = (await h.activate(srv, head.code, body)).client;
  const id = (await hc.post('/api/relocations', { to_isibo: w.geo.isiboA2, reason: 'Moving, documents attached' })).body.data.id;
  const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(200, 'x')]);
  const up = await hc.upload('/api/attachments', { owner_type: 'RELOCATION', owner_id: id }, { buffer: pdf, name: '../../evil name.pdf', type: 'application/pdf' });
  assert.equal(up.status, 201, up.text);
  assert.equal(up.body.data.name, 'evil name.pdf', 'path components are stripped');
  const files = (await q('SELECT att_stored_name, att_sha256 FROM ums_attachments WHERE att_id = $1', [up.body.data.id])).rows[0];
  assert.match(files.att_stored_name, /^[0-9a-f]{32}\.pdf$/, 'stored under a random name');
  const bad = (f, t) => hc.upload('/api/attachments', { owner_type: 'RELOCATION', owner_id: id }, { buffer: f, name: 'x', type: t });
  assert.equal((await bad(Buffer.from('<?php echo 1;'), 'application/x-php')).status, 422, 'type not allowed');
  assert.equal((await bad(Buffer.from('not really a pdf at all'), 'application/pdf')).status, 422, 'content must match the declared type');
  assert.equal((await bad(Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(5 * 1024 * 1024 + 10)]), 'application/pdf')).status, 413, 'size limit');
  assert.equal((await hc.upload('/api/attachments', { owner_type: 'RELOCATION', owner_id: id }, null)).status, 422, 'a file is required');
  assert.equal((await hc.upload('/api/attachments', { owner_type: 'NOPE', owner_id: id }, { buffer: pdf, name: 'a.pdf', type: 'application/pdf' })).status, 404);
  assert.equal((await srv.newClient().upload('/api/attachments', { owner_type: 'RELOCATION', owner_id: id }, { buffer: pdf, name: 'a.pdf', type: 'application/pdf' })).status, 401);
  assert.equal((await w.isiboA1.client.upload('/api/attachments', { owner_type: 'RELOCATION', owner_id: id }, { buffer: pdf, name: 'a.pdf', type: 'application/pdf' })).status, 404, 'leaders cannot add documents to a resident\'s request');
  // downloads
  const dl = await w.isiboA1.client.download(`/api/attachments/${up.body.data.id}`);
  assert.equal(dl.status, 200);
  assert.deepEqual(dl.buffer, pdf);
  assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
  assert.match(dl.headers.get('content-disposition'), /^attachment/);
  assert.equal((await w.isiboB1.client.download(`/api/attachments/${up.body.data.id}`)).status, 404, 'unrelated leader');
  assert.equal((await w.isiboA1.client.get(`/api/attachments?owner_type=RELOCATION&owner_id=${id}`)).body.data.length, 1);
  assert.equal((await w.isiboB1.client.get(`/api/attachments?owner_type=RELOCATION&owner_id=${id}`)).status, 404);
  assert.equal((await hc.call('DELETE', `/api/attachments/${up.body.data.id}`, {})).status, 404, 'no delete endpoint');
  await w.isiboA1.client.post(`/api/relocations/${id}/review`, { decision: 'APPROVE' });
  assert.equal((await hc.upload('/api/attachments', { owner_type: 'RELOCATION', owner_id: id }, { buffer: pdf, name: 'late.pdf', type: 'application/pdf' })).status, 404, 'documents are frozen once the request is reviewed');
});

test('settings: Senior Admin changes configurable rules with a reason; validation and audit', async () => {
  assert.equal((await w.admin.client.get('/api/settings')).status, 200);
  const keys = (await w.admin.client.get('/api/settings')).body.data.map((s) => s.key);
  assert.deepEqual(keys.sort(), ['adult_age_years', 'invitation_max_failed_attempts', 'invitation_valid_hours', 'relocation_completion_hours']);
  assert.equal((await w.admin.client.patch('/api/settings/adult_age_years', { value: 16, reason: 'Admin cannot' })).status, 403);
  assert.equal((await w.isiboA1.client.get('/api/settings')).status, 403);
  assert.equal((await w.senior.patch('/api/settings/adult_age_years', { value: 0, reason: 'invalid value' })).status, 422);
  assert.equal((await w.senior.patch('/api/settings/adult_age_years', { value: 18 })).status, 422, 'reason required');
  assert.equal((await w.senior.patch('/api/settings/unknown_key', { value: 1, reason: 'unknown setting' })).status, 404);
  assert.equal((await w.senior.patch('/api/settings/relocation_completion_hours', { value: 48, reason: 'Community decision' })).status, 200);
  const log = (await audit('SETTING_CHANGED')).at(-1);
  assert.deepEqual([log.audit_old.value, log.audit_new.value], [24, 48]);
  await w.senior.patch('/api/settings/relocation_completion_hours', { value: 24, reason: 'Restore the default' });
});
