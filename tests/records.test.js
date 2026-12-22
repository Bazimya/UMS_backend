'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let env; let srv; let w; let a1; let a1b; let a2; let b1;
const q = (s, p) => env.db.pool.query(s, p);
before(async () => {
  env = await h.setupDb(); srv = await h.startServer(); w = await h.buildWorld(env, srv);
  const mk = async (leader) => { const body = h.adultBody(); const head = await h.registerHead(leader.client, body); return { ...head, ...(await h.activate(srv, head.code, body)) }; };
  a1 = await mk(w.isiboA1); a1b = await mk(w.isiboA1); a2 = await mk(w.isiboA2); b1 = await mk(w.isiboB1);
});
after(async () => { await srv.close(); await env.teardown(); });

test('visitors: the household registers and marks departure; leaders read their jurisdiction with masked IDs; nobody else sees them', async () => {
  const nid = h.nid();
  const r = await a1.client.post('/api/visitors', { first_name: 'Vic', last_name: 'Visitor', phone: '0788555444', origin: 'Musanze', national_id: nid });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.body.data.status, 'PRESENT');
  assert.equal(r.body.data.national_id, nid, 'the household sees what it entered');
  const id = r.body.data.id;
  assert.equal((await a1.client.post('/api/visitors', { first_name: 'X', last_name: 'Y', origin: 'Z', arrived_at: new Date(Date.now() + 864e5).toISOString() })).status, 422, 'no future arrivals');
  assert.equal((await a1.client.post('/api/visitors', { first_name: '', last_name: 'Y', origin: 'Z' })).status, 422);
  assert.equal((await w.isiboA1.client.post('/api/visitors', { first_name: 'L', last_name: 'L', origin: 'Z' })).status, 403, 'leaders do not register visitors');
  const lead = (await w.isiboA1.client.get(`/api/visitors/${id}`)).body.data;
  assert.equal(lead.national_id, '************' + nid.slice(-4));
  assert.equal((await w.akagaliA.client.get(`/api/visitors/${id}`)).status, 200);
  for (const [who, c] of [['other Isibo leader', w.isiboA2.client], ['other Akagali leader', w.akagaliB.client], ['other household', a1b.client]]) assert.equal((await c.get(`/api/visitors/${id}`)).status, 404, who);
  assert.equal((await w.admin.client.get('/api/visitors')).status, 403, 'visitor details are not for Admin');
  assert.equal((await srv.newClient().get('/api/visitors')).status, 401);
  assert.ok((await a1b.client.get('/api/visitors')).body.data.every((x) => x.id !== id), 'households list only their own visitors');
  assert.equal((await w.isiboA2.client.get('/api/visitors?limit=100')).body.data.some((x) => x.id === id), false);
  assert.equal((await a1b.client.post(`/api/visitors/${id}/depart`)).status, 404, 'only the hosting household marks departure');
  assert.equal((await w.isiboA1.client.post(`/api/visitors/${id}/depart`)).status, 403);
  const d = await a1.client.post(`/api/visitors/${id}/depart`);
  assert.equal(d.status, 200);
  assert.equal(d.body.data.status, 'DEPARTED');
  assert.ok(d.body.data.departed_at);
  assert.equal((await a1.client.post(`/api/visitors/${id}/depart`)).status, 409);
  assert.equal((await w.isiboA1.client.get('/api/visitors?status=DEPARTED&limit=100')).body.data.some((x) => x.id === id), true, 'history is kept');
  assert.equal((await w.isiboA1.client.get('/api/visitors?status=PRESENT&limit=100')).body.data.some((x) => x.id === id), false);
  assert.ok((await q(`SELECT 1 FROM ums_audit_logs WHERE audit_action = 'VISITOR_DEPARTED' AND audit_entity_id = $1`, [String(id)])).rowCount);
  assert.doesNotMatch(JSON.stringify((await q(`SELECT * FROM ums_audit_logs WHERE audit_action = 'VISITOR_REGISTERED'`)).rows), new RegExp(nid), 'IDs are not copied into the audit log');
});

