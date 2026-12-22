'use strict';
// Village (Umudugudu) module: database rules, authorization, business logic, requests, statistics, OD-03.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { resetDb, startApp, query } = require('./helpers');

let app;
const H = { 'X-UMS-Client': '1' };
const unit = async (level, code) => (await query('SELECT unit_id FROM ums_admin_units WHERE level = $1 AND code = $2', [level, code]))[0].unit_id;
const as = async (u) => { const a = app.agent(); await a.form('/api/page/Login', { username: u, password: { platform: 'admin-pw', platform2: 'admin-pw',
  sector: 'admin-pw', akagari2: 'admin-pw' }[u] || require('./helpers').PASSWORDS[u] }); return a; };
const history = async (unitId) => query('SELECT * FROM ums_unit_history WHERE unit_id = $1 ORDER BY history_id', [unitId]);

before(async () => {
  await resetDb();
  // a second cell with one village and isibo, and its own cell leader; two platform admins; a sector official
  await query(`INSERT INTO ums_cell VALUES (1010102, 10101, 'Cell B');
    INSERT INTO ums_village (village_code, cell_code, village_name) VALUES (6, 1010102, 'Village F');
    INSERT INTO ums_isibo VALUES (6, 6, 'Isibo F1');
    SELECT setval('ums_village_code_seq', 100);`);
  const mk = async (u, role, isibo) => (await query(`INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo)
    SELECT $1, usr_password, (SELECT roles_id FROM ums_roles WHERE roles_name = $2), $3 FROM ums_users WHERE usr_username = 'admin' RETURNING usr_id`,
  [u, role, isibo]))[0].usr_id;
  await mk('platform', 'SystemAdmin', 1);
  await mk('platform2', 'SystemAdmin', 1);
  const sec = await mk('sector', 'Sector', 1);
  await query(`INSERT INTO ums_leadership_assignments (user_id, unit_id, position, status, source) VALUES ($1, $2, 'Sector', 'active', 'legacy')`,
    [sec, await unit('sector', 10101)]);
  const ak2 = await mk('akagari2', 'Akagari', 6);
  await query(`INSERT INTO ums_leadership_assignments (user_id, unit_id, position, status, source) VALUES ($1, $2, 'Akagari', 'active', 'legacy')`,
    [ak2, await unit('cell', 1010102)]);
  app = await startApp();
});
after(async () => { await app.close(); });

/* ------------------------------------------------------------------ migration / database */
test('existing villages keep their place; no official codes are invented; OD-03 is off', async () => {
  const v = await query(`SELECT * FROM ums_admin_units WHERE level = 'village' ORDER BY code`);
  assert.equal(v.length, 6);
  assert.ok(v.every((x) => x.status === 'active' && x.official_code === null && x.parent_id !== null));
  assert.equal((await query('SELECT count(*)::int n FROM ums_unmapped_units'))[0].n, 0);
  assert.equal((await query(`SELECT value FROM ums_settings WHERE key = 'od03.village_leader_enabled'`))[0].value, false);
});

test('database rules hold for every writer (legacy pages included)', async () => {
  await assert.rejects(query(`INSERT INTO ums_village (village_code, cell_code, village_name) VALUES (900, 999, 'x')`), /cell 999 does not exist/);
  await assert.rejects(query(`INSERT INTO ums_isibo VALUES (900, 999, 'x')`), /village 999 does not exist/);
  await assert.rejects(query('DELETE FROM ums_village WHERE village_code = 1'), /archive it instead/);
  const [hr] = await query(`INSERT INTO ums_unit_history (unit_id, event) VALUES ($1, 'updated') RETURNING history_id`, [await unit('village', 1)]);
  await assert.rejects(query(`UPDATE ums_unit_history SET reason = 'x' WHERE history_id = $1`, [hr.history_id]), /append-only/);
  await assert.rejects(query(`DELETE FROM ums_unit_history WHERE history_id = $1`, [hr.history_id]), /append-only/);
  await query(`INSERT INTO ums_audit_log (action) VALUES ('test')`);
  await assert.rejects(query('DELETE FROM ums_audit_log'), /append-only/);
});

