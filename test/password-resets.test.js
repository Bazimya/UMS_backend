'use strict';
// Leader-assisted password reset ("Wibagiwe ijambo banga" on the new login page).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { resetDb, startApp, query } = require('./helpers');

let app;
const H = { 'X-UMS-Client': '1' };
const as = async (u, pw) => { const a = app.agent(); a.res = await a.form('/api/page/Login', { username: u, password: pw || require('./helpers').PASSWORDS[u] || 'admin-pw' }); return a; };
const ask = (u) => app.agent().post('/api/v1/public/password-reset', { username: u }, H);
const complete = (body) => app.agent().post('/api/v1/public/password-reset/complete', body, H);
const openReset = async (u) => (await query(`SELECT pr.* FROM ums_password_resets pr JOIN ums_users x ON x.usr_id = pr.user_id
  WHERE x.usr_username = $1 AND pr.status IN ('requested', 'issued')`, [u]))[0];

before(async () => {
  await resetDb();
  for (const [u, r] of [['root', 'SystemAdmin'], ['root2', 'SystemAdmin']]) {
    await query(`INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo)
      SELECT $1, usr_password, (SELECT roles_id FROM ums_roles WHERE roles_name = $2), 1 FROM ums_users WHERE usr_username = 'admin'`, [u, r]);
  }
  app = await startApp();
});
after(async () => { await app.close(); });

test('asking from the login page: no login, same answer whether the account exists or not', async () => {
  const known = await ask('family');
  assert.equal(known.status, 202, JSON.stringify(known.json));
  const unknown = await ask('nobody-here');
  const suspended = await ask('suspended');
  assert.deepEqual([unknown.status, suspended.status], [202, 202]);
  assert.equal(unknown.json.data.message, known.json.data.message);
  assert.equal(suspended.json.data.message, known.json.data.message);
  assert.ok(await openReset('family'));
  assert.equal(await openReset('suspended'), undefined);
  assert.equal((await ask('family')).status, 202);                             // asking again: still one open request
  assert.equal((await query(`SELECT count(*)::int n FROM ums_password_resets`))[0].n, 1);
  assert.equal((await app.agent().post('/api/v1/public/password-reset', { username: 'family' })).status, 403);   // client header
  assert.equal((await app.agent().post('/api/v1/public/password-reset', {}, H)).status, 400);
});

test('only leaders with authority over the person see and act on the request', async () => {
  const id = (await openReset('family')).reset_id;
  const sees = async (u) => (await (await as(u)).get('/api/v1/password-resets')).json.data?.some((r) => r.reset_id === id);
  assert.equal(await sees('isibo'), true);       // isibo of the household
  assert.equal(await sees('admin'), true);       // village of the household
  assert.equal(await sees('akagari'), true);
  assert.equal(await sees('root'), true);
  assert.equal(await sees('admin2'), false);     // another village
  assert.equal(await sees('imibereho'), false);  // committee member: no
  assert.equal((await (await as('family2')).get('/api/v1/password-resets')).status, 403);
  assert.equal((await (await as('admin2')).post(`/api/v1/password-resets/${id}/issue`, { note: 'x' }, H)).status, 404);
  assert.equal((await (await as('isibo')).post('/api/v1/password-resets/abc/issue', { note: 'x' }, H)).status, 404);
  const row = (await (await as('isibo')).get('/api/v1/password-resets')).json.data.find((r) => r.reset_id === id);
  assert.equal(row.firstname, 'Jean'); assert.equal(row.role, 'Family');
  assert.ok(!JSON.stringify(row).match(/"code"|code_hash|identity_note|nid|phone|password/i), JSON.stringify(row));
});

