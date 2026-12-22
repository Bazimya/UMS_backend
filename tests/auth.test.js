'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let env; let srv; let w;
before(async () => { env = await h.setupDb(); srv = await h.startServer(); w = await h.buildWorld(env, srv); });
after(async () => { await srv.close(); await env.teardown(); });

test('protected endpoints reject anonymous callers with 401', async () => {
  const anon = srv.newClient();
  for (const path of ['/api/auth/me', '/api/admin/leaders', '/api/admin/staff', '/api/admin/elections', '/api/admin/incidents',
    '/api/admin/dashboard', '/api/admin/audit-logs', '/api/admin/admins', '/api/approvals']) {
    const r = await anon.get(path);
    assert.equal(r.status, 401, path);
    assert.equal(r.body.error.code, 'UNAUTHENTICATED');
  }
  assert.equal((await anon.post('/api/admin/leaders', {})).status, 401);
});

test('login works, returns the profile and never exposes passwords or hashes', async () => {
  const c = srv.newClient();
  const r = await c.login(w.seniorName);
  assert.equal(r.status, 200);
  assert.equal(r.body.data.username, w.seniorName);
  assert.ok(r.body.data.permissions.includes('admin.account.manage'));
  assert.deepEqual(r.body.data.roles.map((x) => x.role), ['SENIOR_ADMIN']);
  const me = await c.get('/api/auth/me');
  assert.equal(me.status, 200);
  for (const text of [r.text, me.text]) assert.doesNotMatch(text, /(\$2[aby]\$|"password"|usr_password|hash)/i);
  // the session cookie must not contain the user's credentials either
  assert.doesNotMatch([...c.cookies.values()].join(' '), /Test-passw0rd/);
});

test('wrong password, unknown user and malformed bodies are rejected without revealing which part was wrong', async () => {
  const c = srv.newClient();
  const a = await c.login(w.seniorName, 'Wrong-password-1');
  const b = await c.login('nobody-' + h.uniq('x'), 'Wrong-password-1');
  assert.equal(a.status, 401);
  assert.equal(b.status, 401);
  assert.deepEqual(a.body, b.body);
  assert.equal((await c.post('/api/auth/login', {})).status, 422);
  assert.equal((await c.call('POST', '/api/auth/login', '{not json')).status, 400);
  assert.equal((await c.post('/api/auth/login', { username: { $ne: 1 }, password: ['x'] })).status, 422);
});

test('a legacy session (userid) does not grant access to the new Admin API', async () => {
  const c = srv.newClient();
  c.cookies.set('ci_session', 'forged');
  assert.equal((await c.get('/api/admin/dashboard')).status, 401);
});

test('login is throttled after repeated failures', async () => {
  const c = srv.newClient();
  const name = h.uniq('throttle');
  let last;
  for (let i = 0; i < 9; i += 1) last = await c.login(name, 'Wrong-password-1');
  assert.equal(last.status, 429);
});

test('a deactivated account loses access immediately, even with a valid session cookie', async () => {
  const staff = h.person();
  assert.equal((await w.admin.client.post('/api/admin/staff', { ...staff, reason: 'fixture' })).status, 201);
  const c = srv.newClient();
  assert.equal((await c.login(staff.username)).status, 200);
  assert.equal((await c.get('/api/auth/me')).status, 200);
  const found = await w.admin.client.get(`/api/admin/staff?q=${staff.username}`);
  assert.equal(found.status, 200, found.text);
  const id = found.body.data[0].user_id;
  assert.equal((await w.admin.client.post(`/api/admin/staff/${id}/deactivate`, { reason: 'left the team' })).status, 200);
  assert.equal((await c.get('/api/auth/me')).status, 401, 'existing session must stop working');
  assert.equal((await srv.newClient().login(staff.username)).status, 401, 'and a new login must fail');
});

test('own profile: only permitted fields change; status, roles and username cannot be injected', async () => {
  const u = await w.mkAdmin('ADMIN');
  const r = await u.client.patch('/api/auth/me', { first_name: 'Changed', status: 'SUSPENDED', username: 'hacker', roles: ['SENIOR_ADMIN'], national_id: '1234567890123456' });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.first_name, 'Changed');
  assert.equal(r.body.data.username, u.username);
  assert.equal(r.body.data.status, 'ACTIVE');
  assert.deepEqual(r.body.data.roles.map((x) => x.role), ['ADMIN']);
  assert.equal((await u.client.patch('/api/auth/me', { phone: 'abc' })).status, 422);
});