test('activities (Umuganda): leaders record them in their jurisdiction, residents read their Isibo, costs and photos, history', async () => {
  const body = { title: 'Road repair Umuganda', description: 'Repair of the access road', date: '2026-12-20', achievements: 'Foundation completed', participants: 42, women: 20, men: 15, youth: 7, cost: 120000, cost_note: 'Gravel and tools', status: 'COMPLETED' };
  const r = await w.isiboA1.client.post('/api/activities', body);
  assert.equal(r.status, 201, r.text);
  assert.equal(r.body.data.isibo_code, w.geo.isiboA1, 'the Isibo is the leader\'s own');
  assert.equal(r.body.data.cost, 120000);
  const id = r.body.data.id;
  assert.equal((await w.isiboA1.client.post('/api/activities', { ...body, isibo_code: w.geo.isiboA2 })).status, 403, 'another Isibo');
  assert.equal((await w.isiboA1.client.post('/api/activities', { ...body, date: '20-12-2026' })).status, 422);
  assert.equal((await w.isiboA1.client.post('/api/activities', { ...body, cost: -5 })).status, 422);
  assert.equal((await w.isiboA1.client.post('/api/activities', { ...body, participants: 'many' })).status, 422);
  assert.equal((await a1.client.post('/api/activities', body)).status, 403, 'residents do not record activities');
  assert.equal((await w.admin.client.post('/api/activities', { ...body, isibo_code: w.geo.isiboA1 })).status, 403);
  // an Akagali Leader works across their own Akagali, naming the Isibo
  assert.equal((await w.akagaliA.client.post('/api/activities', body)).status, 422, 'must name the Isibo');
  assert.equal((await w.akagaliA.client.post('/api/activities', { ...body, isibo_code: w.geo.isiboA2 })).status, 201);
  assert.equal((await w.akagaliA.client.post('/api/activities', { ...body, isibo_code: w.geo.isiboB1 })).status, 403, 'not another Akagali');
  // reading
  assert.equal((await a1.client.get(`/api/activities/${id}`)).status, 200, 'resident of the same Isibo');
  assert.equal((await a1b.client.get(`/api/activities/${id}`)).status, 200);
  assert.equal((await a2.client.get(`/api/activities/${id}`)).status, 404, 'resident of another Isibo');
  assert.equal((await b1.client.get(`/api/activities/${id}`)).status, 404);
  assert.equal((await w.akagaliA.client.get(`/api/activities/${id}`)).status, 200);
  assert.equal((await w.akagaliB.client.get(`/api/activities/${id}`)).status, 404);
  assert.equal((await w.isiboA2.client.get(`/api/activities/${id}`)).status, 404);
  assert.ok((await a1.client.get('/api/activities?limit=100')).body.data.every((x) => x.isibo_code === w.geo.isiboA1));
  assert.ok((await w.akagaliA.client.get('/api/activities?limit=100')).body.data.length >= 2);
  assert.equal((await w.akagaliA.client.get(`/api/activities?akagali_code=${w.geo.cellB}`)).body.data.length, 0);
  assert.equal((await w.isiboA1.client.get('/api/activities?from=2026-12-01&to=2026-12-31&status=COMPLETED')).body.data.length, 1);
  // update + audit with old/new
  assert.equal((await a1.client.patch(`/api/activities/${id}`, { participants: 1 })).status, 403);
  assert.equal((await w.isiboA2.client.patch(`/api/activities/${id}`, { participants: 1 })).status, 404);
  const up = await w.isiboA1.client.patch(`/api/activities/${id}`, { participants: 45, achievements: 'Foundation and walls', reason: 'Final count' });
  assert.equal(up.body.data.participants, 45);
  const log = (await q(`SELECT * FROM ums_audit_logs WHERE audit_action = 'ACTIVITY_UPDATED' AND audit_entity_id = $1`, [String(id)])).rows[0];
  assert.equal(log.audit_old.participants, 42);
  assert.equal(log.audit_new.participants, 45);
  // photos
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 1)]);
  const ph = await w.isiboA1.client.upload('/api/attachments', { owner_type: 'ACTIVITY', owner_id: id }, { buffer: png, name: 'site.png', type: 'image/png' });
  assert.equal(ph.status, 201, ph.text);
  assert.equal((await a1.client.upload('/api/attachments', { owner_type: 'ACTIVITY', owner_id: id }, { buffer: png, name: 'x.png', type: 'image/png' })).status, 404, 'residents cannot add photos');
  assert.equal((await a1.client.download(`/api/attachments/${ph.body.data.id}`)).status, 200, 'residents of the Isibo can see them');
  assert.equal((await a2.client.download(`/api/attachments/${ph.body.data.id}`)).status, 404);
  assert.equal((await w.isiboA1.client.get(`/api/activities/${id}`)).body.data.photos.length, 1);
});

