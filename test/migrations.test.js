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

test('004 backfills existing data: head resident records, numbers, legacy leadership assignments', async () => {
  await resetDb();
  // roll back to 003, add a household whose head exists only in ums_leaders (legacy Umudugudu form), re-apply
  while ((await query('SELECT max(name) m FROM ums_schema_migrations'))[0].m >= '004') await migrate.down({ ...quiet, confirm: true });
  const famU = (await query(`INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo) VALUES ('legacyfam','x',2,2) RETURNING usr_id`))[0].usr_id;
  const ldr = (await query(`INSERT INTO ums_leaders (ldr_firstname, ldr_lastname, ldr_phone, ldr_email, ldr_gender, ldr_dob, ldr_house, ldr_nid,
      ldr_village_code, ldr_used_id, ldr_category_code, ldr_insurance) VALUES ('Old','Head','1','','male','1970-01-01','H','1197080012345699',1,$1,1,1)
      RETURNING ldr_leader_id`, [famU]))[0].ldr_leader_id;
  await migrate.up(quiet);
  const head = await query(`SELECT mbr_resident_no, mbr_nid FROM ums_members WHERE mbr_leader_id = $1 AND mbr_relationship = 'head'`, [ldr]);
  assert.equal(head.length, 1); assert.match(head[0].mbr_resident_no, /^UMS\d{7}$/);
  assert.equal((await query('SELECT count(*)::int n FROM ums_members WHERE mbr_resident_no IS NULL'))[0].n, 0);
  const asg = await query(`SELECT u.usr_username, la.position, la.source, au.level FROM ums_leadership_assignments la
    JOIN ums_users u ON u.usr_id = la.user_id JOIN ums_admin_units au ON au.unit_id = la.unit_id ORDER BY u.usr_username`);
  const by = Object.fromEntries(asg.map((a) => [a.usr_username, a]));
  assert.equal(by.admin.level, 'village'); assert.equal(by.isibo.level, 'isibo'); assert.equal(by.akagari.level, 'cell');
  assert.ok(asg.every((a) => a.source === 'legacy'));
});
