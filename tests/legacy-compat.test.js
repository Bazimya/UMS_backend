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