/* ------------------------------------------------------------------ authorization */
test('who sees which villages', async () => {
  const platform = await as('platform');
  assert.equal((await platform.get('/api/v1/villages')).json.data.total, 6);
  const cellA = await as('akagari');
  const mine = (await cellA.get('/api/v1/villages')).json.data;
  assert.equal(mine.total, 5); assert.ok(mine.items.every((x) => x.cell_name === 'Cell A'));
  assert.equal((await cellA.get('/api/v1/villages/' + await unit('village', 6))).status, 404);             // other cell
  assert.equal((await (await as('akagari2')).get('/api/v1/villages/' + await unit('village', 1))).status, 404);
  assert.equal((await (await as('sector')).get('/api/v1/villages')).json.data.total, 6);
  // isibo leader: own village, basic access, own isibo only, no statistics
  const isibo = await as('isibo');
  const v1 = await unit('village', 1);
  assert.deepEqual((await isibo.get('/api/v1/villages')).json.data.items.map((x) => x.id), [v1]);
  assert.equal((await isibo.get('/api/v1/villages/' + v1)).json.data.access, 'basic');
  assert.deepEqual((await isibo.get(`/api/v1/villages/${v1}/isibos`)).json.data.map((i) => i.legacy_code), [1]);
  assert.equal((await isibo.get(`/api/v1/villages/${v1}/statistics`)).status, 403);
  assert.equal((await isibo.get('/api/v1/villages/' + await unit('village', 2))).status, 404);
  // village leader (OD-03 undecided): basic read of own village only
  assert.equal((await (await as('admin')).get(`/api/v1/villages/${v1}/statistics`)).status, 403);
  // families: nothing
  const fam = await as('family');
  assert.equal((await fam.get('/api/v1/villages')).status, 403);
  assert.equal((await fam.get('/api/v1/villages/' + v1)).status, 404);
  // denied reads are audited
  assert.ok((await query(`SELECT 1 FROM ums_audit_log WHERE action = 'village.access_denied'`)).length >= 1);
  // filter / search / paginate
  const page = (await platform.get('/api/v1/villages?q=village&limit=2&offset=2')).json.data;
  assert.equal(page.total, 6); assert.equal(page.items.length, 2);
  assert.equal((await platform.get('/api/v1/villages?cell_id=' + await unit('cell', 1010102))).json.data.total, 1);
  assert.equal((await platform.get('/api/v1/villages?status=nope')).status, 400);
});

test('only the platform admin changes villages directly; others are refused and audited', async () => {
  const body = { name: 'Nope', cell_id: await unit('cell', 1010101) };
  const ak = await (await as('akagari')).post('/api/v1/villages', body, H);
  assert.equal(ak.status, 403); assert.match(ak.json.error.message, /village request/);
  for (const u of ['isibo', 'admin', 'family', 'sector']) assert.equal((await (await as(u)).post('/api/v1/villages', body, H)).status, 403, u);
  assert.equal((await (await as('akagari')).post(`/api/v1/isibos/${await unit('isibo', 1)}/transfer`, { village_id: await unit('village', 2), reason: 'x' }, H)).status, 403);
  assert.ok((await query(`SELECT 1 FROM ums_audit_log WHERE action = 'village.create_village' AND details->>'outcome' = 'denied'`)).length >= 5);
});

