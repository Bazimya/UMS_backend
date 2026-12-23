'use strict';
/**
 * Test harness. Every test file gets its OWN throw-away PostgreSQL schema (ums_test_<random>) inside the configured
 * database, built by the real `scripts/migrate.js`, and drops it afterwards. Existing UMS tables are never touched:
 * PGOPTIONS puts the test schema first on the search_path, so unqualified table names resolve to the test copies.
 */
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
const { Client } = require('pg');

const ROOT = path.join(__dirname, '..');
process.env.BALLOT_KEY_BITS = process.env.BALLOT_KEY_BITS || '2048';   // faster test keys; production default is 3072
const PASSWORD = 'Test-passw0rd-1';

async function setupDb() {
  const schema = `ums_test_${crypto.randomBytes(5).toString('hex')}`;
  const admin = new Client();
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const opts = `-c search_path=${schema},public`;
  process.env.PGOPTIONS = opts;
  // uploaded test files go to a private temp directory, never into the project
  const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'ums-test-uploads-'));
  process.env.UPLOAD_PRIVATE_DIR = uploads;
  try {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'migrate.js')], { env: process.env, stdio: 'pipe' });
  } catch (e) {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
    throw new Error(`migration failed in test schema: ${e.stdout}${e.stderr}`);
  }
  const db = require('../src/db');
  const sp = (await db.pool.query('SHOW search_path')).rows[0].search_path;
  if (!sp.startsWith(schema)) throw new Error(`refusing to run: search_path is "${sp}", not the test schema`);
  return {
    schema,
    db,
    async teardown() {
      await db.pool.end();
      if (!/^ums_test_[a-f0-9]{10}$/.test(schema)) throw new Error('unexpected schema name');
      if (path.dirname(uploads) === os.tmpdir() && path.basename(uploads).startsWith('ums-test-uploads-')) fs.rmSync(uploads, { recursive: true, force: true });
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    } };
}

/** Minimal cookie-aware JSON client for the Express app. */
class Api {
  constructor(base) { this.base = base; this.cookies = new Map(); }
  async call(method, url, body, headers = {}) {
    const res = await fetch(this.base + url, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '), ...headers },
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      const val = pair.slice(i + 1);
      if (val === '' || /expires=thu, 01 jan 1970/i.test(c)) this.cookies.delete(pair.slice(0, i)); else this.cookies.set(pair.slice(0, i), val);
    }
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch (_) { json = undefined; }
    return { status: res.status, body: json, text };
  }
  /** multipart upload: fields = { name: value }, file = { buffer, name, type } */
  async upload(url, fields, file) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
    if (file) form.append('file', new Blob([file.buffer], { type: file.type }), file.name);
    const res = await fetch(this.base + url, { method: 'POST', headers: { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') }, body: form });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch (_) { /* not json */ }
    return { status: res.status, body: json, text };
  }
  /** raw GET returning bytes (downloads) */
  async download(url) {
    const res = await fetch(this.base + url, { headers: { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } });
    return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) };
  }
  get(url) { return this.call('GET', url); }
  post(url, body = {}) { return this.call('POST', url, body); }
  patch(url, body = {}) { return this.call('PATCH', url, body); }
  put(url, body = {}) { return this.call('PUT', url, body); }
  async login(username, password = PASSWORD) { return this.post('/api/auth/login', { username, password }); }
}

async function startServer() {
  const app = require('../src/app');
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, newClient: () => new Api(base), close: () => new Promise((r) => server.close(r)) };
}

/** Geography: 2 Akagali (cells) -> villages -> Isibo units. Ids are arbitrary but fixed. */
async function seedGeography(db) {
  const q = (s, p) => db.pool.query(s, p);
  await q(`INSERT INTO ums_cell (c_cell_code, c_sector_code, c_cell_name) VALUES (101, 1, 'Cell A'), (102, 1, 'Cell B')`);
  await q(`INSERT INTO ums_village (village_code, cell_code, village_name) VALUES (1001, 101, 'Village A1'), (1002, 102, 'Village B1')`);
  await q(`INSERT INTO ums_isibo (isibo_code, isibo_village_code, isibo_name) VALUES (5001, 1001, 'Isibo A1'), (5002, 1001, 'Isibo A2'), (5003, 1002, 'Isibo B1')`);
  return { cellA: 101, cellB: 102, isiboA1: 5001, isiboA2: 5002, isiboB1: 5003 };
}

async function seedMember(db, n) {
  const r = await db.pool.query(
    `INSERT INTO ums_members (mbr_firstname, mbr_lastname, mbr_phone, mbr_nid, mbr_email, mbr_dob, mbr_relationship, mbr_gender, mbr_leader_id, mbr_insurance)
     VALUES ($1,'Resident','0780000000',$2,'none','1990-01-01','head','male',1,1) RETURNING mbr_member_id`, [`Person${n}`, 1000 + n]);
  return r.rows[0].mbr_member_id;
}

