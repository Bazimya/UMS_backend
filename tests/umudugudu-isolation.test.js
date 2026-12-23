'use strict';
// An Umudugudu Leader (created through "Ongeramo umuyobozi") may only see and change data of THEIR OWN Umudugudu.
// Three villages: 1001 and 1003 in the SAME Akagali (cell 101), 1002 in another Akagali. Every page of the /Umudugudu portal and the
// /api/v1 endpoints are requested as each leader, and the responses must never contain a marker that belongs to another village.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let env; let srv; let w;
const q = async (sql, p) => (await env.db.pool.query(sql, p)).rows;
const HDR = { 'x-ums-client': '1' };
const VILLAGES = [1001, 1003, 1002];
const mk = (v) => `MK${v}`;
const L = {};            // village -> { cookie, userId, admId, hh, notice }

const form = (cookie, path, body) => fetch(`${srv.base}/api${path}`, { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() });
const page = async (cookie, path) => (await fetch(`${srv.base}/api/page/${path}`, { headers: { cookie } })).text();
const v1 = async (cookie, path) => (await fetch(`${srv.base}/api/v1${path}`, { headers: { cookie, ...HDR } })).text();
const login = async (user, pass) => {
  const r = await fetch(`${srv.base}/api/page/Login`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: user, password: pass }).toString() });
  const jar = new Map();
  for (const c of r.headers.getSetCookie()) { const [p] = c.split(';'); const i = p.indexOf('='); jar.set(p.slice(0, i), p.slice(i + 1)); }
  return { body: await r.json(), cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
};

