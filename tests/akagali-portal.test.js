'use strict';
// Akagali Leader portal: aggregated read-only view of one Akagali, Komite Nyobozi (add Umudugudu Leader with an activation code),
// notifications, and strict jurisdiction. Uses the legacy registry (ums_leaders / ums_members) that the Umudugudu portal reads.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let env; let srv; let w;
const q = async (sql, p) => (await env.db.pool.query(sql, p)).rows;
const HDR = { 'x-ums-client': '1' };

before(async () => {
  env = await h.setupDb(); srv = await h.startServer(); w = await h.buildWorld(env, srv);
  // legacy registry: a household in each Akagali (cell A -> village 1001, cell B -> village 1002)
  await q(`INSERT INTO ums_category (cat_cotegory_code, cat_category_name) VALUES (1, 'Icyiciro 1')`);
  await q(`INSERT INTO ums_ubwishingizi (ubw_id, ubw_name) VALUES (1, 'RAMA')`);
  const hash = require('bcryptjs').hashSync('Family-pass-1', 4);
  const mk = async (isibo, village, house, nid, extra) => {
    const u = (await q(`INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo) VALUES ($1, $2, (SELECT roles_id FROM ums_roles WHERE roles_name = 'Family'), $3) RETURNING usr_id`,
      [`fam${house}`, hash, isibo]))[0].usr_id;
    const l = (await q(`INSERT INTO ums_leaders (ldr_firstname, ldr_lastname, ldr_phone, ldr_email, ldr_gender, ldr_dob, ldr_house, ldr_nid, ldr_village_code, ldr_used_id, ldr_category_code, ldr_insurance)
      VALUES ($1, 'Head', '0788111222', 'none', 'male', '1980-01-01', $2, $3, $4, $5, 1, 1) RETURNING ldr_leader_id`, [`Head${house}`, house, nid, village, u]))[0].ldr_leader_id;
    await q(`INSERT INTO ums_members (mbr_firstname, mbr_lastname, mbr_phone, mbr_nid, mbr_email, mbr_dob, mbr_relationship, mbr_gender, mbr_leader_id, mbr_insurance)
      VALUES ($1, 'Head', '0788111222', $2, 'none', '1980-01-01', 'head', 'male', $3, 1), ($4, 'Spouse', '0788333444', NULL, 'none', '1984-05-05', 'spouse', 'female', $3, 1),
             ($5, 'Child', '0', NULL, 'none', '2015-02-02', 'child', 'male', $3, 1)`, [`Head${house}`, nid, l, `Wife${house}`, `Kid${house}`]);
    await q(`INSERT INTO ums_umuganda (umg_title, umg_description, umg_date, umg_participant, umg_agaciro, umg_abagore, umg_abagabo, umg_urubyiruko, umg_village, umg_amafoto)
      VALUES ($1, 'd', '2026-01-10', '25', '1000', '10', '10', '5', $2, '1')`, [`Umuganda ${house}`, village]);
    await q(`INSERT INTO ums_ibikorwa_doc (ibi_name, ibi_village, ibi_contact, ibi_desc, ibi_category, ibi_owner) VALUES ($1, $2, '0788', 'x', 'amashuri', 'o')`, [`School ${house}`, village]);
    await q(`INSERT INTO ums_igiceri (igiceri_leader_id, igiceri_transaction_id, igiceri_year, igiceri_pay_month, igiceri_months, igiceri_date) VALUES ($1, 'T1', $2, 2, 'January,February', '1')`, [l, new Date().getFullYear()]);
    return { userId: u, leaderId: l, ...extra };
  };
  w.hhA = await mk(5001, 1001, 'A-1', '1199000000000001', {});
  w.hhB = await mk(5003, 1002, 'B-1', '1199000000000002', {});
});
after(async () => { await srv.close(); await env.teardown(); });

const legacyLogin = async (user, pass) => {
  const jar = new Map();
  const r = await fetch(`${srv.base}/api/page/Login`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `username=${encodeURIComponent(user)}&password=${encodeURIComponent(pass)}` });
  for (const c of r.headers.getSetCookie()) { const [p] = c.split(';'); const i = p.indexOf('='); jar.set(p.slice(0, i), p.slice(i + 1)); }
  return { body: await r.json(), cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
};
const v1 = (cookie, method, path, body) => fetch(`${srv.base}/api/v1${path}`, { method, headers: { cookie, 'content-type': 'application/json', ...HDR }, body: body ? JSON.stringify(body) : undefined })
  .then(async (r) => ({ status: r.status, body: await r.json() }));
