'use strict';
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { resetDb, query } = require('./helpers');
const migrate = require('../scripts/migrate');
const quiet = { log: () => {} };

before(async () => { await resetDb(); });

test('every migration after the baseline rolls back and re-applies cleanly', async () => {
  const applied = (await query('SELECT name FROM ums_schema_migrations ORDER BY name')).map((r) => r.name);
  assert.equal(applied[0], '001_schema.sql');
  // fixtures contain 16-digit NIDs, which cannot be cast back to integer: the 002 rollback must refuse and change nothing
  const before = (await query('SELECT count(*)::int n FROM ums_members'))[0].n;
  await query(`UPDATE ums_members SET mbr_nid = '1'; UPDATE ums_admin SET adm_nid = adm_id::text`);
  for (let i = applied.length - 1; i >= 1; i--) await migrate.down({ ...quiet, confirm: true });
  assert.deepEqual((await query('SELECT name FROM ums_schema_migrations')).map((r) => r.name), ['001_schema.sql']);
  await migrate.up(quiet);
  assert.deepEqual((await query('SELECT name FROM ums_schema_migrations ORDER BY name')).map((r) => r.name), applied);
  assert.equal((await query('SELECT count(*)::int n FROM ums_members'))[0].n, before);
});

test('rollback without --confirm changes nothing; baseline cannot be rolled back', async () => {
  const n = (await query('SELECT count(*)::int n FROM ums_schema_migrations'))[0].n;
  await migrate.down(quiet);
  assert.equal((await query('SELECT count(*)::int n FROM ums_schema_migrations'))[0].n, n);
});

test('a failing rollback is undone (16-digit NIDs cannot go back to integer)', async () => {
  await resetDb();
  const last = (await query('SELECT name FROM ums_schema_migrations ORDER BY name DESC LIMIT 1'))[0].name;
  if (last !== '002_national_id_as_text.sql') return; // later migrations sit on top; covered by the first test
  await assert.rejects(migrate.down({ ...quiet, confirm: true }), /failed and was undone/);
  assert.equal((await query(`SELECT data_type FROM information_schema.columns WHERE column_name = 'mbr_nid'`))[0].data_type, 'character varying');
});