before(async () => {
  env = await h.setupDb(); srv = await h.startServer(); w = await h.buildWorld(env, srv);
  await q(`INSERT INTO ums_village (village_code, cell_code, village_name) VALUES (1003, 101, 'Village A3')`);
  await q(`INSERT INTO ums_isibo (isibo_code, isibo_village_code, isibo_name) VALUES (5004, 1003, 'Isibo A3')`);
  await q(`INSERT INTO ums_category (cat_cotegory_code, cat_category_name) VALUES (1, 'Icyiciro 1')`);
  await q(`INSERT INTO ums_ubwishingizi (ubw_id, ubw_name) VALUES (1, 'RAMA')`);
  const isibo = { 1001: 5001, 1003: 5004, 1002: 5003 };
  const hash = require('bcryptjs').hashSync('Family-pass-1', 4);
  // leaders through the real flow: added by the Akagali Leader of their own Akagali, activated with the code, signed in on the login page
  for (const v of VILLAGES) {
    const A = v === 1002 ? w.akagaliB.client : w.akagaliA.client;
    const body = { village_code: v, firstname: `Lead${v}`, lastname: 'Umu', nid: `11980000000${v}00`.slice(0, 16), phone: '0788000000', username: `umu${v}` };
    const r = await A.post('/api/akagali/komite/leaders', body);
    h.assertOk(r, 201);
    const done = await fetch(`${srv.base}/api/v1/public/password-reset/complete`, { method: 'POST', headers: { 'content-type': 'application/json', ...HDR },
      body: JSON.stringify({ username: body.username, code: r.body.data.activation.code, new_password: 'Leader-passw0rd', confirm_password: 'Leader-passw0rd' }) });
    assert.equal(done.status, 201);
    const s = await login(body.username, 'Leader-passw0rd');
    assert.equal(s.body.redirect, '/Umudugudu');
    L[v] = { cookie: s.cookie, userId: r.body.data.user_id };
    L[v].admId = (await q('SELECT adm_id FROM ums_admin WHERE adm_user_id = $1', [L[v].userId]))[0].adm_id;
    // the village's data, every text field carrying the village marker
    const u = (await q(`INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo) VALUES ($1, $2, (SELECT roles_id FROM ums_roles WHERE roles_name = 'Family'), $3) RETURNING usr_id`, [`fam${v}`, hash, isibo[v]]))[0].usr_id;
    const hh = (await q(`INSERT INTO ums_leaders (ldr_firstname, ldr_lastname, ldr_phone, ldr_email, ldr_gender, ldr_dob, ldr_house, ldr_nid, ldr_village_code, ldr_used_id, ldr_category_code, ldr_insurance)
      VALUES ($1, 'Head', '0788111222', 'none', 'male', '1980-01-01', $2, $3, $4, $5, 1, 1) RETURNING ldr_leader_id`, [`Head${mk(v)}`, `House${mk(v)}`, `11990000000${v}00`.slice(0, 16), v, u]))[0].ldr_leader_id;
    L[v].hh = hh;
    await q(`INSERT INTO ums_members (mbr_firstname, mbr_lastname, mbr_phone, mbr_nid, mbr_email, mbr_dob, mbr_relationship, mbr_gender, mbr_leader_id, mbr_insurance)
      VALUES ($1, 'Head', '0788111222', NULL, 'none', '1980-01-01', 'head', 'male', $2, 1), ($3, 'Child', '0', NULL, 'none', '2015-02-02', 'child', 'female', $2, 1)`, [`Head${mk(v)}`, hh, `Kid${mk(v)}`]);
    await q(`INSERT INTO ums_guests (gue_ldr_id, gue_firstname, gue_lastname, gue_phone, gue_nid, gue_address, gue_registered_date, gue_status) VALUES ($1, $2, 'Guest', '0788', '1', $3, '1', 'present')`, [hh, `Guest${mk(v)}`, `Addr${mk(v)}`]);
    await q(`INSERT INTO ums_ibikorwa_doc (ibi_name, ibi_village, ibi_contact, ibi_desc, ibi_category, ibi_owner) VALUES ($1, $2, '0788', $3, 'amashuri', 'o')`, [`Fac${mk(v)}`, v, `Desc${mk(v)}`]);
    await q(`INSERT INTO ums_announcement (ann_leader_id, ann_title, ann_body, ann_pic, ann_created_date) VALUES ($1, $2, $3, 'x', '1')`, [hh, `Ann${mk(v)}`, `Body${mk(v)}`]);
    L[v].notice = (await q(`INSERT INTO ums_amatangazo (ama_title, ama_desc, ama_file, ama_category, ama_isibo, ama_created_by, ama_created_on) VALUES ($1, $2, '', 'ayaleta', $3, $4, 'now') RETURNING ama_id`,
      [`Notice${mk(v)}`, `NoticeBody${mk(v)}`, isibo[v], L[v].admId]))[0].ama_id;
    await q(`INSERT INTO ums_igiceri (igiceri_leader_id, igiceri_transaction_id, igiceri_year, igiceri_pay_month, igiceri_months, igiceri_date) VALUES ($1, $2, 2026, 1, 'January', '1')`, [hh, `T${mk(v)}`]);
  }
  // Umuganda recorded through the real form, as each leader
  for (const v of VILLAGES) {
    const r = await form(L[v].cookie, '/page/Umudugudu/kuzuza_umuganda', { send: '1', title: `Umu${mk(v)}`, description: `UmuDesc${mk(v)}`, itariki: '2026-01-01', abitabiriye: '5', abagore: '2', abagabo: '2', urubyiruko: '1', agaciro: '100' });
    assert.equal(r.status, 200);
    const ak = await form(L[v].cookie, '/page/Umudugudu/add_akagoroba', { send: '1', title: `Eve${mk(v)}`, desc: `EveDesc${mk(v)}`, participant: '5' });
    assert.equal(ak.status, 200);
  }
});
after(async () => { await srv.close(); await env.teardown(); });

const others = (v) => VILLAGES.filter((x) => x !== v);
const leaks = (text, v) => others(v).filter((o) => text.includes(mk(o)));

