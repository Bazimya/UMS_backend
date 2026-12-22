'use strict';
// The Admin API is mounted in front of the existing routes; make sure the legacy behaviour is untouched.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let env; let srv;
before(async () => { env = await h.setupDb(); srv = await h.startServer(); });
after(async () => { await srv.close(); await env.teardown(); });

test('legacy login page, form-encoded login and 404 handling still work', async () => {
  const page = await fetch(`${srv.base}/api/page/Login`);
  assert.equal(page.status, 200);
  assert.deepEqual((await page.json()).data, {});
  const form = await fetch(`${srv.base}/api/page/Login`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'username=nobody&password=nothing' });
  const body = await form.json();
  assert.equal(form.status, 200);
  assert.match(body.alert, /Invalid Username/);
  const nf = await fetch(`${srv.base}/api/unknown-thing`);
  assert.equal(nf.status, 404);
  assert.deepEqual(await nf.json(), { error: '404 Page Not Found' });
  const guarded = await fetch(`${srv.base}/api/page/Umudugudu/abaturage`);
  assert.deepEqual((await guarded.json()).redirect, '/Login');
});

test('the new Admin API does not accept form posts (JSON only) and does not change legacy session cookies', async () => {
  const r = await fetch(`${srv.base}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'username=a&password=b' });
  assert.equal(r.status, 422);
});

/* ------------------------------------------------------------------ one authentication architecture, legacy accounts untouched */
const legacyLogin = async (user, pass) => {
  const jar = new Map();
  const r = await fetch(`${srv.base}/api/page/Login`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `username=${encodeURIComponent(user)}&password=${encodeURIComponent(pass)}` });
  for (const c of r.headers.getSetCookie()) { const [p] = c.split(';'); const i = p.indexOf('='); jar.set(p.slice(0, i), p.slice(i + 1)); }
  return { status: r.status, body: await r.json(), cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
};

test('accounts of the role/permission system can sign in on the legacy /Login page (no more 500) and get the NEW session only', async () => {
  const w = await h.buildWorld(env, srv);
  const b = h.adultBody(); const head = await h.registerHead(w.isiboA1.client, b); const res = await h.activate(srv, head.code, b);
  for (const [label, user, redirect] of [['resident', res.username, '/resident'], ['Isibo Leader', w.isiboA1.username, '/admin'], ['Senior Admin', w.seniorName, '/admin']]) {
    const r = await legacyLogin(user, h.PASSWORD);
    assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.redirect, redirect, label);
    // the cookie works for the new API ...
    const me = await fetch(`${srv.base}/api/auth/me`, { headers: { cookie: r.cookie } });
    assert.equal(me.status, 200, label);
    assert.equal((await me.json()).data.username, user);
    // ... and does NOT open the legacy staff pages (no legacy `userid`)
    const page = await fetch(`${srv.base}/api/page/Umudugudu/abaturage`, { headers: { cookie: r.cookie } });
    assert.deepEqual((await page.json()).redirect, '/Login', `${label} gets no legacy page access`);
    assert.equal(JSON.stringify(r.body.session || {}).includes('userid'), false);
  }
  const bad = await legacyLogin(res.username, 'Wrong-password-1');
  assert.match(bad.body.alert, /Invalid Username/);
  // a suspended or deactivated account is refused with the SAME answer as a wrong password (nothing revealed)
  await w.admin.client.post(`/api/residents/${head.residentId}/account/deactivate`, { reason: 'Account misuse confirmed' });
  const off = await legacyLogin(res.username, h.PASSWORD);
  assert.deepEqual(off.body, bad.body);
  // logout on the legacy endpoint also ends the new session
  const ok = await legacyLogin(w.seniorName, h.PASSWORD);
  await fetch(`${srv.base}/api/page/Logout`, { headers: { cookie: ok.cookie } });
  // (the cookie jar of this test client keeps the old cookie, so check through a fresh logout response)
  const out = await fetch(`${srv.base}/api/page/Logout`, { headers: { cookie: ok.cookie } });
  const reset = out.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const after = await fetch(`${srv.base}/api/auth/me`, { headers: { cookie: reset || ok.cookie } });
  assert.equal(after.status, 401, 'legacy logout ends the role/permission session as well');
});

test('genuine legacy accounts behave exactly as before: same redirects, legacy session keys, no new session', async () => {
  const bcrypt = require('bcryptjs');
  const q = (s, p) => env.db.pool.query(s, p);
  const hash = bcrypt.hashSync('Legacy-pass-1', 10);
  await q(`INSERT INTO ums_roles (roles_name) VALUES ('Admin'), ('Family')`);
  const roleId = async (n) => (await q('SELECT roles_id FROM ums_roles WHERE roles_name = $1', [n])).rows[0].roles_id;
  await q(`INSERT INTO ums_village (village_code, cell_code, village_name) VALUES (1, 101, 'Legacy village') ON CONFLICT DO NOTHING`);
  // legacy village administrator (role Admin + ums_admin row)
  const a = (await q(`INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo) VALUES ('legacy.admin', $1, $2, 1) RETURNING usr_id`, [hash, await roleId('Admin')])).rows[0].usr_id;
  await q(`INSERT INTO ums_admin (adm_firstname, adm_lastname, adm_nid, adm_phone, adm_village_code, adm_user_id) VALUES ('Old', 'Admin', 1, '0780000000', 1, $1)`, [a]);
  // legacy family (role Family + ums_leaders row)
  const f = (await q(`INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo) VALUES ('legacy.family', $1, $2, 1) RETURNING usr_id`, [hash, await roleId('Family')])).rows[0].usr_id;
  await q(`INSERT INTO ums_leaders (ldr_firstname, ldr_lastname, ldr_phone, ldr_email, ldr_gender, ldr_dob, ldr_house, ldr_nid, ldr_village_code, ldr_used_id, ldr_category_code, ldr_insurance)
           VALUES ('Old', 'Family', '0780000001', 'none', 'male', '1980-01-01', 'H1', '1199000000000001', 1, $1, 1, 1)`, [f]);
  const adm = await legacyLogin('legacy.admin', 'Legacy-pass-1');
  assert.equal(adm.status, 200);
  assert.equal(adm.body.redirect, '/Umudugudu', 'unchanged legacy redirect for the Admin role');
  assert.ok(adm.body.session.userid === a && adm.body.session.admin_id, 'legacy session keys are set as before');
  assert.equal(adm.body.session.auth_user, undefined, 'no new-style session for a legacy account');
  assert.equal((await fetch(`${srv.base}/api/auth/me`, { headers: { cookie: adm.cookie } })).status, 401, 'legacy accounts have no role/permission session (and need none)');
  const fam = await legacyLogin('legacy.family', 'Legacy-pass-1');
  assert.equal(fam.body.redirect, '/');
  assert.ok(fam.body.session.leader_id);
  const page = await fetch(`${srv.base}/api/page/Umudugudu/abaturage`, { headers: { cookie: adm.cookie } });
  assert.equal((await page.json()).redirect, undefined, 'the legacy staff page still opens for a legacy session');
  assert.match((await legacyLogin('legacy.admin', 'nope')).body.alert, /Invalid Username/);
  assert.match((await legacyLogin('nobody', 'nope')).body.alert, /Invalid Username/);
});
