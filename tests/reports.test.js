'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let env; let srv; let w; let a1; let a2; let b1;
const q = (s, p) => env.db.pool.query(s, p);

before(async () => {
  env = await h.setupDb(); srv = await h.startServer(); w = await h.buildWorld(env, srv);
  const mk = async (leader, over = {}) => { const body = h.adultBody(over); const head = await h.registerHead(leader.client, body); return { ...head, ...(await h.activate(srv, head.code, body)), body }; };
  a1 = await mk(w.isiboA1, { gender: 'MALE', date_of_birth: '1980-01-01' }); a2 = await mk(w.isiboA2); b1 = await mk(w.isiboB1);
  // Isibo A1: a verified head, a spouse with an account, an adult without ID and two children
  await w.isiboA1.client.post(`/api/residents/${a1.residentId}/verify`, { status: 'VERIFIED', note: 'Checked in person' });
  await a1.client.post('/api/household/members', h.adultBody({ relationship: 'SPOUSE', date_of_birth: '1985-05-05' }));
  await a1.client.post('/api/household/members', { first_name: 'No', last_name: 'Id', gender: 'MALE', date_of_birth: '1950-01-01', relationship: 'PARENT' });
  await a1.client.post('/api/household/members', { first_name: 'Kid', last_name: 'One', gender: 'FEMALE', date_of_birth: '2015-01-01', relationship: 'CHILD' });
  await a1.client.post('/api/household/members', { first_name: 'Kid', last_name: 'Two', gender: 'MALE', date_of_birth: '2018-01-01', relationship: 'CHILD' });
  await a1.client.post('/api/visitors', { first_name: 'Vic', last_name: 'V', origin: 'Musanze' });
  await w.isiboA1.client.post('/api/activities', { title: 'Umuganda', date: new Date().toISOString().slice(0, 10), participants: 30, cost: 50000, status: 'COMPLETED' });
  await w.isiboA2.client.post('/api/activities', { title: 'Umuganda 2', date: new Date().toISOString().slice(0, 10), participants: 10, cost: 5000, status: 'COMPLETED' });
  await w.isiboA1.client.post('/api/infrastructure', { category: 'SHOP', name: 'Shop A1' });
  await w.isiboA1.client.post('/api/infrastructure', { category: 'SCHOOL', name: 'School A1' });
  const rq = await a2.client.post('/api/relocations', { to_isibo: w.geo.isiboA1, reason: 'Moving to the neighbouring Isibo' });
  await w.isiboA2.client.post(`/api/relocations/${rq.body.data.id}/review`, { decision: 'APPROVE' });
});
after(async () => { await srv.close(); await env.teardown(); });

const get = (c, path) => c.get(`/api/reports/${path}`);

test('community statistics for an Isibo Leader: exact counts for their own Isibo only', async () => {
  const r = await get(w.isiboA1.client, 'community');
  assert.equal(r.status, 200, r.text);
  const t = r.body.data.total;
  assert.deepEqual(t.households, { active: 1, in_transfer: 0 });
  assert.equal(t.residents.total, 5);
  assert.deepEqual([t.residents.male, t.residents.female], [3, 2]);
  assert.equal(t.residents.children, 2);
  assert.equal(t.residents.adults_with_national_id, 2);
  assert.equal(t.residents.adults_without_national_id, 1);
  assert.deepEqual(t.residents.age_groups, { '0-17': 2, '18-35': 0, '36-59': 2, '60+': 1 });
  assert.deepEqual(t.verification, { verified: 1, awaiting: 4, rejected: 0 });
  assert.equal(t.accounts.with_account, 1, 'the spouse has an invitation but has not activated an account yet');
  assert.deepEqual(t.visitors, { present: 1, arrivals_in_period: 1 });
  assert.deepEqual(t.activities, { count: 1, participants: 30, cost: 50000 });
  assert.deepEqual(t.infrastructure, { total: 2, by_category: { SCHOOL: 1, SHOP: 1 } });
  assert.deepEqual([t.relocations.incoming_open, t.relocations.outgoing_open], [1, 0], 'the household of A2 is moving in');
  assert.equal((await get(w.isiboA1.client, `community?isibo_code=${w.geo.isiboA2}`)).body.data.total.residents.total, 0, 'a filter cannot widen the scope');
  assert.equal(r.body.data.units, undefined, 'no per-unit breakdown unless asked');
});