const leaderBody = (over = {}) => ({ village_code: 1001, firstname: 'Mugisha', lastname: 'Jean', nid: '1198000000000777', phone: '0788555666', username: h.uniq('umu'), ...over });

test('only an Akagali Leader may use the portal API; anonymous callers and other roles are refused', async () => {
  const anon = srv.newClient();
  assert.equal((await anon.get('/api/akagali/dashboard')).status, 401);
  for (const who of [w.senior, w.admin.client, w.isiboA1.client]) assert.equal((await who.get('/api/akagali/dashboard')).status, 403, 'not an Akagali Leader');
  assert.equal((await w.akagaliA.client.get('/api/akagali/dashboard')).status, 200);
});

test('the dashboard aggregates only the leader\'s own Akagali, and can be filtered by Umudugudu', async () => {
  const a = (await w.akagaliA.client.get('/api/akagali/dashboard')).body.data;
  assert.equal(a.totals.umudugudu, 1); assert.equal(a.totals.households, 1); assert.equal(a.totals.residents, 3);
  assert.deepEqual(a.population, { male: 2, female: 1, children: 1, adults: 2, elderly: 0 });
  assert.equal(a.registration.with_national_id, 1); assert.equal(a.registration.adults_without_id, 1);
  assert.equal(a.activities.umuganda_records, 1); assert.equal(a.activities.umuganda_participants, 25);
  assert.equal(a.contributions.totals_households_paid.igiceri, 1);
  assert.deepEqual(a.villages.map((x) => x.code), [1001], 'the filter list never offers another Akagali');
  assert.ok(a.pending.some((p) => p.code === 'no_leader'), 'a village without a leader is flagged as pending');
  const b = (await w.akagaliB.client.get('/api/akagali/dashboard')).body.data;
  assert.equal(b.totals.households, 1); assert.deepEqual(b.villages.map((x) => x.code), [1002]);
  assert.equal((await w.akagaliA.client.get('/api/akagali/dashboard?village=1001')).status, 200);
  assert.equal((await w.akagaliA.client.get('/api/akagali/dashboard?village=1002')).status, 404, 'a village of another Akagali');
});

test('Umudugudu units, households and residents: own Akagali only, read-only, National IDs masked, no private contact data', async () => {
  const A = w.akagaliA.client;
  const vs = (await A.get('/api/akagali/villages')).body.data;
  assert.deepEqual(vs.map((x) => x.village_code), [1001]);
  assert.equal((await A.get('/api/akagali/villages/1001')).status, 200);
  assert.equal((await A.get('/api/akagali/villages/1002')).status, 404);
  const hh = (await A.get('/api/akagali/households')).body;
  assert.equal(hh.pagination.total, 1);
  assert.equal((await A.get(`/api/akagali/households/${w.hhA.leaderId}`)).status, 200);
  assert.equal((await A.get(`/api/akagali/households/${w.hhB.leaderId}`)).status, 404, 'a household of another Akagali');
  const detail = (await A.get(`/api/akagali/households/${w.hhA.leaderId}`)).body.data;
  assert.equal(detail.members.length, 3);
  assert.equal(detail.members[0].national_id, '************0001', 'masked');
  const text = JSON.stringify([hh, detail, (await A.get('/api/akagali/residents')).body]);
  assert.ok(!text.includes('1199000000000001'), 'no full National ID');
  assert.ok(!/0788111222|0788333444|dob|1980-01-01/.test(text), 'no phone numbers or dates of birth of residents');
  assert.equal((await A.get('/api/akagali/residents?village=1002')).body.pagination.total, 0, 'filtering by a foreign village returns nothing');
  assert.equal((await A.get('/api/akagali/residents?id_status=missing')).body.pagination.total, 1);
  for (const [m, url] of [['post', '/api/akagali/residents'], ['patch', `/api/akagali/households/${w.hhA.leaderId}`], ['put', `/api/akagali/households/${w.hhA.leaderId}`]]) {
    assert.ok([404, 405].includes((await A[m](url, { firstname: 'Hacked' })).status), `${m} ${url} must not exist`);
  }
  assert.equal((await q('SELECT ldr_firstname FROM ums_leaders WHERE ldr_leader_id = $1', [w.hhA.leaderId]))[0].ldr_firstname, 'HeadA-1', 'record untouched');
});