test('infrastructure: a newly opened shop registered by the Isibo Leader is findable by residents of the Akagali, not of other Akagali', async () => {
  const cats = await w.isiboA1.client.get('/api/infrastructure/categories');
  assert.ok(cats.body.data.some((c) => c.code === 'SHOP'));
  const r = await w.isiboA1.client.post('/api/infrastructure', { category: 'SHOP', name: 'Kabuye General Store', owner: 'M. Uwase', contact: '0788111999', description: 'Groceries and phone credit' });
  assert.equal(r.status, 201, r.text);
  const id = r.body.data.id;
  assert.equal(r.body.data.isibo.code, w.geo.isiboA1);
  assert.equal((await w.isiboA1.client.post('/api/infrastructure', { category: 'NOPE', name: 'x' })).status, 404);
  assert.equal((await w.isiboA1.client.post('/api/infrastructure', { category: 'SHOP', name: '' })).status, 422);
  assert.equal((await w.isiboA1.client.post('/api/infrastructure', { category: 'SHOP', name: 'Elsewhere', isibo_code: w.geo.isiboA2 })).status, 403);
  assert.equal((await a1.client.post('/api/infrastructure', { category: 'SHOP', name: 'Resident shop' })).status, 403, 'residents cannot create records');
  assert.equal((await w.akagaliA.client.post('/api/infrastructure', { category: 'SCHOOL', name: 'Primary School', isibo_code: w.geo.isiboA2 })).status, 201, 'Akagali Leader works across the Akagali');
  assert.equal((await w.akagaliA.client.post('/api/infrastructure', { category: 'SCHOOL', name: 'Other Akagali School', isibo_code: w.geo.isiboB1 })).status, 403);
  // visibility
  const find = (c, qs = '') => c.get(`/api/infrastructure?limit=100${qs}`);
  assert.ok((await find(a1.client)).body.data.some((x) => x.id === id), 'same Isibo');
  assert.ok((await find(a2.client)).body.data.some((x) => x.id === id), 'wider district: another Isibo of the same Akagali');
  assert.ok(!(await find(b1.client)).body.data.some((x) => x.id === id), 'other Akagali');
  assert.equal((await b1.client.get(`/api/infrastructure/${id}`)).status, 404);
  assert.ok((await find(w.admin.client)).body.data.some((x) => x.id === id));
  assert.equal((await find(w.akagaliB.client)).body.data.some((x) => x.id === id), false);
  assert.ok((await find(a2.client, '&category=SHOP&q=store')).body.data.some((x) => x.id === id));
  assert.ok(!(await find(a2.client, '&category=SCHOOL&q=store')).body.data.some((x) => x.id === id));
  // update, close, history
  assert.equal((await a1.client.patch(`/api/infrastructure/${id}`, { name: 'Hacked' })).status, 403);
  assert.equal((await w.isiboA2.client.patch(`/api/infrastructure/${id}`, { name: 'Hacked' })).status, 404, 'a leader of another Isibo neither sees nor changes it');
  assert.equal((await w.isiboA1.client.patch(`/api/infrastructure/${id}`, { contact: '0788222000', reason: 'New phone' })).status, 200);
  assert.equal((await w.isiboA1.client.patch(`/api/infrastructure/${id}`, { status: 'CLOSED', reason: 'Shop closed down' })).body.data.status, 'CLOSED');
  assert.ok(!(await find(a1.client)).body.data.some((x) => x.id === id), 'closed records leave the default listing');
  assert.ok((await find(a1.client, '&status=CLOSED')).body.data.some((x) => x.id === id), 'but are kept');
  const hist = await w.isiboA1.client.get(`/api/infrastructure/${id}/history`);
  assert.deepEqual(hist.body.data.map((x) => x.action).reverse(), ['INFRASTRUCTURE_CREATED', 'INFRASTRUCTURE_UPDATED', 'INFRASTRUCTURE_CLOSED']);
  assert.equal((await b1.client.get(`/api/infrastructure/${id}/history`)).status, 403, 'residents do not read change history');
  assert.equal((await w.isiboB1.client.get(`/api/infrastructure/${id}/history`)).status, 404, 'leaders of another Akagali learn nothing');
  const png = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 2)]);
  assert.equal((await w.isiboA1.client.upload('/api/attachments', { owner_type: 'INFRASTRUCTURE', owner_id: id }, { buffer: png, name: 'shop.jpg', type: 'image/jpeg' })).status, 201);
});

