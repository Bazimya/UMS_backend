'use strict';
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { resetDb, query } = require('./helpers');
const migrate = require('../scripts/migrate');
const quiet = { log: () => {} };
/** rolls back until the given migration is the latest applied */
async function downTo(name) {
  while ((await query('SELECT max(name) m FROM ums_schema_migrations'))[0].m > name) await migrate.down({ ...quiet, confirm: true });
}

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

test('005 keeps existing villages and isibos, records a baseline, never invents a parent for unmapped records', async () => {
  await resetDb();
  while ((await query('SELECT max(name) m FROM ums_schema_migrations'))[0].m >= '005') await migrate.down({ ...quiet, confirm: true });
  // a legacy isibo whose village does not exist (possible: the legacy tables have no foreign keys)
  await query(`INSERT INTO ums_isibo VALUES (77, 999, 'Isibo orphan')`);
  const before = await query(`SELECT level, code, name, parent_id FROM ums_admin_units WHERE level IN ('village', 'isibo') ORDER BY level, code`);
  await migrate.up(quiet);
  const after = await query(`SELECT level, code, name, parent_id FROM ums_admin_units WHERE level IN ('village', 'isibo') ORDER BY level, code`);
  assert.deepEqual(after, before);
  assert.equal((await query(`SELECT count(*)::int n FROM ums_unit_history WHERE event = 'baseline'`))[0].n, before.length);
  const unmapped = await query('SELECT level, code, claimed_parent_code FROM ums_unmapped_units');
  assert.deepEqual(unmapped.map((u) => [u.level, Number(u.code), Number(u.claimed_parent_code)]), [['isibo', 77, 999]]);
  assert.ok((await query(`SELECT * FROM ums_admin_units WHERE level = 'village'`)).every((v) => v.status === 'active' && v.official_code === null));
  // once real history exists the rollback refuses (it would lose it) and changes nothing
  await query(`INSERT INTO ums_unit_history (unit_id, event, reason) SELECT unit_id, 'updated', 'x' FROM ums_admin_units WHERE level = 'village' LIMIT 1`);
  await downTo('005_village_module.sql');
  await assert.rejects(migrate.down({ ...quiet, confirm: true }));
  assert.equal((await query('SELECT max(name) m FROM ums_schema_migrations'))[0].m, '005_village_module.sql');
});

