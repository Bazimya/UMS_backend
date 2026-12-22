'use strict';
// Regression tests for the migrated CodeIgniter behaviour (/api/page/...). They must keep passing through every phase.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { resetDb, startApp, query } = require('./helpers');

let app; let fx;
before(async () => { fx = await resetDb(); app = await startApp(); });
after(async () => { await app.close(); });

test('login: each role is redirected to its home', async () => {
  const cases = { admin: '/Umudugudu', isibo: '/Isibo', akagari: '/Akagari', family: '/' };
  for (const [u, home] of Object.entries(cases)) {
    const r = await app.agent().login(u);
    assert.equal(r.status, 200);
    assert.equal(r.json.redirect, home, u);
    assert.ok(r.json.session.userid, u);
  }
});

test('login: wrong password and unknown user are rejected', async () => {
  for (const body of [{ username: 'admin', password: 'nope' }, { username: 'ghost', password: 'x' }]) {
    const r = await app.agent().form('/api/page/Login', body);
    assert.equal(r.json.alert, 'Invalid Username / Password, Try again');
    assert.deepEqual(r.json.session, {});
  }
});

test('guarded pages redirect to /Login without a session', async () => {
  for (const p of ['/api/page/Umudugudu', '/api/page/Isibo/imiryango', '/api/page/Family/umuryango', '/api/page/Akagari/abaturage']) {
    const r = await app.agent().get(p);
    assert.equal(r.json.redirect, '/Login', p);
  }
});

test('logout clears the session', async () => {
  const a = app.agent();
  await a.login('admin');
  await a.get('/api/page/Logout');
  assert.equal((await a.get('/api/page/Umudugudu')).json.redirect, '/Login');
});

test('village admin pages load data', async () => {
  const a = app.agent(); await a.login('admin');
  const fam = await a.get('/api/page/Umudugudu/imiryango');
  assert.equal(fam.json.data.data.length, 1);
  const komite = await a.get('/api/page/Umudugudu/abagize_komite');
  assert.ok(komite.json.data.admin.length >= 2);
  const fam1 = await a.get('/api/page/Umudugudu/kureba_umuryango/' + fx.leaderId);
  assert.equal(fam1.json.data.data.length, 2);
  for (const p of ['umuganda', 'akagoroba', 'abashyitsi', 'amatangazo', 'urubyiruko']) {
    const r = await a.get('/api/page/Umudugudu/' + p);
    assert.equal(r.status, 200, p); assert.equal(r.json.error, undefined, p);
  }
});

test('password change affects only the logged-in user', async () => {
  const before = await query('SELECT usr_username, usr_password, usr_isibo FROM ums_users ORDER BY usr_id');
  const a = app.agent(); await a.login('admin');
  const bad = await a.form('/api/page/Umudugudu/guhindura_umwirondoro', { newpassword: 'a', password: 'b', submit: 'HINDURA' });
  assert.match(bad.json.alert, /do not match/);
  const ok = await a.form('/api/page/Umudugudu/guhindura_umwirondoro', { newpassword: 'new-admin-pw', password: 'new-admin-pw', submit: 'HINDURA' });
  assert.equal(ok.json.alert, 'Password changed');
  const afterRows = await query('SELECT usr_username, usr_password, usr_isibo FROM ums_users ORDER BY usr_id');
  for (let i = 0; i < before.length; i++) {
    assert.equal(afterRows[i].usr_isibo, before[i].usr_isibo);
    if (before[i].usr_username === 'admin') assert.notEqual(afterRows[i].usr_password, before[i].usr_password);
    else assert.equal(afterRows[i].usr_password, before[i].usr_password);
  }
  assert.equal((await app.agent().form('/api/page/Login', { username: 'admin', password: 'new-admin-pw' })).json.redirect, '/Umudugudu');
  await a.form('/api/page/Umudugudu/guhindura_umwirondoro', { newpassword: 'admin-pw', password: 'admin-pw', submit: 'HINDURA' });
});

test('isibo leader: family register list, member add', async () => {
  const a = app.agent(); await a.login('isibo');
  const r = await a.get('/api/page/Isibo/imiryango');
  assert.equal(r.json.data.data.length, 1);
  await a.form('/api/page/Isibo/kureba_umuryango/' + fx.leaderId, {
    save: '1', id: fx.leaderId, fname: 'New', lname: 'Member', tel: '0780000099', nid: '1201080012345699', email: 'n@example.org',
    dob: '2010-01-01', isano: 'child', sex: 'male', ins: 1 });
  const members = await query('SELECT mbr_nid FROM ums_members WHERE mbr_leader_id = $1 ORDER BY mbr_member_id', [fx.leaderId]);
  assert.equal(members.length, 3);
  assert.equal(members[2].mbr_nid, '1201080012345699'); // 16-digit NID survives (migration 002)
});

test('akagari: cell-wide pages', async () => {
  const a = app.agent(); await a.login('akagari');
  const idx = await a.get('/api/page/Akagari');
  assert.equal(idx.json.error, undefined);
  const ab = await a.get('/api/page/Akagari/abaturage');
  assert.equal(ab.json.data.data.length >= 2, true);
});

test('family: household, guests register and dismiss', async () => {
  const a = app.agent(); await a.login('family');
  const fam = await a.get('/api/page/Family/umuryango');
  assert.ok(fam.json.data.results.length >= 2);
  const reg = await a.form('/api/page/Family/kwandika_umushyitsi', {
    register: '1', firstname: 'G', lastname: 'Uest', phone: '0780000100', nid: '1199980012345600', address: 'Huye' });
  assert.equal(reg.json.alert, 'Umushyitsi Yanditwe Neza!');
  const g = await a.get('/api/page/Family/abashyitsi');
  assert.equal(g.json.data.selected.length, 1);
  await a.get('/api/page/Family/dismiss/' + g.json.data.selected[0].gue_id);
  const g2 = await a.get('/api/page/Family/abashyitsi');
  assert.equal(g2.json.data.selected[0].gue_status, 'Dismissed');
});
