'use strict';
// Phase 3: unique resident identity, leadership verification, handover and accountability.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { resetDb, startApp, query } = require('./helpers');

let app; let fx;
const H = { 'X-UMS-Client': '1' };
before(async () => {
  fx = await resetDb();
  // a sector official (second verifier above the village) and a system administrator
  for (const [u, role, adm] of [['sector', 'Sector', 'Sector Official'], ['root', 'SystemAdmin', 'System Root']]) {
    const id = (await query(`INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo)
      SELECT $1, usr_password, (SELECT roles_id FROM ums_roles WHERE roles_name = $2), 1 FROM ums_users WHERE usr_username = 'admin' RETURNING usr_id`, [u, role]))[0].usr_id;
    await query(`INSERT INTO ums_admin (adm_firstname, adm_lastname, adm_nid, adm_phone, adm_village_code, adm_user_id)
      VALUES ($1, 'X', $2, '0780000999', 1, $3)`, [adm, '11990800123457' + String(id).padStart(2, '0'), id]);
  }
  app = await startApp();
});
after(async () => { await app.close(); });
const as = async (u, pw) => { const a = app.agent(); const r = await a.form('/api/page/Login', { username: u, password: pw || { sector: 'admin-pw', root: 'admin-pw' }[u] || require('./helpers').PASSWORDS[u] }); a.login_result = r.json; return a; };
const unit = async (level, code) => (await query('SELECT unit_id FROM ums_admin_units WHERE level = $1 AND code = $2', [level, code]))[0].unit_id;

/* ------------------------------------------------------------------ residents */
test('register a household: UMS number, login, jurisdiction', async () => {
  const admin = await as('admin');
  const body = { isibo_code: 2, house: 'H22', category_code: 1, insurance_id: 1, firstname: 'Eric', lastname: 'New', gender: 'male',
    dob: '1980-02-02', nid: '1198080012345611', phone: '0788000111', username: 'eric.new', password: 'family-pass-1' };
  const r = await admin.post('/api/v1/households', body, H);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.match(r.json.data.head_resident_no, /^UMS\d{7}$/);
  const fam = await as('eric.new', 'family-pass-1');
  assert.equal(fam.login_result.redirect, '/');
  // same NID again -> 409, naming nothing private
  const dup = await admin.post('/api/v1/households', { ...body, username: 'eric.two' }, H);
  assert.equal(dup.status, 409);
  // isibo 3 is in village 2: outside the village-1 leader's jurisdiction
  assert.equal((await admin.post('/api/v1/households', { ...body, isibo_code: 3, nid: '1198080012345612', username: 'x.y' }, H)).status, 403);
  const bad = await admin.post('/api/v1/households', { ...body, nid: '123', username: 'short' }, H);
  assert.equal(bad.status, 400); assert.match(bad.json.error.details.nid, /16 digits/);
});

test('members: optional NID for children, unique NID across residents', async () => {
  const isibo = await as('isibo');
  const child = await isibo.post(`/api/v1/households/${fx.leaderId}/members`,
    { firstname: 'Baby', lastname: 'Head', gender: 'female', dob: '2022-05-05', relationship: 'child', insurance_id: 1 }, H);
  assert.equal(child.status, 201, JSON.stringify(child.json));
  assert.equal(child.json.data.adult_without_nid, false);
  const taken = await isibo.post(`/api/v1/households/${fx.leaderId}/members`,
    { firstname: 'Copy', lastname: 'Cat', gender: 'male', dob: '1990-01-01', relationship: 'cousin', insurance_id: 1, nid: '1198580012345601' }, H);
  assert.equal(taken.status, 409); assert.match(taken.json.error.message, /already registered to resident UMS\d{7}/);
  assert.equal((await isibo.post(`/api/v1/households/${fx.leaderId2}/members`,
    { firstname: 'A', lastname: 'B', gender: 'male', dob: '2000-01-01', relationship: 'x', insurance_id: 1 }, H)).status, 403);
});

test('resident search is scoped; NIDs are masked for others; family sees only its household', async () => {
  const admin = await as('admin');
  const all = (await admin.get('/api/v1/residents')).json.data;
  assert.ok(all.items.every((r) => r.village_code === 1));
  assert.ok(all.items.length >= 3);
  const found = (await admin.get('/api/v1/residents?q=Aline')).json.data;
  assert.equal(found.total, 1);
  const aline = found.items[0];
  const fam = await as('family');
  const own = (await fam.get('/api/v1/residents/' + aline.resident_no)).json.data;
  assert.equal(own.nid, '1200580012345602');
  assert.equal((await fam.get('/api/v1/residents')).status, 403);
  const fam2 = await as('family2');
  assert.equal((await fam2.get('/api/v1/residents/' + aline.resident_no)).status, 404);
  const admin2 = await as('admin2');
  assert.equal((await admin2.get('/api/v1/households/' + fx.leaderId)).status, 404);
  const hh = (await admin.get('/api/v1/households/' + fx.leaderId)).json.data;
  assert.equal(hh.members[0].relationship, 'head');
});