/* ------------------------------------------------------------------ business logic */
let newVillage;
test('create a village: validated, unique per cell, unique official code, recorded', async () => {
  const p = await as('platform');
  const cellA = await unit('cell', 1010101);
  const r = await p.post('/api/v1/villages', { name: 'Village New', cell_id: cellA, official_code: 'RW-01-01-01-06',
    description: 'Created after the 2026 boundary review' }, H);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  newVillage = r.json.data.village_id;
  assert.equal(r.json.data.legacy_code, 101);
  // legacy table and the mirror agree; legacy pages see it
  assert.equal((await query('SELECT cell_code FROM ums_village WHERE village_code = 101'))[0].cell_code, 1010101);
  const v = (await p.get('/api/v1/villages/' + newVillage)).json.data;
  assert.equal(v.official_code, 'RW-01-01-01-06'); assert.equal(v.cell_id, cellA); assert.equal(v.status, 'active');
  assert.ok(v.created_by);
  assert.deepEqual((await history(newVillage)).map((x) => x.event), ['created']);
  assert.ok((await query(`SELECT 1 FROM ums_audit_log WHERE action = 'village.create_village' AND details->>'outcome' = 'applied'`)).length);

  assert.equal((await p.post('/api/v1/villages', { name: 'village new', cell_id: cellA }, H)).status, 409);          // same cell, case-insensitive
  assert.equal((await p.post('/api/v1/villages', { name: 'Village New', cell_id: await unit('cell', 1010102) }, H)).status, 201); // other cell: fine
  assert.equal((await p.post('/api/v1/villages', { name: 'Other', cell_id: cellA, official_code: 'RW-01-01-01-06' }, H)).status, 409);
  assert.equal((await p.post('/api/v1/villages', { name: '   ', cell_id: cellA }, H)).status, 400);
  assert.equal((await p.post('/api/v1/villages', { name: 'X', cell_id: await unit('village', 1) }, H)).status, 400);  // not a cell
  assert.equal((await p.post('/api/v1/villages', { name: 'X', cell_id: cellA, official_code: 'bad code!' }, H)).status, 400);
});

test('update keeps previous values; rename needs a reason; parent cannot change by update', async () => {
  const p = await as('platform');
  assert.equal((await p.patch('/api/v1/villages/' + newVillage, { name: 'Village Renamed' }, H)).status, 400);
  const r = await p.patch('/api/v1/villages/' + newVillage, { name: 'Village Renamed', cell_id: 1, reason: 'Council resolution 12/2026' }, H);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.data.changed, ['name']);
  assert.equal((await query('SELECT village_name FROM ums_village WHERE village_code = 101'))[0].village_name, 'Village Renamed');
  const h = (await history(newVillage)).at(-1);
  assert.equal(h.event, 'renamed'); assert.deepEqual(h.changes.name, { from: 'Village New', to: 'Village Renamed' });
  assert.equal(h.reason, 'Council resolution 12/2026');
  assert.equal((await p.patch('/api/v1/villages/' + newVillage, { description: 'Updated' }, H)).status, 200);
  assert.equal((await p.patch('/api/v1/villages/' + newVillage, {}, H)).status, 400);
  assert.equal((await p.patch('/api/v1/villages/' + newVillage, { name: 'Village B', reason: 'x' }, H)).status, 409);   // taken in the cell
});

test('isibo transfer: households and the isibo leader follow; residents keep their identity', async () => {
  const p = await as('platform');
  const isibo3 = await unit('isibo', 3); const v2 = await unit('village', 2); const v3 = await unit('village', 3);
  const before = await query(`SELECT mbr_member_id, mbr_resident_no FROM ums_members m JOIN ums_leaders l ON l.ldr_leader_id = m.mbr_leader_id
     WHERE l.ldr_village_code = 2 ORDER BY 1`);
  assert.equal((await p.post(`/api/v1/isibos/${isibo3}/transfer`, { village_id: v3 }, H)).status, 400);   // reason required
  const r = await p.post(`/api/v1/isibos/${isibo3}/transfer`, { village_id: v3, reason: 'Boundary correction' }, H);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.data.households_moved, 1);
  assert.equal((await query('SELECT parent_id FROM ums_admin_units WHERE unit_id = $1', [isibo3]))[0].parent_id, v3);
  const after = await query(`SELECT mbr_member_id, mbr_resident_no FROM ums_members m JOIN ums_leaders l ON l.ldr_leader_id = m.mbr_leader_id
     WHERE l.ldr_village_code = 3 ORDER BY 1`);
  assert.deepEqual(after, before);
  const h = (await history(isibo3)).at(-1);
  assert.equal(h.event, 'transferred'); assert.equal(h.old_parent_id, v2); assert.equal(h.new_parent_id, v3);
  // the household is now in village 3's jurisdiction: the village 2 leader no longer sees it
  const family2 = (await query(`SELECT ldr_leader_id FROM ums_leaders WHERE ldr_village_code = 3`))[0].ldr_leader_id;
  assert.equal((await (await as('admin2')).get('/api/v1/households/' + family2)).status, 404);
  assert.equal((await p.post(`/api/v1/isibos/${isibo3}/transfer`, { village_id: v3, reason: 'again' }, H)).status, 400);  // already there
});