test('Akagali Leader sees every Isibo of their Akagali; Admin sees the platform; nobody sees personal data', async () => {
  const ak = (await get(w.akagaliA.client, 'community?group_by=isibo')).body.data;
  assert.deepEqual(ak.units.map((u) => u.isibo_code), [w.geo.isiboA1, w.geo.isiboA2]);
  assert.equal(ak.total.residents.total, 6);
  assert.equal(ak.units.find((u) => u.isibo_code === w.geo.isiboA2).relocations.outgoing_open, 1);
  assert.equal((await get(w.akagaliB.client, 'community')).body.data.total.residents.total, 1);
  const all = (await get(w.admin.client, 'community?group_by=isibo')).body.data;
  assert.equal(all.units.length, 3);
  assert.equal(all.total.residents.total, 7);
  for (const text of [JSON.stringify(ak), JSON.stringify(all)]) assert.doesNotMatch(text, /"first_name"|"last_name"|"national_id"|"phone"|"name":/);
  for (const c of [a1.client, srv.newClient()]) assert.ok([401, 403].includes((await get(c, 'community')).status));
  const staff = await h.mkStaff(srv, w.admin.client);
  assert.equal((await get(staff.client, 'community')).status, 403);
  assert.equal((await get(w.akagaliA.client, 'community?days=0')).status, 422);
});