test('password change requires the current password, enforces the policy and is audited without the secret', async () => {
  const u = await w.mkAdmin('ADMIN');
  assert.equal((await u.client.post('/api/auth/me/password', { current_password: 'Wrong-password-1', new_password: 'Another-pass-123' })).status, 403);
  assert.equal((await u.client.post('/api/auth/me/password', { current_password: h.PASSWORD, new_password: 'short1' })).status, 422);
  assert.equal((await u.client.post('/api/auth/me/password', { current_password: h.PASSWORD, new_password: 'onlyletterspassword' })).status, 422);
  assert.equal((await u.client.post('/api/auth/me/password', { current_password: h.PASSWORD, new_password: 'Another-pass-123' })).status, 200);
  assert.equal((await srv.newClient().login(u.username, h.PASSWORD)).status, 401);
  assert.equal((await srv.newClient().login(u.username, 'Another-pass-123')).status, 200);
  const logs = await env.db.pool.query(`SELECT * FROM ums_audit_logs WHERE audit_action = 'PASSWORD_CHANGED'`);
  assert.ok(logs.rowCount >= 1);
  assert.doesNotMatch(JSON.stringify(logs.rows), /Another-pass|\$2[aby]\$/);
  const stored = (await env.db.pool.query('SELECT usr_password FROM ums_users WHERE usr_username = $1', [u.username])).rows[0].usr_password;
  assert.match(stored, /^\$2[aby]\$/, 'passwords are stored as bcrypt hashes');
});

test('Admin account management: only a Senior Admin creates admins and changes their status', async () => {
  const input = { ...h.person({ role: 'ADMIN' }), reason: 'new colleague' };
  assert.equal((await w.admin.client.post('/api/admin/admins', input)).status, 403, 'an ordinary Admin cannot create admins');
  const created = await w.senior.post('/api/admin/admins', input);
  assert.equal(created.status, 201);
  assert.doesNotMatch(created.text, /password|\$2[aby]\$/i);
  assert.equal((await w.senior.post('/api/admin/admins', input)).status, 409, 'duplicate username');
  assert.equal((await w.admin.client.get('/api/admin/admins')).status, 200, 'but an Admin may view the list');
  const id = created.body.data.user_id;
  assert.equal((await w.admin.client.patch(`/api/admin/admins/${id}/status`, { status: 'INACTIVE', reason: 'trying' })).status, 403);
  assert.equal((await w.senior.patch(`/api/admin/admins/${id}/status`, { status: 'INACTIVE' })).status, 422, 'a reason is mandatory');
  assert.equal((await w.senior.patch(`/api/admin/admins/${id}/status`, { status: 'INACTIVE', reason: 'on leave' })).status, 200);
  assert.equal((await srv.newClient().login(input.username)).status, 401);
  // nobody changes their own status, and the last Senior Admin cannot be removed
  const me = (await w.senior.get('/api/auth/me')).body.data.user_id;
  assert.equal((await w.senior.patch(`/api/admin/admins/${me}/status`, { status: 'INACTIVE', reason: 'self lockout' })).status, 403);
  const other = await w.mkAdmin('SENIOR_ADMIN');
  const otherId = (await other.client.get('/api/auth/me')).body.data.user_id;
  assert.equal((await w.senior.patch(`/api/admin/admins/${otherId}/status`, { status: 'SUSPENDED', reason: 'rotation' })).status, 200, 'a second Senior Admin exists, so this is allowed');
  assert.equal((await other.client.get('/api/auth/me')).status, 401);
});

test('privilege escalation is not possible through the API surface', async () => {
  const hh = await w.mkLeader('ISIBO_LEADER', { isibo_code: w.geo.isiboA1 });
  for (const path of ['/api/admin/leaders', '/api/admin/staff', '/api/admin/admins', '/api/admin/dashboard', '/api/admin/audit-logs', '/api/admin/elections']) {
    assert.equal((await hh.client.get(path)).status, 403, `Isibo Leader must not read ${path}`);
  }
  assert.equal((await hh.client.post('/api/admin/leaders', { ...h.person({ role: 'AKAGALI_LEADER', akagali_code: 101 }), reason: 'escalate' })).status, 403);
});