test('status: active children block deactivation; archived is final; reason required', async () => {
  const p = await as('platform');
  const v1 = await unit('village', 1);
  const blocked = await p.patch(`/api/v1/villages/${v1}/status`, { status: 'inactive', reason: 'test' }, H);
  assert.equal(blocked.status, 409); assert.ok(blocked.json.error.details.active_isibos >= 1);
  const v5 = await unit('village', 5);
  assert.equal((await p.patch(`/api/v1/villages/${v5}/status`, { status: 'inactive' }, H)).status, 400);
  assert.equal((await p.patch(`/api/v1/villages/${v5}/status`, { status: 'inactive', reason: 'No residents' }, H)).status, 200);
  // VIL-04: no isibo can be moved into (or created in) an inactive village, from the API or the database
  assert.equal((await p.post(`/api/v1/isibos/${await unit('isibo', 2)}/transfer`, { village_id: v5, reason: 'x' }, H)).status, 409);
  await assert.rejects(query(`INSERT INTO ums_isibo VALUES (950, 5, 'x')`), /not active/);
  assert.equal((await p.patch(`/api/v1/villages/${v5}/status`, { status: 'active', reason: 'Reopened' }, H)).status, 200);
  assert.equal((await p.patch(`/api/v1/villages/${v5}/status`, { status: 'archived', reason: 'Merged on paper' }, H)).status, 200);
  assert.equal((await p.patch(`/api/v1/villages/${v5}/status`, { status: 'active', reason: 'undo' }, H)).status, 409);
  assert.equal((await p.patch(`/api/v1/villages/${v5}`, { description: 'x' }, H)).status, 409);
  assert.ok((await query('SELECT effective_to FROM ums_admin_units WHERE unit_id = $1', [v5]))[0].effective_to);
  assert.deepEqual((await history(v5)).map((x) => x.event), ['status_changed', 'status_changed', 'status_changed']);
});

test('village transfer to another cell and merge', async () => {
  const p = await as('platform');
  const v4 = await unit('village', 4); const v3 = await unit('village', 3);
  const cellB = await unit('cell', 1010102);
  assert.equal((await p.post(`/api/v1/villages/${v4}/transfer`, { cell_id: cellB, reason: 'Moved to Cell B' }, H)).status, 201);
  assert.equal((await query('SELECT cell_code FROM ums_village WHERE village_code = 4'))[0].cell_code, 1010102);
  assert.equal((await (await as('akagari2')).get('/api/v1/villages/' + v4)).status, 200);
  assert.equal((await (await as('akagari')).get('/api/v1/villages/' + v4)).status, 404);
  // merge needs the same cell
  assert.equal((await p.post(`/api/v1/villages/${v3}/merge`, { into_village_id: v4, reason: 'x' }, H)).status, 400);
  const r = await p.post(`/api/v1/villages/${v3}/merge`, { into_village_id: newVillage, reason: 'Boundary review 2026' }, H);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.data.isibos_moved, 1); assert.equal(r.json.data.households_moved, 1);
  assert.equal((await query('SELECT status FROM ums_admin_units WHERE unit_id = $1', [v3]))[0].status, 'archived');
  assert.equal((await query(`SELECT count(*)::int n FROM ums_leaders WHERE ldr_village_code = 101`))[0].n, 1);
  assert.equal((await history(v3)).at(-1).event, 'merged_into');
  assert.equal((await history(newVillage)).at(-1).event, 'absorbed');
  // village leaders anchored in a village block its merge
  assert.equal((await p.post(`/api/v1/villages/${await unit('village', 2)}/merge`, { into_village_id: newVillage, reason: 'x' }, H)).status, 409);
});