test('CSV exports: flat tables only, spreadsheet-formula safe, same authorisation', async () => {
  const csv = await w.akagaliA.client.download('/api/reports/community?group_by=isibo&format=csv');
  assert.equal(csv.status, 200);
  assert.equal(csv.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.match(csv.headers.get('content-disposition'), /^attachment/);
  const lines = csv.buffer.toString().split('\r\n');
  assert.match(lines[0], /^isibo_code,households,residents,/);
  assert.equal(lines.length, 3, 'header + two Isibo units');
  assert.equal((await get(w.akagaliA.client, 'community?format=csv')).status, 422, 'CSV needs the per-unit view');
  assert.equal((await w.akagaliB.client.download('/api/reports/community?group_by=isibo&format=csv')).buffer.toString().split('\r\n').length, 2, 'only their own unit');
  await w.admin.client.post('/api/admin/elections', { title: '=HYPERLINK("http://evil.example","click")', scope_type: 'ISIBO', scope_id: w.geo.isiboA1, opens_at: new Date(Date.now() - 1000).toISOString(), closes_at: new Date(Date.now() + 86400e3).toISOString(), reason: 'csv injection test' });
  const el = (await w.admin.client.download('/api/reports/elections?format=csv')).buffer.toString();
  assert.match(el, /"'=HYPERLINK\(""http:\/\/evil\.example"",""click""\)"/, 'formulas are neutralised');
  assert.equal((await w.admin.client.get('/api/reports/community?group_by=isibo&format=xml')).status, 422);
});

test('leadership, activity, election, incident and Checking Team reports are scoped to the right audience', async () => {
  const lead = (await get(w.admin.client, 'leadership')).body.data;
  const cellA = lead.find((x) => x.akagali_code === w.geo.cellA);
  assert.equal(cellA.akagali_leaders.ACTIVE, 1);
  assert.equal(cellA.isibo_leaders.ACTIVE, 2);
  assert.equal(cellA.isibo_units_without_active_leader, 0);
  assert.deepEqual((await get(w.akagaliA.client, 'leadership')).body.data.map((x) => x.akagali_code), [w.geo.cellA], 'Akagali Leader: own Akagali');
  assert.equal((await get(w.isiboA1.client, 'leadership')).status, 403, 'leadership reports are for Admin and Akagali Leaders');
  const acts = (await get(w.akagaliA.client, 'activities')).body.data;
  assert.deepEqual(acts.map((x) => [x.isibo_code, x.participants, x.total_cost]), [[w.geo.isiboA1, 30, 50000], [w.geo.isiboA2, 10, 5000]]);
  assert.deepEqual((await get(w.isiboA2.client, 'activities')).body.data.map((x) => x.isibo_code), [w.geo.isiboA2]);
  assert.equal((await get(w.admin.client, 'activities')).status, 403, 'activity records are not for Admin');
  const ee = await get(w.admin.client, 'elections');
  assert.equal(ee.status, 200);
  assert.ok(ee.body.data.every((e) => 'voters_participated' in e && 'consistent' in e) && !JSON.stringify(ee.body).includes('candidate_id'));
  assert.equal((await get(w.isiboA1.client, 'elections')).status, 403);
  const supervisor = await h.mkStaff(srv, w.admin.client, ['INCIDENT_REVIEW']);
  await w.admin.client.post('/api/admin/staff/supervisor', { user_id: supervisor.id, reason: 'Team coordinator' });
  const reporter = await h.mkStaff(srv, w.admin.client, ['INCIDENT_REPORTING']);
  await reporter.client.post('/api/admin/incidents', { category: 'OTHER', title: 'Report fixture', description: 'For the incident report' });
  const inc = (await get(supervisor.client, 'incidents')).body.data;
  assert.equal(inc.total, 1);
  assert.deepEqual(inc.by_status, [{ status: 'REPORTED', n: 1 }]);
  assert.equal((await get(w.akagaliA.client, 'incidents')).status, 403);
  const team = (await get(supervisor.client, 'checking-team')).body.data;
  assert.equal(team.staff.find((s) => s.status === 'ACTIVE').n, 3, 'the earlier plain staff member, the supervisor and the reporter');
  assert.ok(team.responsibilities.some((r) => r.responsibility === 'INCIDENT_REPORTING'));
  assert.equal((await get(reporter.client, 'checking-team')).status, 403, 'ordinary staff do not see team reports');
  assert.equal((await get(w.admin.client, 'incidents?from=2999-01-01')).body.data.total, 0);
  assert.equal((await get(w.admin.client, 'incidents?from=nope')).status, 422);
});

test('the Admin dashboard now shows real household and resident counts', async () => {
  const d = (await w.admin.client.get('/api/admin/dashboard')).body.data;
  assert.deepEqual(d.households, { active: 2, in_transfer: 1 }, 'A1, B1 active; the household of A2 is in transfer');
  assert.equal(d.residents.registered, 7);
  assert.equal(d.residents.verified, 1);
});

test('incident evidence: the reporter and the assigned reviewer attach files; only people who can see the incident read them', async () => {
  const reporter = await h.mkStaff(srv, w.admin.client, ['INCIDENT_REPORTING']);
  const reviewer = await h.mkStaff(srv, w.admin.client, ['INCIDENT_REVIEW']);
  const stranger = await h.mkStaff(srv, w.admin.client, ['INCIDENT_REVIEW']);
  const inc = (await reporter.client.post('/api/admin/incidents', { category: 'OTHER', title: 'Evidence test', description: 'Photos attached' })).body.data;
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(80, 3)]);
  const up = (c) => c.upload('/api/attachments', { owner_type: 'INCIDENT', owner_id: inc.id }, { buffer: jpg, name: 'photo.jpg', type: 'image/jpeg' });
  const first = await up(reporter.client);
  assert.equal(first.status, 201, first.text);
  assert.equal((await up(stranger.client)).status, 404, 'staff who cannot see the incident cannot attach');
  await w.admin.client.post(`/api/admin/incidents/${inc.id}/assign`, { assignee_id: reviewer.id });
  assert.equal((await up(reviewer.client)).status, 201, 'the assigned reviewer adds evidence');
  assert.equal((await reviewer.client.download(`/api/attachments/${first.body.data.id}`)).status, 200);
  assert.equal((await stranger.client.download(`/api/attachments/${first.body.data.id}`)).status, 404);
  assert.equal((await w.isiboA1.client.download(`/api/attachments/${first.body.data.id}`)).status, 404, 'leaders have nothing to do with incidents');
  assert.equal((await w.admin.client.get(`/api/attachments?owner_type=INCIDENT&owner_id=${inc.id}`)).body.data.length, 2);
  await w.senior.post(`/api/admin/incidents/${inc.id}/decision`, { status: 'RESOLVED', decision: 'Handled' });
  assert.equal((await up(reporter.client)).status, 404, 'no new evidence once resolved');
});
