'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let env;
before(async () => { env = await h.setupDb(); });
after(async () => { await env.teardown(); });

test('every permission and role constant exists in the database (code and seed data agree)', async () => {
  const { P, ROLES, RESPONSIBILITIES } = require('../src/lib/authz/permissions');
  const perms = new Set((await env.db.pool.query('SELECT perm_code FROM ums_authz_permissions')).rows.map((r) => r.perm_code));
  for (const code of Object.values(P)) assert.ok(perms.has(code), `permission ${code} missing from ums_authz_permissions`);
  assert.equal(perms.size, Object.values(P).length, 'database has permissions that the code does not know');
  const roles = new Set((await env.db.pool.query('SELECT role_code FROM ums_authz_roles')).rows.map((r) => r.role_code));
  for (const code of Object.values(ROLES)) assert.ok(roles.has(code), `role ${code} missing`);
  assert.deepEqual([...RESPONSIBILITIES].sort(),
    ['CANDIDATE_VERIFICATION', 'ELECTION_MONITORING', 'INCIDENT_REPORTING', 'INCIDENT_REVIEW', 'VOTER_AUDIT', 'VOTE_AUDIT']);
});

test('the migration runner is idempotent and records applied files', async () => {
  const { execFileSync } = require('child_process');
  const out = execFileSync(process.execPath, ['scripts/migrate.js'], { cwd: require('path').join(__dirname, '..'), env: process.env }).toString();
  assert.match(out, /up to date/);
  const files = (await env.db.pool.query('SELECT name FROM ums_schema_migrations ORDER BY name')).rows.map((r) => r.name);
  const onDisk = require('fs').readdirSync(require('path').join(__dirname, '..', 'migrations')).filter((f) => /^\d+.*\.sql$/.test(f) && !f.endsWith('.down.sql')).sort();
  assert.deepEqual(files, onDisk, 'every migration file is applied and recorded');
  assert.ok(files.length >= 6);
});

test('jurisdiction rules: Isibo grant covers only its Isibo, Akagali grant covers its Akagali and the Isibo units inside it', () => {
  const { Actor } = require('../src/lib/authz');
  const mk = (grants) => new Actor({ userId: 1, username: 'x', profile: {}, roles: [], grants: new Map([['isibo.read', grants]]) });
  const isibo = mk([{ scopeType: 'ISIBO', scopeId: 5001 }]);
  assert.ok(isibo.covers('isibo.read', { scopeType: 'ISIBO', scopeId: 5001, akagaliId: 101 }));
  assert.ok(!isibo.covers('isibo.read', { scopeType: 'ISIBO', scopeId: 5002, akagaliId: 101 }), 'another Isibo of the same Akagali');
  assert.ok(!isibo.covers('isibo.read', { scopeType: 'AKAGALI', scopeId: 101 }));
  assert.ok(!isibo.covers('isibo.read', { scopeType: 'PLATFORM' }));
  const akagali = mk([{ scopeType: 'AKAGALI', scopeId: 101 }]);
  assert.ok(akagali.covers('isibo.read', { scopeType: 'AKAGALI', scopeId: 101 }));
  assert.ok(akagali.covers('isibo.read', { scopeType: 'ISIBO', scopeId: 5002, akagaliId: 101 }));
  assert.ok(!akagali.covers('isibo.read', { scopeType: 'ISIBO', scopeId: 5003, akagaliId: 102 }), 'Isibo of another Akagali');
  assert.ok(!akagali.covers('isibo.read', { scopeType: 'AKAGALI', scopeId: 102 }));
  assert.ok(!akagali.covers('isibo.read', { scopeType: 'PLATFORM' }), 'platform-wide requirements need a platform grant');
  assert.ok(!akagali.covers('household.read', { scopeType: 'AKAGALI', scopeId: 101 }), 'permission not held at all');
  assert.ok(mk([{ scopeType: 'PLATFORM', scopeId: null }]).covers('isibo.read', { scopeType: 'ISIBO', scopeId: 9, akagaliId: 9 }));
});