/* ------------------------------------------------------------------ requests (Akagali -> platform admin) */
test('Akagali leaders request changes; another platform admin decides', async () => {
  const ak = await as('akagari');
  const cellA = await unit('cell', 1010101);
  const r = await ak.post('/api/v1/village-requests', { type: 'create_village', payload: { name: 'Village Requested', cell_id: cellA },
    reason: 'Population growth in the north' }, H);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const id = r.json.data.request_id;
  assert.equal((await query(`SELECT count(*)::int n FROM ums_village WHERE village_name = 'Village Requested'`))[0].n, 0);   // nothing applied yet
  // impossible and out-of-jurisdiction requests are refused at once
  assert.equal((await ak.post('/api/v1/village-requests', { type: 'create_village', payload: { name: 'Village B', cell_id: cellA }, reason: 'x' }, H)).status, 409);
  assert.equal((await ak.post('/api/v1/village-requests', { type: 'create_village', payload: { name: 'Z', cell_id: await unit('cell', 1010102) }, reason: 'x' }, H)).status, 403);
  assert.equal((await (await as('isibo')).post('/api/v1/village-requests', { type: 'create_village', payload: { name: 'Z', cell_id: cellA }, reason: 'x' }, H)).status, 403);
  assert.equal((await ak.post('/api/v1/village-requests', { type: 'update_village', payload: { description: 'x' }, reason: 'x' }, H)).status, 400);
  // the requester and other cells see it; only platform admins decide
  assert.ok((await ak.get('/api/v1/village-requests')).json.data.some((x) => x.request_id === id));
  assert.equal((await (await as('akagari2')).get('/api/v1/village-requests')).json.data.length, 0);
  assert.equal((await ak.post(`/api/v1/village-requests/${id}/approve`, { note: 'x' }, H)).status, 403);
  const p = await as('platform');
  assert.equal((await p.post(`/api/v1/village-requests/${id}/approve`, {}, H)).status, 400);   // note required
  const ok = await p.post(`/api/v1/village-requests/${id}/approve`, { note: 'Approved per council minutes' }, H);
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  const vid = ok.json.data.result.village_id;
  const h = await history(vid);
  assert.equal(h[0].request_id, id); assert.equal(h[0].reason, 'Population growth in the north');
  assert.equal((await p.post(`/api/v1/village-requests/${id}/approve`, { note: 'again' }, H)).status, 409);
  // a platform admin's own request needs a second platform admin
  const own = (await p.post('/api/v1/village-requests', { type: 'update_village', target_id: vid, payload: { description: 'North side' }, reason: 'Clarify' }, H)).json.data.request_id;
  assert.equal((await p.post(`/api/v1/village-requests/${own}/approve`, { note: 'self' }, H)).status, 403);
  assert.equal((await (await as('platform2')).post(`/api/v1/village-requests/${own}/approve`, { note: 'ok' }, H)).status, 201);
  // reject and cancel
  const t = (await ak.post('/api/v1/village-requests', { type: 'transfer_isibo', target_id: await unit('isibo', 2),
    payload: { village_id: vid }, reason: 'Closer to the new village' }, H)).json.data.request_id;
  assert.equal((await p.post(`/api/v1/village-requests/${t}/reject`, { note: 'Wait for the census' }, H)).status, 201);
  const c = (await ak.post('/api/v1/village-requests', { type: 'transfer_isibo', target_id: await unit('isibo', 2),
    payload: { village_id: vid }, reason: 'After census' }, H)).json.data.request_id;
  assert.equal((await (await as('akagari2')).post(`/api/v1/village-requests/${c}/cancel`, {}, H)).status, 403);
  assert.equal((await ak.post(`/api/v1/village-requests/${c}/cancel`, {}, H)).status, 201);
  assert.deepEqual((await query('SELECT status FROM ums_unit_change_requests WHERE request_id IN ($1,$2) ORDER BY request_id', [t, c])).map((x) => x.status),
    ['rejected', 'cancelled']);
});