test('activities, infrastructure, contributions and reports are scoped to the own Akagali', async () => {
  const A = w.akagaliA.client;
  assert.deepEqual((await A.get('/api/akagali/activities')).body.data.umuganda.map((u) => u.title), ['Umuganda A-1']);
  assert.deepEqual((await A.get('/api/akagali/infrastructure')).body.data.items.map((i) => i.name), ['School A-1']);
  const c = (await A.get('/api/akagali/contributions')).body.data;
  assert.deepEqual(c.by_village.map((x) => x.village_code), [1001]); assert.equal(c.by_village[0].igiceri.households_paid, 1);
  assert.equal((await A.get('/api/akagali/contributions?village=1002')).status, 404);
  const rep = (await A.get('/api/akagali/reports/villages')).body.data;
  assert.deepEqual(rep.map((r) => r.umudugudu), ['Village A1']);
  const csv = await A.download('/api/akagali/reports/villages?format=csv');
  assert.equal(csv.status, 200); assert.ok(csv.buffer.toString().includes('Village A1')); assert.ok(!csv.buffer.toString().includes('Village B1'));
  assert.equal((await A.get('/api/relocations')).status, 200, 'relocations reuse the existing community API');
});

test('Komite Nyobozi: an Akagali Leader adds an Umudugudu Leader with an activation code (never a password); the leader signs in to /Umudugudu', async () => {
  const A = w.akagaliA.client;
  const before = (await A.get('/api/akagali/komite')).body.data;
  assert.deepEqual(before.map((k) => [k.village_code, k.has_leader]), [[1001, false]]);

  const body = leaderBody();
  const r = await A.post('/api/akagali/komite/leaders', body);
  assert.equal(r.status, 201, r.text);
  assert.match(r.body.data.activation.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.ok(!/password/i.test(Object.keys(r.body.data).join(',')), 'the response carries no password');
  const code = r.body.data.activation.code;

  // nobody knows a password yet: the phone number, the National ID and the code itself do not log in
  for (const guess of [body.phone, body.nid, code, body.username]) assert.match((await legacyLogin(body.username, guess)).body.alert, /Invalid/);
  assert.equal((await q('SELECT usr_status FROM ums_users WHERE usr_username = $1', [body.username]))[0].usr_status, 'active');
  const stored = (await q('SELECT code_hash FROM ums_password_resets pr JOIN ums_users u ON u.usr_id = pr.user_id WHERE u.usr_username = $1', [body.username]))[0].code_hash;
  assert.ok(stored && !stored.includes(code.replace('-', '')), 'the code is stored hashed');

  // the leader activates with the code and chooses their own password (the existing public reset flow)
  const done = await fetch(`${srv.base}/api/v1/public/password-reset/complete`, { method: 'POST', headers: { 'content-type': 'application/json', ...HDR },
    body: JSON.stringify({ username: body.username, code, new_password: 'My-own-passw0rd', confirm_password: 'My-own-passw0rd' }) });
  assert.equal(done.status, 201);
  assert.equal((await fetch(`${srv.base}/api/v1/public/password-reset/complete`, { method: 'POST', headers: { 'content-type': 'application/json', ...HDR },
    body: JSON.stringify({ username: body.username, code, new_password: 'Another-passw0rd', confirm_password: 'Another-passw0rd' }) })).status, 400, 'a code works once');
  const login = await legacyLogin(body.username, 'My-own-passw0rd');
  assert.equal(login.body.redirect, '/Umudugudu');
  assert.equal(login.body.session.umudugudu, 1001, 'assigned to the right Umudugudu');
  const page = await fetch(`${srv.base}/api/page/Umudugudu/abaturage`, { headers: { cookie: login.cookie } });
  assert.equal((await page.json()).redirect, undefined, 'their own /Umudugudu portal opens');

  // records exist exactly once and in the right place
  assert.equal((await q(`SELECT count(*)::int n FROM ums_admin WHERE adm_nid = $1`, [body.nid]))[0].n, 1);
  const asg = (await q(`SELECT position, status, source, verified_at FROM ums_leadership_assignments la JOIN ums_users u ON u.usr_id = la.user_id WHERE u.usr_username = $1`, [body.username]))[0];
  assert.deepEqual([asg.position, asg.status, asg.source, asg.verified_at], ['Admin', 'active', 'appointment', null]);

  // the page now shows the leader, with the right status
  const after = (await A.get('/api/akagali/komite')).body.data[0];
  assert.equal(after.has_leader, true);
  assert.equal(after.members[0].name, 'Mugisha Jean'); assert.equal(after.members[0].verified, false);
  assert.equal(after.members[0].signed_in_before, true);

  // notifications: the new leader sees theirs (legacy session); the Akagali Leader sees the event; the other Akagali sees nothing
  const mine = await v1(login.cookie, 'GET', '/notifications');
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.body.data.data.map((n) => n.type), ['welcome']);
  const akA = (await A.get('/api/akagali/notifications')).body;
  assert.ok(akA.data.some((n) => n.type === 'leader_added' && n.village_code === 1001));
  assert.equal((await w.akagaliB.client.get('/api/akagali/notifications')).body.data.length, 0);
  // the new leader cannot read another user's notifications or use the Akagali API
  assert.equal((await v1(login.cookie, 'POST', `/notifications/${akA.data[0].id}/read`)).status, 404);
  assert.equal((await fetch(`${srv.base}/api/akagali/dashboard`, { headers: { cookie: login.cookie } })).status, 401);
  assert.deepEqual((await w.akagaliB.client.post(`/api/akagali/notifications/${akA.data[0].id}/read`)).status, 422);
  assert.equal((await A.post(`/api/akagali/notifications/${akA.data[0].id}/read`)).status, 200);
  assert.equal((await A.get('/api/akagali/notifications?unread=true')).body.data.every((n) => n.id !== akA.data[0].id), true);
  assert.equal((await q(`SELECT count(*)::int n FROM ums_audit_logs WHERE audit_action = 'UMUDUGUDU_LEADER_ADDED'`))[0].n, 1);
});