/** every page of the Umudugudu portal, as one leader */
async function scanPortal(v) {
  const manifest = require('../src/routes/manifest.json').umudugudu.methods;
  const found = {};
  const get = async (path) => { found[path] = await page(L[v].cookie, path); };
  for (const name of Object.keys(manifest)) {
    if (['edit_umuyobozi', 'kureba_umuryango', 'soma', 'read'].includes(name)) continue;      // need an id: asked for other villages' ids below
    await get(`Umudugudu/${name}`);
  }
  await get('Umudugudu/abagabo/male'); await get('Umudugudu/abagore/female');
  for (const o of others(v)) {
    await get(`Umudugudu/kureba_umuryango/${L[o].hh}`);
    await get(`Umudugudu/soma/${L[o].notice}`);
    await get(`Umudugudu/edit_umuyobozi/${L[o].admId}`);
  }
  // the "who paid" search pages
  for (const p of ['isuku', 'igiceri', 'umutekano']) {
    const r = await form(L[v].cookie, `/page/Umudugudu/${p}`, { find: '1', year: '2026', month: 'January' });
    found[`POST ${p}`] = await r.text();
  }
  return found;
}

for (const v of VILLAGES) {
  test(`Umudugudu Leader of ${v}: no page of /Umudugudu shows data of another Umudugudu`, async () => {
    const found = await scanPortal(v);
    const bad = Object.entries(found).filter(([, t]) => leaks(t, v).length).map(([p, t]) => `${p} -> ${leaks(t, v).join(',')}`);
    assert.deepEqual(bad, [], `leaks:\n${bad.join('\n')}`);
    // and the leader does see their own data (so the check above is not passing on empty pages)
    const own = Object.values(found).join('\n');
    for (const needle of [`Head${mk(v)}`, `Guest${mk(v)}`, `Umu${mk(v)}`, `Eve${mk(v)}`, `Notice${mk(v)}`]) assert.ok(own.includes(needle), `own data missing: ${needle}`);
  });

  test(`Umudugudu Leader of ${v}: the /app API (jurisdiction based) shows no other Umudugudu either`, async () => {
    const texts = [];
    for (const path of ['/residents', '/residents/duplicates', '/leadership', '/leadership/my-leaders', '/handovers', '/notifications']) texts.push(await v1(L[v].cookie, path));
    for (const o of others(v)) {
      const r = await fetch(`${srv.base}/api/v1/households/${L[o].hh}`, { headers: { cookie: L[v].cookie, ...HDR } });
      assert.equal(r.status, 404, `household of ${o} must be hidden`);
      texts.push(await r.text());
    }
    assert.deepEqual(texts.filter((t) => leaks(t, v).length), []);
  });
}

test('an Umudugudu Leader cannot use the Akagali portal API, and cannot change another village', async () => {
  assert.equal((await fetch(`${srv.base}/api/akagali/villages`, { headers: { cookie: L[1001].cookie } })).status, 401);
  // committee member of another village: edit refused and nothing changed
  const before = (await q('SELECT adm_firstname FROM ums_admin WHERE adm_id = $1', [L[1003].admId]))[0].adm_firstname;
  const r = await form(L[1001].cookie, `/page/Umudugudu/edit_umuyobozi/${L[1003].admId}`, { update: '1', firstname: 'Hacked', lastname: 'X', nid: '1', phone: '1', isibo: '5001', user_id: String(L[1003].userId) });
  assert.match((await r.json()).alert || '', /not allowed|wemerewe/i);
  assert.equal((await q('SELECT adm_firstname FROM ums_admin WHERE adm_id = $1', [L[1003].admId]))[0].adm_firstname, before);
  // Umuganda recorded by a leader belongs to THEIR village
  const rows = await q(`SELECT umg_village FROM ums_umuganda WHERE umg_title = $1`, [`Umu${mk(1003)}`]);
  assert.deepEqual(rows.map((x) => x.umg_village), [1003]);
});