/* ------------------------------------------------------------------ statistics and reports */
test('statistics are aggregates from existing modules, scoped like the villages', async () => {
  const v1 = await unit('village', 1);
  const ak = await as('akagari');
  const s = (await ak.get(`/api/v1/villages/${v1}/statistics`)).json.data;
  assert.equal(s.households, 1); assert.equal(s.residents_total, 2); assert.equal(s.residents_active, 2); assert.equal(s.isibos_active, 2);
  assert.equal(s.open_cases, null); assert.match(s.unavailable.open_cases, /not implemented/);
  assert.ok(!JSON.stringify(s).match(/Jean|Aline|1198580012345601/));   // no personal data
  const cellA = await unit('cell', 1010101);
  const cs = (await ak.get(`/api/v1/cells/${cellA}/village-statistics`)).json.data;
  assert.equal(cs.totals.households, cs.villages.reduce((a, x) => a + x.households, 0));
  assert.ok(cs.villages.every((x) => x.name));
  assert.equal((await (await as('akagari2')).get(`/api/v1/cells/${cellA}/village-statistics`)).status, 404);
  assert.equal((await (await as('isibo')).get(`/api/v1/cells/${cellA}/villages`)).status, 404);
  const rep = (await ak.get(`/api/v1/villages/${newVillage}/reports`)).json.data;
  assert.ok(rep.isibos.length >= 1); assert.ok(rep.recent_changes.length >= 1);
  assert.ok((await ak.get(`/api/v1/villages/${newVillage}/history`)).json.data.some((x) => x.event === 'absorbed'));
});

test('unmapped units are listed for reconciliation, never assigned automatically', async () => {
  const p = await as('platform');
  assert.deepEqual((await p.get('/api/v1/villages/unmapped')).json.data, []);
  assert.equal((await (await as('akagari')).get('/api/v1/villages/unmapped')).status, 403);
});

/* ------------------------------------------------------------------ OD-03 */
test('OD-03 switch: platform admin only, audited, enables the village leader line', async () => {
  const p = await as('platform');
  assert.equal((await (await as('akagari')).get('/api/v1/settings')).status, 403);
  assert.equal((await p.put('/api/v1/settings/od03.village_leader_enabled', { value: true }, H)).status, 400);   // reason
  assert.equal((await p.put('/api/v1/settings/od03.village_leader_enabled', { value: 'yes', reason: 'x' }, H)).status, 400);
  assert.equal((await p.put('/api/v1/settings/unknown', { value: true, reason: 'x' }, H)).status, 404);
  const ak = await as('akagari');
  const appoint = () => ak.post('/api/v1/leadership/appointments', { unit_id: newVillage, position: 'Admin', firstname: 'Vera',
    lastname: 'Village', nid: '1199380012345660', phone: '0788333444', username: 'vera', password: 'vera-pass-1' }, H);
  assert.equal((await appoint()).status, 403);
  const canLead = async (u) => (await (await as(u)).get('/api/v1/me')).json.data.can_lead;
  assert.deepEqual([await canLead('admin'), await canLead('akagari'), await canLead('isibo'), await canLead('platform')], [false, true, false, true]);
  assert.equal((await p.put('/api/v1/settings/od03.village_leader_enabled', { value: true, reason: 'Owner decision OD-03 (test)' }, H)).status, 200);
  assert.equal((await appoint()).status, 201);
  assert.equal(await canLead('admin'), true);   // the switch applies at once, without a new login
  assert.ok((await query(`SELECT 1 FROM ums_audit_log WHERE action = 'setting.change'`)).length);
  await p.put('/api/v1/settings/od03.village_leader_enabled', { value: false, reason: 'back to default' }, H);
});

/* ------------------------------------------------------------------ hardening: concurrency, tampering, exposure */
test('a request cannot be applied twice, even by two platform admins at the same moment', async () => {
  const ak = await as('akagari');
  const r = await ak.post('/api/v1/village-requests', { type: 'create_village', payload: { name: 'Village Race', cell_id: await unit('cell', 1010101) },
    reason: 'Race test' }, H);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const id = r.json.data.request_id;
  const admins = [await as('platform'), await as('platform2')];
  // hold the request row so both approvals are in flight at the same time, then let them go
  const { Client } = require('pg'); const holder = new Client(); await holder.connect();
  await holder.query('BEGIN'); await holder.query('SELECT 1 FROM ums_unit_change_requests WHERE request_id = $1 FOR UPDATE', [id]);
  const inflight = admins.map((p, n) => p.post(`/api/v1/village-requests/${id}/approve`, { note: 'n' + n }, H));
  await new Promise((r) => setTimeout(r, 1500));
  await holder.query('COMMIT'); await holder.end();
  const res = await Promise.all(inflight);
  assert.deepEqual(res.map((x) => x.status).sort(), [201, 409], JSON.stringify(res.map((x) => x.json)));
  assert.equal((await query(`SELECT count(*)::int n FROM ums_village WHERE village_name = 'Village Race'`))[0].n, 1);
  // a decided request cannot be rejected or cancelled afterwards
  assert.equal((await (await as('platform')).post(`/api/v1/village-requests/${id}/reject`, { note: 'late' }, H)).status, 409);
  assert.equal((await ak.post(`/api/v1/village-requests/${id}/cancel`, {}, H)).status, 409);
});