test('a second leader, a taken username or a duplicate National ID are refused; nothing is half-created', async () => {
  const A = w.akagaliA.client;
  const users = (await q('SELECT count(*)::int n FROM ums_users'))[0].n;
  assert.equal((await A.post('/api/akagali/komite/leaders', leaderBody({ nid: '1198000000000888' }))).status, 409, 'the village already has a leader');
  assert.equal((await q('SELECT count(*)::int n FROM ums_users'))[0].n, users, 'rolled back');
  const bad = await A.post('/api/akagali/komite/leaders', leaderBody({ nid: '12', phone: 'abc' }));
  assert.equal(bad.status, 422); assert.ok(bad.body.error.details.nid && bad.body.error.details.phone);
});

test('an Akagali Leader cannot add or manage leaders outside their own Akagali; other roles cannot add leaders', async () => {
  const A = w.akagaliA.client; const B = w.akagaliB.client;
  const users = (await q('SELECT count(*)::int n FROM ums_users'))[0].n;
  assert.equal((await A.post('/api/akagali/komite/leaders', leaderBody({ village_code: 1002 }))).status, 403);
  assert.equal((await A.post('/api/akagali/komite/leaders', leaderBody({ village_code: 999999 }))).status, 404);
  assert.equal((await q('SELECT count(*)::int n FROM ums_users'))[0].n, users);
  for (const who of [w.senior, w.admin.client, w.isiboA1.client]) assert.equal((await who.post('/api/akagali/komite/leaders', leaderBody({ village_code: 1002 }))).status, 403);
  const rowB = (await q(`SELECT la.assignment_id FROM ums_leadership_assignments la JOIN ums_users u ON u.usr_id = la.user_id WHERE u.usr_username LIKE 'umu%'`))[0].assignment_id;
  assert.equal((await B.post(`/api/akagali/komite/leaders/${rowB}/end`, { reason: 'not my Akagali' })).status, 404, 'cannot touch a leader of another Akagali');
  assert.equal((await B.post(`/api/akagali/komite/leaders/${rowB}/activation`)).status, 404);
  assert.equal((await B.post('/api/akagali/komite/leaders', leaderBody({ village_code: 1002, nid: '1198000000000555' }))).status, 201, 'B can add to its own village');
});

