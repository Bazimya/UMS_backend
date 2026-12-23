/**
 * Versioned PostgreSQL migrations for UMS (backend/migrations/NNN_name.sql).
 *
 *   npm run migrate             apply every pending migration (each in its own transaction)
 *   npm run migrate:status      list applied / pending migrations
 *   npm run migrate:down -- --confirm   roll back the LAST applied migration using NNN_name.down.sql
 *
 * - Applied migrations are recorded in ums_schema_migrations (name, checksum, applied_at).
 * - A database created by the original one-shot `npm run migrate` (51 ums_ tables, no ums_schema_migrations)
 *   is adopted: 001_schema.sql is recorded as applied without running it. Existing data is never touched.
 * - Migrations only add or widen; they never drop existing tables or delete records. A .down.sql file may drop
 *   objects that its own migration created, which is why rolling back requires --confirm.
 * - Uses only the PG* settings of backend/.env (PGDATABASE can be overridden in the environment, e.g. for tests).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
const { Client } = require('pg');

const DIR = path.join(__dirname, '..', 'migrations');
const BASELINE = '001_schema.sql';
const BASELINE_TABLES = 51;

const sha = (s) => crypto.createHash('sha256').update(s.replace(/\r\n/g, '\n')).digest('hex').slice(0, 16);
const upFiles = () => fs.readdirSync(DIR).filter((f) => /^\d{3}_.+\.sql$/.test(f) && !f.endsWith('.down.sql')).sort();

async function connect() {
  const pg = new Client();
  try { await pg.connect(); } catch (e) {
    throw new Error(`Cannot connect to PostgreSQL (${e.code || e.message}). Check the PG* settings in backend/.env.`);
  }
  return pg;
}

// The Admin/community branch first shipped its own ledger (column "filename", no checksum) and numbered its files 002-008.
// Those files were renumbered 008-014 when the two migration lines were merged; a database that applied them under the old
// names is upgraded in place (one transaction, no data is changed): ledger rows are renamed and given checksums, and the
// community "ums_settings" table (st_key ...) becomes ums_platform_settings so that the village module can own "ums_settings".
const LEGACY_RENAMES = {
  '002_admin_foundation.sql': '008_admin_foundation.sql', '003_community_core.sql': '009_community_core.sql',
  '004_community_records.sql': '010_community_records.sql', '005_contributions.sql': '011_contributions.sql',
  '006_elections_voting.sql': '012_elections_voting.sql', '007_reports.sql': '013_reports.sql', '008_ballot_secrecy.sql': '014_ballot_secrecy.sql' };

async function adoptLegacyLedger(pg, log) {
  const cols = (await pg.query(`SELECT column_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'ums_schema_migrations'`)).rows.map((r) => r.column_name);
  if (!cols.includes('filename')) return;
  await pg.query('BEGIN');
  try {
    await pg.query('ALTER TABLE ums_schema_migrations RENAME COLUMN filename TO name');
    await pg.query(`ALTER TABLE ums_schema_migrations ADD COLUMN checksum varchar(16) NOT NULL DEFAULT 'legacy'`);
    for (const { name } of (await pg.query('SELECT name FROM ums_schema_migrations')).rows) {
      const next = LEGACY_RENAMES[name] || name;
      const file = path.join(DIR, next);
      await pg.query('UPDATE ums_schema_migrations SET name = $2, checksum = $3 WHERE name = $1',
        [name, next, fs.existsSync(file) ? sha(fs.readFileSync(file, 'utf8')) : 'legacy']);
    }
    await pg.query('ALTER TABLE ums_schema_migrations ALTER COLUMN checksum DROP DEFAULT');
    const oldSettings = (await pg.query(`SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'ums_settings' AND column_name = 'st_key'`)).rowCount;
    if (oldSettings) {
      await pg.query('ALTER TABLE ums_settings RENAME TO ums_platform_settings');
      await pg.query('ALTER INDEX IF EXISTS ums_settings_pkey RENAME TO ums_platform_settings_pkey');
      await pg.query('ALTER TABLE ums_platform_settings RENAME CONSTRAINT ums_settings_st_updated_by_fkey TO ums_platform_settings_st_updated_by_fkey');
    }
    await pg.query('COMMIT');
  } catch (e) {
    await pg.query('ROLLBACK');
    throw new Error(`Could not upgrade the old migration ledger (nothing was changed): ${e.message}`);
  }
  log('upgraded the migration ledger of the Admin/community branch (files renumbered 002-008 -> 008-014, no data changed)');
}

async function ensureLedger(pg, log) {
  const has = (await pg.query(`SELECT to_regclass(current_schema() || '.ums_schema_migrations') AS t`)).rows[0].t;
  if (has) return adoptLegacyLedger(pg, log);
  const existing = (await pg.query(
    `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name LIKE 'ums\\_%'`)).rows[0].n;
  if (existing > 0 && existing !== BASELINE_TABLES) {
    throw new Error(`Database "${pg.database}" has ${existing} ums_ tables but no migration ledger; expected 0 or ${BASELINE_TABLES}. ` +
      'Nothing was changed - inspect the database before migrating.');
  }
  await pg.query(`CREATE TABLE ums_schema_migrations (
    name varchar(200) PRIMARY KEY, checksum varchar(16) NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  if (existing === BASELINE_TABLES) {
    const sum = sha(fs.readFileSync(path.join(DIR, BASELINE), 'utf8'));
    await pg.query('INSERT INTO ums_schema_migrations (name, checksum) VALUES ($1, $2)', [BASELINE, sum]);
    log(`adopted existing database: ${BASELINE} recorded as applied (no data changed)`);
  }
}

async function applied(pg) {
  return new Map((await pg.query('SELECT name, checksum FROM ums_schema_migrations ORDER BY name')).rows.map((r) => [r.name, r.checksum]));
}

async function up({ log = console.log } = {}) {
  const pg = await connect();
  try {
    await ensureLedger(pg, log);
    const done = await applied(pg);
    let count = 0;
    for (const f of upFiles()) {
      const sql = fs.readFileSync(path.join(DIR, f), 'utf8');
      if (done.has(f)) {
        if (done.get(f) !== sha(sql)) log(`WARNING: ${f} was changed after it was applied (checksum differs)`);
        continue;
      }
      await pg.query('BEGIN');
      try {
        await pg.query(sql);
        await pg.query('INSERT INTO ums_schema_migrations (name, checksum) VALUES ($1, $2)', [f, sha(sql)]);
        await pg.query('COMMIT');
      } catch (e) {
        await pg.query('ROLLBACK');
        throw new Error(`${f} failed and was rolled back: ${e.message}`);
      }
      log(`applied ${f}`);
      count++;
    }
    log(count ? `${count} migration(s) applied.` : 'Database is up to date.');
  } finally { await pg.end(); }
}

async function status({ log = console.log } = {}) {
  const pg = await connect();
  try {
    const has = (await pg.query(`SELECT to_regclass(current_schema() || '.ums_schema_migrations') AS t`)).rows[0].t;
    const done = has ? await applied(pg) : new Map();
    for (const f of upFiles()) log(`${done.has(f) ? 'applied' : 'PENDING'}  ${f}`);
  } finally { await pg.end(); }
}

async function down({ log = console.log, confirm = false } = {}) {
  const pg = await connect();
  try {
    const last = (await pg.query('SELECT name FROM ums_schema_migrations ORDER BY name DESC LIMIT 1')).rows[0];
    if (!last) return log('Nothing to roll back.');
    if (last.name === BASELINE) throw new Error('The baseline schema cannot be rolled back (it would drop all UMS data).');
    const downFile = path.join(DIR, last.name.replace(/\.sql$/, '.down.sql'));
    if (!fs.existsSync(downFile)) throw new Error(`No rollback script for ${last.name}`);
    if (!confirm) {
      return log(`Would roll back ${last.name} using ${path.basename(downFile)}. This may drop objects (and their rows) that ` +
        'migration created. Re-run with --confirm to proceed.');
    }
    await pg.query('BEGIN');
    try {
      await pg.query(fs.readFileSync(downFile, 'utf8'));
      await pg.query('DELETE FROM ums_schema_migrations WHERE name = $1', [last.name]);
      await pg.query('COMMIT');
    } catch (e) {
      await pg.query('ROLLBACK');
      throw new Error(`Rollback of ${last.name} failed and was undone: ${e.message}`);
    }
    log(`rolled back ${last.name}`);
  } finally { await pg.end(); }
}

module.exports = { up, status, down };

if (require.main === module) {
  const cmd = process.argv[2] || 'up';
  const run = { up, status, down }[cmd];
  if (!run) { console.error(`unknown command ${cmd} (use up | status | down)`); process.exit(1); }
  run({ confirm: process.argv.includes('--confirm') }).catch((e) => { console.error(e.message); process.exit(1); });
}