test('changing NID or status needs a reason and is audited', async () => {
  const admin = await as('admin');
  const aline = (await admin.get('/api/v1/residents?q=Aline')).json.data.items[0];
  assert.equal((await admin.patch('/api/v1/residents/' + aline.resident_no, { status: 'moved' }, H)).status, 400);
  const ok = await admin.patch('/api/v1/residents/' + aline.resident_no, { status: 'moved', reason: 'Moved to Kigali' }, H);
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const log = await query(`SELECT details FROM ums_audit_log WHERE action = 'resident.update' AND entity_id = $1`, [aline.resident_no]);
  assert.equal(log[0].details.changes.status.to, 'moved');
  assert.equal(log[0].details.reason, 'Moved to Kigali');
});

test('existing duplicate NIDs are listed for review, never merged', async () => {
  await query('ALTER TABLE ums_members DISABLE TRIGGER ums_member_nid_unique');   // simulate legacy data
  await query(`INSERT INTO ums_members (mbr_firstname, mbr_lastname, mbr_phone, mbr_nid, mbr_email, mbr_dob, mbr_relationship, mbr_gender, mbr_leader_id, mbr_insurance)
    VALUES ('Jean','Dup','1','1198580012345601','','1985-03-01','brother','male',$1,1)`, [fx.leaderId]);
  await query('ALTER TABLE ums_members ENABLE TRIGGER ums_member_nid_unique');
  const admin = await as('admin');
  const d = (await admin.get('/api/v1/residents/duplicates')).json.data;
  assert.equal(d.length, 1); assert.equal(d[0].residents, 2);
  assert.equal((await (await as('admin2')).get('/api/v1/residents/duplicates')).json.data.length, 0);
  const rv = await admin.post('/api/v1/residents/duplicates/1198580012345601/review', { decision: 'data_error', note: 'Typo, fix the brother' }, H);
  assert.equal(rv.status, 201);
  assert.equal((await admin.get('/api/v1/residents/duplicates')).json.data[0].decision, 'data_error');
  assert.equal((await query(`SELECT count(*)::int n FROM ums_members WHERE mbr_nid = '1198580012345601'`))[0].n, 2);
});

/* ------------------------------------------------------------------ leadership */
let isiboAsg;
test('appointment stays inactive until a second official verifies it', async () => {
  const cell = await as('akagari');
  const r = await cell.post('/api/v1/leadership/appointments', { unit_id: await unit('isibo', 2), position: 'Isibo', firstname: 'Grace',
    lastname: 'Leader', nid: '1199180012345640', phone: '0788111222', username: 'grace', password: 'grace-pass-1' }, H);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  isiboAsg = r.json.data.assignment_id;
  assert.match((await as('grace', 'grace-pass-1')).login_result.alert, /not active/);
  assert.equal((await cell.post(`/api/v1/leadership/${isiboAsg}/verify`, { approve: true, note: 'ok' }, H)).status, 403); // appointer
  assert.equal((await (await as('isibo')).post(`/api/v1/leadership/${isiboAsg}/verify`, { approve: true, note: 'ok' }, H)).status, 403); // same level
  const wrongLevel = await cell.post('/api/v1/leadership/appointments', { unit_id: await unit('village', 1), position: 'Isibo', firstname: 'a',
    lastname: 'b', nid: '1199180012345641', phone: '0788111223', username: 'wrong', password: 'password-1' }, H);
  assert.equal(wrongLevel.status, 400);
  // OD-03 undecided: no Village Leader appointments, and village leaders do not verify
  const od03 = await cell.post('/api/v1/leadership/appointments', { unit_id: await unit('village', 1), position: 'Admin', firstname: 'a',
    lastname: 'b', nid: '1199180012345641', phone: '0788111223', username: 'wrong', password: 'password-1' }, H);
  assert.equal(od03.status, 403); assert.match(od03.json.error.message, /OD-03/);
  assert.equal((await (await as('admin')).post(`/api/v1/leadership/${isiboAsg}/verify`, { approve: true, note: 'ok' }, H)).status, 403);
  const v = await (await as('sector')).post(`/api/v1/leadership/${isiboAsg}/verify`, { approve: true, note: 'Elected 2026-12-20, minutes seen' }, H);
  assert.equal(v.status, 201, JSON.stringify(v.json));
  const grace = await as('grace', 'grace-pass-1');
  assert.equal(grace.login_result.redirect, '/Isibo');
  const me = (await grace.get('/api/v1/me')).json.data;
  assert.equal(me.unit.at(-1).code, 2);
  assert.equal(me.assignment.position, 'Isibo');
  // legacy pages work for the new leader (isibo 2 has no households yet)
  assert.equal((await grace.get('/api/page/Isibo/imiryango')).status, 200);
  // only one active leader per position
  const again = await (await as('akagari')).post('/api/v1/leadership/appointments', { unit_id: await unit('isibo', 2), position: 'Isibo',
    firstname: 'x', lastname: 'y', nid: '1199180012345642', phone: '0788111224', username: 'second', password: 'password-1' }, H);
  assert.equal(again.status, 409); assert.match(again.json.error.message, /handover/);
});