let counter = 0;
const uniq = (p) => `${p}${Date.now().toString(36)}${(counter += 1)}`;
const person = (over = {}) => ({
  first_name: 'Test', last_name: 'Person', phone: '0788123456', password: PASSWORD, username: uniq('user'), ...over });

/** Bootstraps a Senior Admin through the same code path as `npm run admin:create`. */
async function bootstrapSenior(username = uniq('senior')) {
  const { withTransaction } = require('../src/lib/tx');
  const svc = require('../src/services/admin/adminAccountService');
  await withTransaction((tx) => svc.bootstrap(tx, person({ username })));
  return username;
}

module.exports = { setupDb, startServer, seedGeography, seedMember, bootstrapSenior, person, uniq, PASSWORD, Api };

/**
 * Standard fixture: geography + Senior Admin + Admin + one Akagali Leader per Akagali + Isibo Leaders (A1, A2, B1),
 * each with a logged-in client. All accounts are created through the real API/services.
 */
async function buildWorld(env, srv) {
  const geo = await seedGeography(env.db);
  const seniorName = await bootstrapSenior();
  const senior = srv.newClient();
  assertOk(await senior.login(seniorName), 200);
  const w = { geo, senior, seniorName };

  const mkAdmin = async (role = 'ADMIN') => {
    const u = person({ role });
    assertOk(await senior.post('/api/admin/admins', { ...u, reason: 'fixture admin' }), 201);
    const c = srv.newClient();
    assertOk(await c.login(u.username), 200);
    return { client: c, username: u.username };
  };
  w.admin = await mkAdmin('ADMIN');
  w.mkAdmin = mkAdmin;

  const mkLeader = async (role, scope) => {
    const u = person({ role, ...scope });
    const r = await w.admin.client.post('/api/admin/leaders', { ...u, reason: 'fixture leader' });
    assertOk(r, 201);
    const c = srv.newClient();
    assertOk(await c.login(u.username), 200);
    return { client: c, username: u.username, id: r.body.data.user_id };
  };
  w.mkLeader = mkLeader;
  w.akagaliA = await mkLeader('AKAGALI_LEADER', { akagali_code: geo.cellA });
  w.akagaliB = await mkLeader('AKAGALI_LEADER', { akagali_code: geo.cellB });
  w.isiboA1 = await mkLeader('ISIBO_LEADER', { isibo_code: geo.isiboA1 });
  w.isiboA2 = await mkLeader('ISIBO_LEADER', { isibo_code: geo.isiboA2 });
  w.isiboB1 = await mkLeader('ISIBO_LEADER', { isibo_code: geo.isiboB1 });
  return w;
}

function assertOk(res, status) {
  if (res.status !== status) throw new Error(`expected HTTP ${status}, got ${res.status}: ${res.text}`);
  return res;
}

module.exports.buildWorld = buildWorld;
module.exports.assertOk = assertOk;

/** Creates a Checking Team member (via the API as `by`) with the given responsibilities and returns a logged-in client. */
async function mkStaff(srv, by, responsibilities = []) {
  const u = person();
  const r = await by.post('/api/admin/staff', { ...u, responsibilities, reason: 'fixture staff' });
  assertOk(r, 201);
  const c = srv.newClient();
  assertOk(await c.login(u.username), 200);
  return { client: c, username: u.username, id: r.body.data.user_id };
}
module.exports.mkStaff = mkStaff;


let nidCounter = 1000;
/** A unique, well-formed 16-digit National ID. */
const nid = () => String(1199000000000000 + (nidCounter += 1));
const adultBody = (over = {}) => ({ first_name: 'Alice', last_name: `Resident${nidCounter}`, gender: 'FEMALE', date_of_birth: '1985-04-12', national_id: nid(), phone: '0788000111', ...over });

/** Isibo Leader registers a Household Head; returns ids and the activation code. */
async function registerHead(client, over = {}) {
  const r = await client.post('/api/households', adultBody(over));
  assertOk(r, 201);
  return { householdId: r.body.data.household_id, residentId: r.body.data.resident_id, code: r.body.data.activation.code, nid: over.national_id || null, body: r };
}
/** Activates an account from its code and returns a logged-in client. */
async function activate(srv, code, body, over = {}) {
  const c = srv.newClient();
  const username = over.username || uniq('res');
  const r = await c.post('/api/auth/activate', { code, national_id: body.national_id, date_of_birth: body.date_of_birth, username, password: PASSWORD, ...over });
  assertOk(r, 201);
  assertOk(await c.login(username), 200);
  return { client: c, username, userId: r.body.data.user_id };
}
module.exports.nid = nid;
module.exports.adultBody = adultBody;
module.exports.registerHead = registerHead;
module.exports.activate = activate;