test('two concurrent creations of the same name in one cell produce one village', async () => {
  const [p1, p2] = [await as('platform'), await as('platform2')];
  const body = { name: 'Village Twin', cell_id: await unit('cell', 1010102) };
  const res = await Promise.all([p1.post('/api/v1/villages', body, H), p2.post('/api/v1/villages', body, H)]);
  assert.deepEqual(res.map((x) => x.status).sort(), [201, 409]);
  assert.equal((await query(`SELECT count(*)::int n FROM ums_village WHERE village_name = 'Village Twin'`))[0].n, 1);
});

test('every village endpoint requires login, and writes require the client header', async () => {
  const anon = app.agent();
  const v1 = await unit('village', 1); const c = await unit('cell', 1010101); const i = await unit('isibo', 1);
  const gets = ['/villages', '/villages/unmapped', `/villages/${v1}`, `/villages/${v1}/isibos`, `/villages/${v1}/statistics`,
    `/villages/${v1}/history`, `/villages/${v1}/reports`, `/cells/${c}/villages`, `/cells/${c}/village-statistics`, '/village-requests', '/settings'];
  for (const p of gets) assert.equal((await anon.get('/api/v1' + p)).status, 401, p);
  const writes = [['post', '/villages'], ['patch', `/villages/${v1}`], ['patch', `/villages/${v1}/status`], ['post', `/villages/${v1}/transfer`],
    ['post', `/villages/${v1}/merge`], ['post', `/isibos/${i}/transfer`], ['post', '/village-requests'], ['post', '/village-requests/1/approve'],
    ['post', '/village-requests/1/reject'], ['post', '/village-requests/1/cancel'], ['put', '/settings/od03.village_leader_enabled']];
  for (const [m, p] of writes) assert.equal((await anon[m]('/api/v1' + p, {}, H)).status, 401, p);
  const plat = await as('platform');
  for (const [m, p] of writes) assert.equal((await plat[m]('/api/v1' + p, {})).status, 403, 'no header ' + p);
  assert.equal((await query(`SELECT count(*)::int n FROM ums_village WHERE village_name = ''`))[0].n, 0);
});