let code;
test('the leader issues a one-time code after checking identity; only its hash is stored', async () => {
  const id = (await openReset('family')).reset_id;
  const isibo = await as('isibo');
  assert.equal((await isibo.post(`/api/v1/password-resets/${id}/issue`, {}, H)).status, 400);   // note required
  const r = await isibo.post(`/api/v1/password-resets/${id}/issue`, { note: 'Saw ID card 1198580012345601 in person' }, H);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  code = r.json.data.code;
  assert.match(code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  const stored = await openReset('family');
  assert.equal(stored.status, 'issued'); assert.notEqual(stored.code_hash, code); assert.match(stored.code_hash, /^\$2[aby]\$/);
  const trail = JSON.stringify(await query(`SELECT details FROM ums_audit_log WHERE action LIKE 'password_reset.%'`));
  assert.ok(!trail.includes(code) && !trail.includes(code.replace('-', '')), 'code must not be logged');
  // the requester's page does not show the code to anyone else
  assert.ok(!(JSON.stringify((await (await as('admin')).get('/api/v1/password-resets')).json)).includes(code));
});

test('the person sets a new password with the code; wrong codes are counted; the code works once', async () => {
  const body = { username: 'family', code: 'AAAA-AAAA', new_password: 'family-new-pw1', confirm_password: 'family-new-pw1' };
  const wrong = await complete(body);
  assert.equal(wrong.status, 400); assert.match(wrong.json.error.message, /wrong or has expired/);
  assert.equal((await openReset('family')).attempts, 1);
  assert.equal((await complete({ ...body, username: 'family2', code })).status, 400);              // someone else's code
  assert.equal((await complete({ ...body, code, confirm_password: 'other-pw-123' })).status, 400);
  assert.equal((await complete({ ...body, code, new_password: 'short', confirm_password: 'short' })).status, 400);
  const ok = await complete({ ...body, code: code.toLowerCase().replace('-', ' ') });                 // forgiving about case and separators
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  assert.ok((await as('family', 'family-new-pw1')).res.json.redirect);
  assert.ok((await as('family', 'family-pw')).res.json.alert);                                     // the old password is gone
  assert.equal((await complete({ ...body, code })).status, 400);                                  // used
  assert.equal((await query(`SELECT status FROM ums_password_resets WHERE status = 'used'`)).length, 1);
  const actions = (await query(`SELECT action FROM ums_audit_log WHERE action LIKE 'password_reset.%' ORDER BY audit_id`)).map((a) => a.action);
  assert.ok(actions.includes('password_reset.issue') && actions.includes('password_reset.complete') && actions.includes('password_reset.wrong_code'));
});

test('five wrong codes cancel the code; expired codes and requests stop working', async () => {
  await ask('family2');
  const id = (await openReset('family2')).reset_id;
  const c = (await (await as('admin2')).post(`/api/v1/password-resets/${id}/issue`, { note: 'Known in person' }, H)).json.data.code;
  const body = { username: 'family2', new_password: 'family2-new-pw', confirm_password: 'family2-new-pw' };
  for (let i = 0; i < 5; i++) await complete({ ...body, code: 'BBBB-BBBB' });
  assert.equal((await complete({ ...body, code: c })).status, 400);
  assert.equal((await query(`SELECT status FROM ums_password_resets WHERE reset_id = $1`, [id]))[0].status, 'expired');
  // a new request and code, left to expire
  await ask('family2');
  const id2 = (await openReset('family2')).reset_id;
  const c2 = (await (await as('admin2')).post(`/api/v1/password-resets/${id2}/issue`, { note: 'Again' }, H)).json.data.code;
  await query(`UPDATE ums_password_resets SET code_expires_at = now() - interval '1 minute' WHERE reset_id = $1`, [id2]);
  assert.equal((await complete({ ...body, code: c2 })).status, 400);
  assert.ok((await as('family2', 'family2-pw')).res.json.redirect);   // password unchanged throughout
});

test('leaders: nobody resets their own account; leaders only by the line above; admin accounts by another admin', async () => {
  await ask('isibo');
  const iso = (await openReset('isibo')).reset_id;
  assert.equal((await (await as('isibo')).post(`/api/v1/password-resets/${iso}/issue`, { note: 'me' }, H)).status, 404);
  assert.equal((await (await as('admin')).post(`/api/v1/password-resets/${iso}/issue`, { note: 'x' }, H)).status, 404);   // OD-03
  const rej = await (await as('akagari')).post(`/api/v1/password-resets/${iso}/reject`, { note: 'Not requested by him (called him)' }, H);
  assert.equal(rej.status, 201);
  assert.equal((await (await as('akagari')).post(`/api/v1/password-resets/${iso}/issue`, { note: 'x' }, H)).status, 409);
  await ask('root');
  const rt = (await openReset('root')).reset_id;
  assert.equal((await (await as('akagari')).get('/api/v1/password-resets')).json.data.some((r) => r.reset_id === rt), false);
  assert.equal((await (await as('root')).post(`/api/v1/password-resets/${rt}/issue`, { note: 'me' }, H)).status, 404);
  assert.equal((await (await as('root2')).post(`/api/v1/password-resets/${rt}/issue`, { note: 'Video call' }, H)).status, 201);
});

test('the request form cannot be used to flood (per address, unknown names included)', async () => {
  let last;
  for (let i = 0; i < 12 && (!last || last.status !== 429); i++) last = await ask('flood-' + i);
  assert.equal(last.status, 429);
});