test('end a term, then the position can be filled again; a leader who never signed in can get a new code', async () => {
  const A = w.akagaliA.client;
  const row = (await q(`SELECT la.assignment_id, la.user_id, u.usr_username FROM ums_leadership_assignments la JOIN ums_users u ON u.usr_id = la.user_id
                         JOIN ums_admin_units au ON au.unit_id = la.unit_id WHERE au.code = 1001 AND la.position = 'Admin' AND la.status = 'active'`))[0];
  assert.equal((await A.post(`/api/akagali/komite/leaders/${row.assignment_id}/activation`)).status, 409, 'already signed in');
  assert.equal((await A.post(`/api/akagali/komite/leaders/${row.assignment_id}/end`, { reason: 'x' })).status, 422, 'a reason is required');
  assert.equal((await A.post(`/api/akagali/komite/leaders/${row.assignment_id}/end`, { reason: 'Moved to another Akagali' })).status, 200);
  assert.equal((await q('SELECT usr_status FROM ums_users WHERE usr_id = $1', [row.user_id]))[0].usr_status, 'deactivated');
  assert.match((await legacyLogin(row.usr_username, 'My-own-passw0rd')).body.alert, /not active|Invalid/, 'the old leader can no longer sign in');
  const again = await A.post('/api/akagali/komite/leaders', leaderBody({ nid: '1198000000000999' }));
  assert.equal(again.status, 201, again.text);
  const asg = again.body.data.assignment_id;
  const re = await A.post(`/api/akagali/komite/leaders/${asg}/activation`);
  assert.equal(re.status, 200); assert.notEqual(re.body.data.activation.code, again.body.data.activation.code);
  const old = await fetch(`${srv.base}/api/v1/public/password-reset/complete`, { method: 'POST', headers: { 'content-type': 'application/json', ...HDR },
    body: JSON.stringify({ username: again.body.data.username, code: again.body.data.activation.code, new_password: 'Zzzzzzzz1', confirm_password: 'Zzzzzzzz1' }) });
  assert.equal(old.status, 400, 'the replaced code no longer works');
});

test('correction referral: household data is never edited; the request goes to the Umudugudu Leader and is audited; other Akagali is refused', async () => {
  const A = w.akagaliA.client;
  assert.equal((await A.post(`/api/akagali/households/${w.hhA.leaderId}/corrections`, { message: 'Spouse date of birth looks wrong' })).status, 201);
  const note = (await q(`SELECT n.* FROM ums_notifications n WHERE n.ntf_type = 'correction_request'`));
  assert.equal(note.length, 1); assert.equal(note[0].ntf_village_code, 1001);
  assert.equal((await q('SELECT count(*)::int n FROM ums_audit_logs WHERE audit_action = $1', ['CORRECTION_REFERRED']))[0].n, 1);
  assert.equal((await A.post(`/api/akagali/households/${w.hhB.leaderId}/corrections`, { message: 'Not my household' })).status, 404);
  assert.equal((await A.post(`/api/akagali/households/${w.hhA.leaderId}/corrections`, { message: 'x' })).status, 422);
});

test('an Akagali Leader signs in on the normal login page and is sent to /akagali; other staff still go to /admin', async () => {
  const a = await legacyLogin(w.akagaliA.username, h.PASSWORD);
  assert.equal(a.body.redirect, '/akagali');
  assert.equal((await legacyLogin(w.admin.username, h.PASSWORD)).body.redirect, '/admin');
});

test('legacy accounts keep their own access and are not given the Akagali portal', async () => {
  const fam = await legacyLogin('famA-1', 'Family-pass-1');
  assert.equal(fam.body.redirect, '/', 'legacy Family accounts are untouched');
  const umu = (await q(`SELECT u.usr_username FROM ums_users u JOIN ums_leadership_assignments la ON la.user_id = u.usr_id JOIN ums_admin_units au ON au.unit_id = la.unit_id
                         WHERE au.code = 1001 AND la.status = 'active' AND la.position = 'Admin'`))[0];
  assert.ok(umu, 'an active Umudugudu Leader exists from the previous tests');
  assert.equal((await fetch(`${srv.base}/api/akagali/villages`, { headers: { cookie: fam.cookie } })).status, 401, 'legacy sessions are not Akagali sessions');
});