test('residents can see who their verified leaders are', async () => {
  const fam = await as('family');
  const leaders = (await fam.get('/api/v1/leadership/my-leaders')).json.data;
  assert.ok(Array.isArray(leaders));
  assert.ok(leaders.every((l) => l.phone === undefined && l.username === undefined));
});

test('handover: report frozen on submit, successor verified, old term ended, acknowledgement completes it', async () => {
  const grace = await as('grace', 'grace-pass-1');
  const ho = await grace.post('/api/v1/handovers', { assignment_id: isiboAsg, summary: 'Draft' }, H);
  assert.equal(ho.status, 201, JSON.stringify(ho.json));
  const id = ho.json.data.handover_id;
  assert.equal((await grace.post(`/api/v1/handovers/${id}/submit`, {}, H)).status, 201);
  // already submitted: frozen (API and database)
  assert.equal((await grace.patch(`/api/v1/handovers/${id}`, { summary: 'changed' }, H)).status, 409);
  await assert.rejects(query(`UPDATE ums_handovers SET summary = 'x' WHERE handover_id = $1`, [id]), /cannot be changed/);
  await query(`UPDATE ums_handovers SET status = 'draft' WHERE handover_id = $1`, [id]); // reopen to test editing a draft
  const ed = await grace.patch(`/api/v1/handovers/${id}`, { summary: 'All households registered. Cash box 12,000 RWF.',
    checklist: [{ item: 'Household register', done: true }], assets: [{ name: 'Register book', quantity: 1 }],
    open_issues: 'Two guest records not dismissed.' }, H);
  assert.equal(ed.status, 200, JSON.stringify(ed.json));
  assert.equal((await grace.patch(`/api/v1/handovers/${id}`, { checklist: [{ nope: 1 }] }, H)).status, 400);
  assert.equal((await grace.post(`/api/v1/handovers/${id}/submit`, {}, H)).status, 201);

  const cell = await as('akagari');
  const succ = await cell.post('/api/v1/leadership/appointments', { unit_id: await unit('isibo', 2), position: 'Isibo', handover_id: id,
    firstname: 'Paul', lastname: 'Next', nid: '1199280012345650', phone: '0788222333', username: 'paul', password: 'paul-pass-1' }, H);
  assert.equal(succ.status, 201, JSON.stringify(succ.json));
  const sector = await as('sector');
  const v = await sector.post(`/api/v1/leadership/${succ.json.data.assignment_id}/verify`, { approve: true, note: 'Verified by sector' }, H);
  assert.equal(v.status, 201, JSON.stringify(v.json));
  assert.equal(v.json.data.ended_assignment_id, isiboAsg);
  assert.match((await as('grace', 'grace-pass-1')).login_result.alert, /not active/);
  const paul = await as('paul', 'paul-pass-1');
  assert.equal((await grace.post(`/api/v1/handovers/${id}/acknowledge`, { remarks: 'x' }, H)).status, 401); // grace's session is dead
  const ack = await paul.post(`/api/v1/handovers/${id}/acknowledge`, { remarks: 'Received the register book; will follow up guests.' }, H);
  assert.equal(ack.status, 201, JSON.stringify(ack.json));
  const done = (await paul.get(`/api/v1/handovers/${id}`)).json.data;
  assert.equal(done.status, 'completed');
  assert.equal(done.assets[0].name, 'Register book');
  const trail = (await query(`SELECT action FROM ums_audit_log WHERE entity = 'handover' AND entity_id = $1 ORDER BY audit_id`, [String(id)])).map((r) => r.action);
  assert.deepEqual(trail.filter((a) => a !== 'handover.edit'), ['handover.create', 'handover.submit', 'handover.submit', 'handover.acknowledge']);
});

test('migrated leaders are verified later; terms can be ended by the level above', async () => {
  const isiboUser = (await query(`SELECT usr_id FROM ums_users WHERE usr_username = 'isibo'`))[0].usr_id;
  const legacy = (await query(`INSERT INTO ums_leadership_assignments (user_id, unit_id, position, status, source)
    VALUES ($1, $2, 'Isibo', 'active', 'legacy') RETURNING assignment_id`, [isiboUser, await unit('isibo', 1)]))[0].assignment_id;
  const admin = await as('sector');
  const unverified = (await admin.get('/api/v1/leadership?unverified=true')).json.data.map((a) => a.assignment_id);
  assert.ok(unverified.includes(legacy));
  assert.equal((await admin.post(`/api/v1/leadership/${legacy}/verify`, { approve: false, note: 'x' }, H)).status, 400);
  assert.equal((await admin.post(`/api/v1/leadership/${legacy}/verify`, { approve: true, note: 'Known leader since 2019' }, H)).status, 201);
  assert.equal((await (await as('isibo')).get('/api/v1/me')).json.data.assignment.assignment_id, legacy);
  const end = await admin.post(`/api/v1/leadership/${legacy}/end`, { reason: 'Resigned' }, H);
  assert.equal(end.status, 201);
  assert.match((await as('isibo')).login_result.alert, /not active/);
});