test('the audit log, incident timeline, ballots and participation are append-only at database level', async () => {
  const { pool } = env.db;
  await h.seedGeography(env.db);
  const member = await h.seedMember(env.db, 1);
  const uid = (await pool.query(`INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo) VALUES ('t1','x',1,0) RETURNING usr_id`)).rows[0].usr_id;
  const el = (await pool.query(
    `INSERT INTO ums_elections (el_title, el_scope_type, el_scope_id, el_opens_at, el_closes_at, el_created_by)
     VALUES ('E','ISIBO',5001, now(), now() + interval '1 day', $1) RETURNING el_id`, [uid])).rows[0].el_id;
  const cand = (await pool.query(`INSERT INTO ums_election_candidates (ec_election_id, ec_member_id, ec_created_by) VALUES ($1,$2,$3) RETURNING ec_id`, [el, member, uid])).rows[0].ec_id;
  await pool.query('INSERT INTO ums_election_participation (ep_election_id, ep_member_id) VALUES ($1,$2)', [el, member]);
  await pool.query('INSERT INTO ums_election_ballots (eb_election_id, eb_candidate_id) VALUES ($1,$2)', [el, cand]);
  const inc = (await pool.query(`INSERT INTO ums_incidents (inc_category, inc_title, inc_description, inc_reported_by) VALUES ('OTHER','t','d',$1) RETURNING inc_id`, [uid])).rows[0].inc_id;
  await pool.query(`INSERT INTO ums_incident_events (ie_incident_id, ie_type, ie_actor_id) VALUES ($1,'REPORTED',$2)`, [inc, uid]);
  await pool.query(`INSERT INTO ums_audit_logs (audit_action, audit_entity_type) VALUES ('TEST', 'TEST')`);

  await assert.rejects(pool.query(`UPDATE ums_audit_logs SET audit_action = 'X'`), /append-only/);
  await assert.rejects(pool.query('DELETE FROM ums_audit_logs'), /append-only/);
  await assert.rejects(pool.query('TRUNCATE ums_audit_logs'), /append-only/);
  await assert.rejects(pool.query('DELETE FROM ums_election_ballots'), /append-only/);
  await assert.rejects(pool.query('UPDATE ums_election_ballots SET eb_candidate_id = eb_candidate_id'), /append-only/);
  await assert.rejects(pool.query('DELETE FROM ums_election_participation'), /append-only/);
  await assert.rejects(pool.query('UPDATE ums_election_participation SET ep_voted_at = now()'), /append-only/);
  await assert.rejects(pool.query('DELETE FROM ums_incident_events'), /append-only/);
  // one person, one vote per election
  await assert.rejects(pool.query('INSERT INTO ums_election_participation (ep_election_id, ep_member_id) VALUES ($1,$2)', [el, member]), /duplicate key/);
  // the ballot table has no reference to the voter at all
  const cols = (await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'ums_election_ballots' AND table_schema = current_schema()`)).rows.map((r) => r.column_name).sort();
  assert.deepEqual(cols, ['eb_candidate_id', 'eb_election_id', 'eb_id']);
});

test('audit redaction removes passwords, hashes and tokens', () => {
  const { redact } = require('../src/lib/audit');
  const out = redact({ username: 'a', password: 'x', usr_password: 'h', nested: { token: 't', apiSecret: 's', keep: 1 }, list: [{ passwordHash: 'z', ok: true }] });
  assert.deepEqual(out, { username: 'a', nested: { keep: 1 }, list: [{ ok: true }] });
});

test('input validation helpers reject bad input and strip unknown fields', () => {
  const { validate, v } = require('../src/lib/http');
  assert.deepEqual(validate({ a: ' hi ', evil: 1 }, { a: v.str() }), { a: 'hi' });
  assert.throws(() => validate({ n: 'abc' }, { n: v.int() }), (e) => e.status === 422 && Boolean(e.details.n));
  assert.throws(() => validate({}, { a: v.str() }), (e) => e.details.a === 'is required');
  assert.throws(() => validate({ d: 'tomorrow' }, { d: v.date() }), (e) => Boolean(e.details.d));
  assert.equal(validate({ n: '7' }, { n: v.int({ min: 1 }) }).n, 7);
});
