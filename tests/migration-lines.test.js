'use strict';
// The village/leadership migrations (002-007) and the Admin/community migrations (008-014) share one ledger and one runner.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const migrate = require('../scripts/migrate');

const quiet = { log: () => {} };
let env;
before(async () => { env = await h.setupDb(); });
after(async () => { await env.teardown(); });
const q = async (sql, p) => (await env.db.pool.query(sql, p)).rows;
const names = async () => (await q('SELECT name FROM ums_schema_migrations ORDER BY name')).map((r) => r.name);

test('migration numbers are unique and every migration after the baseline has a rollback script', () => {
  const files = require('fs').readdirSync(require('path').join(__dirname, '..', 'migrations'));
  const ups = files.filter((f) => /^\d{3}_.+\.sql$/.test(f) && !f.endsWith('.down.sql')).sort();
  const nums = ups.map((f) => f.slice(0, 3));
  assert.equal(new Set(nums).size, nums.length, `duplicate migration numbers: ${nums.join(', ')}`);
  for (const f of ups.slice(1)) assert.ok(files.includes(f.replace(/\.sql$/, '.down.sql')), `${f} has no .down.sql`);
});

const fs = require('fs');
const path = require('path');
const DIR = path.join(__dirname, '..', 'migrations');
const upFiles = () => fs.readdirSync(DIR).filter((f) => /^\d{3}_.+\.sql$/.test(f) && !f.endsWith('.down.sql')).sort();

test('every migration rolls back (newest first) and re-applies cleanly while the new modules hold no data', async () => {
  const applied = await names();
  assert.deepEqual(applied, upFiles(), 'every migration file is applied and recorded');
  for (let i = applied.length - 1; i >= 1; i--) await migrate.down({ ...quiet, confirm: true });
  assert.deepEqual(await names(), ['001_schema.sql']);
  assert.equal((await q(`SELECT to_regclass(current_schema() || '.ums_audit_logs') t`))[0].t, null, 'admin tables are gone');
  await migrate.up(quiet);
  assert.deepEqual(await names(), applied);
});

test('a database on the old Admin/community ledger (filename column, files 002-008) is upgraded in place', async () => {
  const OLD = { '008_admin_foundation.sql': '002_admin_foundation.sql', '009_community_core.sql': '003_community_core.sql',
    '010_community_records.sql': '004_community_records.sql', '011_contributions.sql': '005_contributions.sql',
    '012_elections_voting.sql': '006_elections_voting.sql', '013_reports.sql': '007_reports.sql', '014_ballot_secrecy.sql': '008_ballot_secrecy.sql' };
  // rebuild the state of a database that only ever ran the old Admin/community branch
  const all = await names();
  for (let i = all.length - 1; i >= 1; i--) await migrate.down({ ...quiet, confirm: true });
  await q('ALTER TABLE ums_schema_migrations DROP COLUMN checksum');
  await q('ALTER TABLE ums_schema_migrations RENAME COLUMN name TO filename');
  for (const [now, old] of Object.entries(OLD)) {
    await q(fs.readFileSync(path.join(DIR, now), 'utf8'));
    await q('INSERT INTO ums_schema_migrations (filename) VALUES ($1)', [old]);
  }
  await q('ALTER TABLE ums_platform_settings RENAME TO ums_settings');                                   // the old table name
  await q('ALTER INDEX ums_platform_settings_pkey RENAME TO ums_settings_pkey');
  await q('ALTER TABLE ums_settings RENAME CONSTRAINT ums_platform_settings_st_updated_by_fkey TO ums_settings_st_updated_by_fkey');
  await q(`UPDATE ums_settings SET st_value = '21' WHERE st_key = 'adult_age_years'`);                  // a value an operator changed

  const logs = [];
  await migrate.up({ log: (m) => logs.push(m) });
  assert.ok(logs.some((m) => /upgraded the migration ledger/.test(m)), logs.join('\n'));
  assert.deepEqual(await names(), upFiles(), 'old names renamed, the village/leadership migrations applied on top');
  assert.equal((await q(`SELECT st_value FROM ums_platform_settings WHERE st_key = 'adult_age_years'`))[0].st_value, 21, 'community settings kept');
  assert.equal((await q(`SELECT value FROM ums_settings WHERE key = 'od03.village_leader_enabled'`))[0].value, false, 'village module owns ums_settings');
  assert.equal((await q(`SELECT count(*)::int n FROM ums_schema_migrations WHERE checksum = 'legacy'`))[0].n, 0);
  const again = [];
  await migrate.up({ log: (m) => again.push(m) });
  assert.ok(!again.some((m) => /upgraded|WARNING/.test(m)), 'second run is a no-op');
});