test('changing ids in the URL or body does not bypass jurisdiction or level checks', async () => {
  const p = await as('platform');
  const isibo1 = await unit('isibo', 1); const v1 = await unit('village', 1); const cellA = await unit('cell', 1010101);
  for (const bad of ['abc', '-1', '0', '99999', '1.5', String(isibo1), String(cellA)]) {
    assert.equal((await p.get('/api/v1/villages/' + bad)).status, 404, bad);
  }
  assert.equal((await p.post(`/api/v1/isibos/${v1}/transfer`, { village_id: v1, reason: 'x' }, H)).status, 404);       // a village is not an isibo
  assert.equal((await p.post(`/api/v1/isibos/${isibo1}/transfer`, { village_id: isibo1, reason: 'x' }, H)).status, 400);
  assert.equal((await p.post(`/api/v1/isibos/${isibo1}/transfer`, { village_id: 'x', reason: 'x' }, H)).status, 400);
  assert.equal((await p.post(`/api/v1/villages/${v1}/transfer`, { cell_id: v1, reason: 'x' }, H)).status, 400);
  assert.equal((await p.post('/api/v1/villages', { name: 'x', cell_id: "1; DROP TABLE ums_village" }, H)).status, 400);
  // Akagali B asks about Cell A by id: nothing is revealed, nothing can be requested
  const ak2 = await as('akagari2');
  for (const path of [`/villages/${v1}`, `/villages/${v1}/isibos`, `/villages/${v1}/statistics`, `/villages/${v1}/reports`, `/villages/${v1}/history`,
    `/cells/${cellA}/villages`, `/cells/${cellA}/village-statistics`]) assert.equal((await ak2.get('/api/v1' + path)).status, 404, path);
  assert.equal((await ak2.get('/api/v1/villages?cell_id=' + cellA)).json.data.total, 0);
  for (const body of [{ type: 'update_village', target_id: v1, payload: { description: 'x' } },
    { type: 'transfer_isibo', target_id: isibo1, payload: { village_id: await unit('village', 6) } },
    { type: 'transfer_isibo', target_id: await unit('isibo', 6), payload: { village_id: v1 } },
    { type: 'merge_village', target_id: await unit('village', 6), payload: { into_village_id: v1 } }]) {
    assert.equal((await ak2.post('/api/v1/village-requests', { ...body, reason: 'x' }, H)).status, 403, JSON.stringify(body));
  }
  // Isibo leader: another isibo of the same village is hidden; another village's isibos are not reachable
  const isibo = await as('isibo');
  const seen = (await isibo.get(`/api/v1/villages/${v1}/isibos`)).json.data;
  assert.deepEqual(seen.map((x) => x.id), [isibo1]);
  assert.equal((await isibo.get(`/api/v1/villages/${await unit('village', 6)}/isibos`)).status, 404);
  assert.equal((await isibo.get('/api/v1/village-requests')).status, 403);
  assert.equal((await isibo.post(`/api/v1/isibos/${isibo1}/transfer`, { village_id: newVillage, reason: 'x' }, H)).status, 403);
  assert.equal((await isibo.put('/api/v1/settings/od03.village_leader_enabled', { value: true, reason: 'x' }, H)).status, 403);
  assert.equal((await (await as('akagari')).put('/api/v1/settings/od03.village_leader_enabled', { value: true, reason: 'x' }, H)).status, 403);
  assert.equal((await query(`SELECT value FROM ums_settings WHERE key = 'od03.village_leader_enabled'`))[0].value, false);
});

test('responses carry no personal or account data', async () => {
  const ak = await as('akagari'); const v1 = await unit('village', 1);
  const bodies = [await ak.get('/api/v1/villages'), await ak.get('/api/v1/villages/' + v1), await ak.get(`/api/v1/villages/${v1}/isibos`),
    await ak.get(`/api/v1/villages/${v1}/statistics`), await ak.get(`/api/v1/villages/${v1}/reports`), await ak.get(`/api/v1/villages/${v1}/history`),
    await ak.get(`/api/v1/cells/${await unit('cell', 1010101)}/village-statistics`)].map((r) => JSON.stringify(r.json));
  const names = (await query('SELECT mbr_firstname, mbr_lastname, mbr_nid, mbr_phone FROM ums_members')).flatMap((m) => Object.values(m)).filter(Boolean);
  for (const b of bodies) {
    assert.ok(!/usr_password|"password"|"nid"|"phone"|"email"/.test(b), b.slice(0, 200));
    for (const n of names) assert.ok(!b.includes(`"${n}"`), `leaks ${n}`);
  }
});

test('report numbers agree with the database', async () => {
  const ak = await as('akagari'); const v1 = await unit('village', 1);
  const rep = (await ak.get(`/api/v1/villages/${v1}/reports`)).json.data;
  const hh = (await query(`SELECT count(*)::int n FROM ums_leaders l JOIN ums_users u ON u.usr_id = l.ldr_used_id WHERE u.usr_isibo = 1`))[0].n;
  assert.equal(rep.isibos.find((i) => i.legacy_code === undefined && i.name === 'Isibo A1').households, hh);
  assert.equal(rep.statistics.households, rep.isibos.reduce((a, i) => a + i.households, 0) +
    (await query(`SELECT count(*)::int n FROM ums_leaders l JOIN ums_users u ON u.usr_id = l.ldr_used_id
       WHERE l.ldr_village_code = 1 AND u.usr_isibo NOT IN (SELECT isibo_code FROM ums_isibo WHERE isibo_village_code = 1)`))[0].n);
});
