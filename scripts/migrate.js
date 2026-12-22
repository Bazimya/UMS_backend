/**
 * Applies the SQL files in backend/migrations/ to PostgreSQL.
 *
 *   npm run migrate
 *
 * - Needs only the PostgreSQL settings (PG*) of backend/.env. It does NOT need the old MySQL database.
 * - Never drops, truncates or overwrites anything: migrations only create structure (and static lookup rows).
 * - Applied files are recorded in the table ums_schema_migrations, so each file runs exactly once.
 *   - Empty database: every file is applied (one transaction, all-or-nothing).
 *   - Database created by the original single-file migration (UMS tables, no ums_schema_migrations table):
 *     001_schema.sql is recorded as already applied (baseline) and only the newer files are applied.
 *   - Otherwise: only the files that are not yet recorded are applied.
 */
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
const { Client } = require('pg');

const BASELINE = '001_schema.sql';
const TRACKING = 'ums_schema_migrations';

(async () => {
  const dir = path.join(__dirname, '..', 'migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d+.*\.sql$/.test(f)).sort();
  if (!files.length) throw new Error('no migration files found in ' + dir);

  const pg = new Client();
  try { await pg.connect(); } catch (e) {
    console.error(`Cannot connect to PostgreSQL (${e.code || e.message}). Check PGHOST, PGPORT, PGUSER, PGPASSWORD and PGDATABASE in backend/.env.`);
    process.exit(1);
  }
  const tableExists = async (name) => (await pg.query(
    'SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1', [name])).rowCount > 0;
  const umsTables = (await pg.query(
    `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name LIKE 'ums\\_%' AND table_name <> $1`,
    [TRACKING])).rows[0].n;

  let applied;
  let baseline = false;
  if (await tableExists(TRACKING)) {
    applied = new Set((await pg.query(`SELECT filename FROM ${TRACKING}`)).rows.map((r) => r.filename));
  } else if (umsTables === 0) {
    applied = new Set();                                    // empty database: everything is pending
  } else if (await tableExists('ums_users') && await tableExists('ums_leaders') && await tableExists('ums_roles')) {
    applied = new Set([BASELINE]);                          // created by the original single-file migration
    baseline = true;
  } else {
    console.error(`Database "${process.env.PGDATABASE}" contains ${umsTables} UMS table(s) but is not a complete UMS database. Nothing was changed.`);
    await pg.end();
    process.exit(1);
  }

  const pending = files.filter((f) => !applied.has(f));
  if (!pending.length) {
    console.log('Database is up to date. Nothing to apply.');
    await pg.end();
    return;
  }
  try {
    await pg.query('BEGIN');
    await pg.query(`CREATE TABLE IF NOT EXISTS ${TRACKING} (filename varchar(200) PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    if (baseline) {
      await pg.query(`INSERT INTO ${TRACKING} (filename) VALUES ($1)`, [BASELINE]);
      console.log(`${BASELINE} was already applied (existing UMS tables found) - recorded as baseline`);
    }
    for (const f of pending) {
      process.stdout.write(`applying ${f} ... `);
      await pg.query(fs.readFileSync(path.join(dir, f), 'utf8'));
      await pg.query(`INSERT INTO ${TRACKING} (filename) VALUES ($1)`, [f]);
      console.log('done');
    }
    await pg.query('COMMIT');
  } catch (e) {
    await pg.query('ROLLBACK');
    console.error('Migration failed and was rolled back:', e.message);
    await pg.end();
    process.exit(1);
  }
  const q = async (sql) => (await pg.query(sql)).rows[0].n;
  console.log(`\nUMS database ready: ${await q(`SELECT count(*)::int n FROM information_schema.tables WHERE table_schema = current_schema()`)} tables, ` +
    `${await q(`SELECT count(*)::int n FROM information_schema.table_constraints WHERE table_schema = current_schema() AND constraint_type = 'PRIMARY KEY'`)} primary keys, ` +
    `${await q(`SELECT count(*)::int n FROM information_schema.table_constraints WHERE table_schema = current_schema() AND constraint_type = 'FOREIGN KEY'`)} foreign keys, ` +
    `${await q(`SELECT count(*)::int n FROM pg_indexes WHERE schemaname = current_schema()`)} indexes.`);
  await pg.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