test('announcements and posts: audiences, resident posts bound to their own Isibo, private replies, closing and moderation', async () => {
  // official announcements
  const an = await w.isiboA1.client.post('/api/posts', { kind: 'ANNOUNCEMENT', title: 'Water cut on Friday', body: 'No water from 8 to 12.' });
  assert.equal(an.status, 201, an.text);
  assert.deepEqual(an.body.data.scope, { type: 'ISIBO', id: w.geo.isiboA1 });
  assert.equal((await w.isiboA1.client.post('/api/posts', { kind: 'ANNOUNCEMENT', title: 'x', body: 'y', scope_type: 'ISIBO', scope_id: w.geo.isiboA2 })).status, 403);
  assert.equal((await w.isiboA1.client.post('/api/posts', { kind: 'ANNOUNCEMENT', title: 'x', body: 'y', scope_type: 'PLATFORM' })).status, 403, 'leaders cannot address the whole platform');
  assert.equal((await w.isiboA1.client.post('/api/posts', { kind: 'FOUND_ITEM', title: 'x', body: 'y' })).status, 403, 'leaders publish announcements; residents post notices');
  assert.equal((await a1.client.post('/api/posts', { kind: 'ANNOUNCEMENT', title: 'fake', body: 'fake' })).status, 403, 'a resident cannot publish an official announcement');
  const ak = await w.akagaliA.client.post('/api/posts', { kind: 'ANNOUNCEMENT', title: 'Akagali meeting', body: 'Saturday at 9', scope_type: 'AKAGALI', scope_id: w.geo.cellA });
  assert.equal(ak.status, 201);
  assert.equal((await w.akagaliA.client.post('/api/posts', { kind: 'ANNOUNCEMENT', title: 'x', body: 'y', scope_type: 'AKAGALI', scope_id: w.geo.cellB })).status, 403);
  const pf = await w.admin.client.post('/api/posts', { kind: 'ANNOUNCEMENT', title: 'National holiday', body: 'Offices closed', scope_type: 'PLATFORM' });
  assert.equal(pf.status, 201);
  const ids = (c) => c.get('/api/posts?limit=100').then((r) => r.body.data.map((x) => x.id));
  const [r1, r1b, r2, rb] = await Promise.all([ids(a1.client), ids(a1b.client), ids(a2.client), ids(b1.client)]);
  assert.ok(r1.includes(an.body.data.id) && r1.includes(ak.body.data.id) && r1.includes(pf.body.data.id));
  assert.ok(r1b.includes(an.body.data.id), 'same Isibo');
  assert.ok(!r2.includes(an.body.data.id), 'resident of another Isibo does not see an Isibo announcement');
  assert.ok(r2.includes(ak.body.data.id), 'but sees the Akagali one');
  assert.ok(!rb.includes(an.body.data.id) && !rb.includes(ak.body.data.id) && rb.includes(pf.body.data.id), 'other Akagali sees only the platform-wide announcement');
  assert.equal((await b1.client.get(`/api/posts/${an.body.data.id}`)).status, 404);
  assert.equal((await a1.client.post(`/api/posts/${an.body.data.id}/replies`, { body: 'thanks' })).status, 409, 'announcements take no replies');
  // community posts
  const fi = await a1.client.post('/api/posts', { kind: 'FOUND_ITEM', title: 'Found: blue bag near the market', body: 'Call me to describe it', scope_type: 'PLATFORM' });
  assert.equal(fi.status, 201);
  assert.deepEqual(fi.body.data.scope, { type: 'ISIBO', id: w.geo.isiboA1 }, 'the audience is forced to the author\'s own Isibo');
  const pid = fi.body.data.id;
  assert.ok((await ids(a1b.client)).includes(pid));
  assert.ok(!(await ids(a2.client)).includes(pid), 'other Isibo');
  assert.ok((await ids(w.isiboA1.client)).includes(pid) && (await ids(w.akagaliA.client)).includes(pid), 'responsible leaders');
  assert.ok(!(await ids(w.isiboA2.client)).includes(pid));
  assert.equal((await a2.client.post(`/api/posts/${pid}/replies`, { body: 'I want it' })).status, 404);
  const rp = await a1b.client.post(`/api/posts/${pid}/replies`, { body: 'That bag is mine, my number is 0788000999' });
  assert.equal(rp.status, 201, rp.text);
  assert.equal((await a1.client.get(`/api/posts/${pid}/replies`)).body.data.length, 1, 'the author sees replies');
  assert.equal((await a1b.client.get(`/api/posts/${pid}/replies`)).body.data.length, 1, 'the replier sees their own');
  const third = await h.activate(srv, (await h.registerHead(w.isiboA1.client, h.adultBody())).code, (await q('SELECT res_national_id AS national_id, res_dob::text AS date_of_birth FROM ums_residents ORDER BY res_id DESC LIMIT 1')).rows[0]);
  assert.equal((await third.client.get(`/api/posts/${pid}/replies`)).body.data.length, 0, 'other residents do not see contact details in replies');
  assert.equal((await w.isiboA1.client.get(`/api/posts/${pid}/replies`)).body.data.length, 1, 'the Isibo Leader can see it (moderation)');
  assert.equal((await w.isiboA2.client.get(`/api/posts/${pid}/replies`)).status, 404);
  assert.equal((await a1b.client.post(`/api/posts/${pid}/close`)).status, 403, 'only the author or a responsible leader closes');
  assert.equal((await a1.client.post(`/api/posts/${pid}/close`)).body.data.status, 'CLOSED');
  assert.equal((await a1b.client.post(`/api/posts/${pid}/replies`, { body: 'late' })).status, 404, 'a closed post is no longer open to other residents');
  assert.equal((await a1.client.post(`/api/posts/${pid}/close`)).status, 409);
  // moderation
  const bad = (await a1.client.post('/api/posts', { kind: 'NOTICE', title: 'Spam', body: 'buy now' })).body.data.id;
  assert.equal((await w.isiboA1.client.post(`/api/posts/${bad}/hide`, {})).status, 422, 'a reason is required');
  assert.equal((await w.isiboA2.client.post(`/api/posts/${bad}/hide`, { reason: 'not my Isibo' })).status, 404);
  assert.equal((await a1b.client.post(`/api/posts/${bad}/hide`, { reason: 'residents cannot moderate' })).status, 403);
  assert.equal((await w.isiboA1.client.post(`/api/posts/${bad}/hide`, { reason: 'Commercial spam' })).body.data.status, 'HIDDEN');
  assert.ok(!(await ids(a1b.client)).includes(bad), 'hidden from residents');
  assert.ok((await ids(a1.client)).includes(bad), 'but the author still sees it');
  assert.equal((await q('SELECT count(*)::int n FROM ums_posts WHERE post_id = $1', [bad])).rows[0].n, 1, 'never deleted');
  assert.equal((await srv.newClient().get('/api/posts')).status, 401);
  const staff = await h.mkStaff(srv, w.admin.client);
  assert.equal((await staff.client.get('/api/posts')).status, 403);
});
