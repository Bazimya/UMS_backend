'use strict';
/**
 * Test harness: runs the real Express app against the separate ums_test database.
 * resetDb() wipes ONLY a database whose name ends in _test, re-applies every migration and loads fixtures.
 */
const path = require('path');
process.env.PGDATABASE = process.env.UMS_TEST_DB || 'ums_test';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-secret';
process.env.NODE_ENV = 'test';
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
if (!/_test$/.test(process.env.PGDATABASE)) throw new Error('refusing to run tests against ' + process.env.PGDATABASE);

const { Client } = require('pg');
const bcrypt = require('bcryptjs');
const migrate = require('../scripts/migrate');

const PASSWORDS = { admin: 'admin-pw', isibo: 'isibo-pw', family: 'family-pw', akagari: 'akagari-pw' };

async function resetDb() {
  const c = new Client();
  await c.connect();
  await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await c.end();
  await migrate.up({ log: () => {} });
  const f = new Client();
  await f.connect();
  const h = (p) => bcrypt.hashSync(p, 4);
  await f.query(`
    INSERT INTO ums_roles (roles_id, roles_name) VALUES (2,'Family'),(3,'Isibo'),(4,'Akagari'),(5,'Admin');
    INSERT INTO ums_province VALUES (1,'P');
    INSERT INTO ums_district VALUES (101,1,'D');
    INSERT INTO ums_sector VALUES (10101,101,'S');
    INSERT INTO ums_cell VALUES (1010101,10101,'Cell A');
    INSERT INTO ums_village (village_code, cell_code, village_name) VALUES (1,1010101,'Village A'),(2,1010101,'Village B'),(3,1010101,'Village C');
    INSERT INTO ums_isibo VALUES (1,1,'Isibo A1'),(2,1,'Isibo A2'),(3,2,'Isibo B1');
    INSERT INTO ums_category VALUES (1,'Icyiciro 1'),(2,'Icyiciro 2');
    INSERT INTO ums_ubwishingizi (ubw_id, ubw_name) VALUES (1,'Mutuelle'),(2,'RSSB');`);
  const user = async (u, pw, role, isibo) => (await f.query(
    'INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo) VALUES ($1,$2,$3,$4) RETURNING usr_id', [u, h(pw), role, isibo])).rows[0].usr_id;
  const adminU = await user('admin', PASSWORDS.admin, 5, 1);
  await f.query(`INSERT INTO ums_admin (adm_id, adm_firstname, adm_lastname, adm_nid, adm_phone, adm_village_code, adm_user_id)
    VALUES (1,'Village','Admin','1199080012345678','0780000001',1,$1)`, [adminU]);
  const isiboU = await user('isibo', PASSWORDS.isibo, 3, 1);
  await f.query(`INSERT INTO ums_admin (adm_id, adm_firstname, adm_lastname, adm_nid, adm_phone, adm_village_code, adm_user_id)
    VALUES (2,'Isibo','Leader','1199080012345679','0780000002',1,$1)`, [isiboU]);
  const akagariU = await user('akagari', PASSWORDS.akagari, 4, 1);
  await f.query(`INSERT INTO ums_admin (adm_id, adm_firstname, adm_lastname, adm_nid, adm_phone, adm_village_code, adm_user_id)
    VALUES (3,'Cell','Officer','1199080012345680','0780000003',1,$1)`, [akagariU]);
  const famU = await user('family', PASSWORDS.family, 2, 1);
  const ldr = (await f.query(`INSERT INTO ums_leaders (ldr_firstname, ldr_lastname, ldr_phone, ldr_email, ldr_gender, ldr_dob, ldr_house,
      ldr_nid, ldr_village_code, ldr_used_id, ldr_category_code, ldr_insurance)
    VALUES ('Jean','Head','0780000010','j@example.org','male','1985-03-01','H1','1198580012345601',1,$1,1,1) RETURNING ldr_leader_id`, [famU])).rows[0].ldr_leader_id;
  await f.query(`INSERT INTO ums_members (mbr_firstname, mbr_lastname, mbr_phone, mbr_nid, mbr_email, mbr_dob, mbr_relationship, mbr_gender, mbr_leader_id, mbr_insurance)
    VALUES ('Jean','Head','0780000010','1198580012345601','j@example.org','1985-03-01','head','male',$1,1),
           ('Aline','Child','0780000011','1200580012345602','a@example.org','2005-06-01','child','female',$1,1)`, [ldr]);
  for (const t of ['ums_admin', 'ums_roles']) {
    const col = t === 'ums_admin' ? 'adm_id' : 'roles_id';
    await f.query(`SELECT setval(pg_get_serial_sequence('${t}','${col}'), (SELECT max(${col}) FROM ${t}))`);
  }
  await f.end();
  return { leaderId: ldr };
}

/** Starts the app on a random port; returns { url, close, agent() } where an agent keeps its own cookies. */
async function startApp() {
  const app = require('../src/app');
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const agent = () => {
    let cookie = '';
    const req = async (method, p, body, headers = {}) => {
      const opts = { method, headers: { ...headers, cookie }, redirect: 'manual' };
      if (body !== undefined) {
        if (body instanceof URLSearchParams || typeof body === 'string') {
          opts.body = String(body); opts.headers['content-type'] = 'application/x-www-form-urlencoded';
        } else { opts.body = JSON.stringify(body); opts.headers['content-type'] = 'application/json'; }
      }
      const res = await fetch(url + p, opts);
      const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      if (set.length) {
        const jar = Object.fromEntries(cookie.split('; ').filter(Boolean).map((kv) => [kv.split('=')[0], kv]));
        for (const s of set) { const kv = s.split(';')[0]; jar[kv.split('=')[0]] = kv; }
        cookie = Object.values(jar).join('; ');
      }
      const text = await res.text();
      let json; try { json = JSON.parse(text); } catch { json = undefined; }
      return { status: res.status, json, text, headers: res.headers };
    };
    return {
      get: (p, h) => req('GET', p, undefined, h),
      post: (p, b, h) => req('POST', p, b, h),
      put: (p, b, h) => req('PUT', p, b, h),
      patch: (p, b, h) => req('PATCH', p, b, h),
      del: (p, h) => req('DELETE', p, undefined, h),
      form: (p, obj) => req('POST', p, new URLSearchParams(obj)),
      async login(user) {
        return req('POST', '/api/page/Login', new URLSearchParams({ username: user, password: PASSWORDS[user] }));
      },
    };
  };
  return { url, agent, close: async () => { await new Promise((r) => server.close(r)); await require('../src/db').pool.end(); } };
}

async function query(sql, params) {
  const c = new Client(); await c.connect();
  try { return (await c.query(sql, params)).rows; } finally { await c.end(); }
}

module.exports = { resetDb, startApp, query, PASSWORDS };