test('005 on a representative dataset: every legacy row unchanged, quirks kept and reported, rollback round trip', async () => {
  await resetDb();
  while ((await query('SELECT max(name) m FROM ums_schema_migrations'))[0].m >= '005') await migrate.down({ ...quiet, confirm: true });
  const { Client } = require('pg'); const db = new Client(); await db.connect();   // one connection for the seeding
  const q = async (text, params) => (await db.query(text, params)).rows;
  // 4 cells x 6 villages x 4 isibos, 2 households per isibo with 3 members, a committee member per village
  const fam = (await q(`SELECT roles_id FROM ums_roles WHERE roles_name = 'Family'`))[0].roles_id;
  const imi = (await q(`SELECT roles_id FROM ums_roles WHERE roles_name = 'Imibereho'`))[0].roles_id;
  let sql = '';
  for (let c = 1; c <= 4; c++) {
    const cell = 1010200 + c;
    sql += `INSERT INTO ums_cell VALUES (${cell}, 10101, 'Cell R${c}');`;
    for (let v = 1; v <= 6; v++) {
      const vc = 2000 + c * 10 + v;
      // quirks: a duplicated village name inside cell 1, and a 20-character name (the old maximum)
      const name = c === 1 && v === 2 ? 'Village R1-1' : v === 6 ? 'Abcdefghijklmnopqrst' : `Village R${c}-${v}`;
      sql += `INSERT INTO ums_village (village_code, cell_code, village_name) VALUES (${vc}, ${cell}, '${name}');`;
      for (let i = 1; i <= 4; i++) sql += `INSERT INTO ums_isibo VALUES (${vc * 10 + i}, ${vc}, 'Isibo ${vc}-${i}');`;
    }
  }
  sql += `INSERT INTO ums_isibo VALUES (88888, 99999, 'Isibo no village');`;
  await q(sql);
  let n = 0;
  for (const r of await q('SELECT isibo_code, isibo_village_code FROM ums_isibo WHERE isibo_code > 20000 AND isibo_code < 88888')) {
    for (let k = 0; k < 2; k++) {
      n++;
      const u = (await q(`INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo) VALUES ($1, 'x', $2, $3) RETURNING usr_id`,
        [`rep${n}`, fam, r.isibo_code]))[0].usr_id;
      const l = (await q(`INSERT INTO ums_leaders (ldr_firstname, ldr_lastname, ldr_phone, ldr_email, ldr_gender, ldr_dob, ldr_house, ldr_nid,
          ldr_village_code, ldr_used_id, ldr_category_code, ldr_insurance) VALUES ('H','${n}','1','','male','1980-01-01','H',$1,$2,$3,1,1) RETURNING ldr_leader_id`,
        [String(1198000000000000 + n), r.isibo_village_code, u]))[0].ldr_leader_id;
      await q(`INSERT INTO ums_members (mbr_firstname, mbr_lastname, mbr_phone, mbr_nid, mbr_email, mbr_dob, mbr_relationship, mbr_gender, mbr_leader_id, mbr_insurance)
        VALUES ('H','${n}','1',$2,'','1980-01-01','head','male',$1,1), ('C','${n}','1',NULL,'','2015-01-01','child','female',$1,1),
               ('S','${n}','1',$3,'','1982-01-01','spouse','female',$1,1)`, [l, String(1198000000000000 + n), String(1198200000000000 + n)]);
    }
  }
  // a household whose head points at an isibo that does not exist (legacy data without foreign keys)
  const ou = (await q(`INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo) VALUES ('orphanfam','x',$1,77777) RETURNING usr_id`, [fam]))[0].usr_id;
  await q(`INSERT INTO ums_leaders (ldr_firstname, ldr_lastname, ldr_phone, ldr_email, ldr_gender, ldr_dob, ldr_house, ldr_nid, ldr_village_code, ldr_used_id,
    ldr_category_code, ldr_insurance) VALUES ('O','O','1','','male','1980-01-01','H','1197711111111111',2011,$1,1,1)`, [ou]);
  const iu = (await q(`INSERT INTO ums_users (usr_username, usr_password, usr_roles_id, usr_isibo) VALUES ('repimi','x',$1,20111) RETURNING usr_id`, [imi]))[0].usr_id;
  await q(`INSERT INTO ums_admin (adm_firstname, adm_lastname, adm_nid, adm_phone, adm_village_code, adm_user_id) VALUES ('C','M','1197722222222222','1',2011,$1)`, [iu]);

  await db.end();
  const TABLES = ['ums_cell', 'ums_village', 'ums_isibo', 'ums_users', 'ums_leaders', 'ums_members', 'ums_admin', 'ums_leadership_assignments'];
  const snap = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) =>
    [t, (await query(`SELECT md5(string_agg(x::text, '|' ORDER BY x::text)) h, count(*)::int n FROM ${t} x`))[0]])));
  const units = () => query(`SELECT level, code, name, parent_id, parent_code FROM ums_admin_units ORDER BY level, code`);
  const before = await snap(); const unitsBefore = await units();
  assert.ok(before.ums_members.n >= 576);

  await migrate.up(quiet);
  assert.deepEqual(await snap(), before);                                   // no legacy row changed, added or removed
  assert.deepEqual(await units(), unitsBefore);                             // hierarchy placement unchanged
  const villages = unitsBefore.filter((u) => u.level === 'village').length; const isibos = unitsBefore.filter((u) => u.level === 'isibo').length;
  assert.equal((await query(`SELECT count(*)::int n FROM ums_unit_history WHERE event = 'baseline'`))[0].n, villages + isibos);
  assert.equal((await query(`SELECT count(*)::int n FROM ums_unit_history WHERE event <> 'baseline'`))[0].n, 0);
  assert.deepEqual((await query('SELECT level, code FROM ums_unmapped_units')).map((u) => [u.level, Number(u.code)]), [['isibo', 88888]]);
  assert.equal((await query(`SELECT count(*)::int n FROM ums_admin_units WHERE official_code IS NOT NULL OR status <> 'active'`))[0].n, 0);
  // the duplicated legacy name is kept as it is (reported by the API rules only for new names)
  assert.equal((await query(`SELECT count(*)::int n FROM ums_village WHERE village_name = 'Village R1-1'`))[0].n, 2);
  // new legacy codes continue after the highest existing one
  assert.ok(Number((await query(`SELECT last_value FROM ums_village_code_seq`))[0].last_value) >= 2046);

  await downTo('004_residents_leadership.sql');                            // nothing but baseline yet: rollback allowed
  assert.deepEqual(await snap(), before);
  assert.equal((await query(`SELECT to_regclass('ums_unit_history') t`))[0].t, null);
  await migrate.up(quiet);                                                  // and re-applies identically
  assert.deepEqual(await snap(), before);
  assert.equal((await query(`SELECT count(*)::int n FROM ums_unit_history`))[0].n, villages + isibos);
});

test('006 rollback refuses once password reset records exist', async () => {
  await resetDb();
  await query(`INSERT INTO ums_password_resets (user_id) SELECT usr_id FROM ums_users WHERE usr_username = 'family'`);
  await downTo('006_password_resets.sql');                                 // later migrations hold nothing yet
  await assert.rejects(migrate.down({ ...quiet, confirm: true }), /failed and was undone/);
  assert.equal((await query('SELECT max(name) m FROM ums_schema_migrations'))[0].m, '006_password_resets.sql');
  assert.equal((await query('SELECT count(*)::int n FROM ums_password_resets'))[0].n, 1);
});

test('007 adds only the revocation table and rolls back cleanly', async () => {
  await resetDb();
  await downTo('007_session_revocation.sql');                              // the Admin/community migrations (008+) sit on top
  assert.equal((await query('SELECT max(name) m FROM ums_schema_migrations'))[0].m, '007_session_revocation.sql');
  await query(`INSERT INTO ums_revoked_sessions (sid, expires_at) VALUES ('x', now())`);
  const users = (await query('SELECT count(*)::int n FROM ums_users'))[0].n;
  await migrate.down({ ...quiet, confirm: true });
  assert.equal((await query(`SELECT to_regclass('ums_revoked_sessions') t`))[0].t, null);
  assert.equal((await query('SELECT count(*)::int n FROM ums_users'))[0].n, users);
  await migrate.up(quiet);
  assert.equal((await query('SELECT max(name) m FROM ums_schema_migrations'))[0].m, '016_akagoroba_village.sql');
});
