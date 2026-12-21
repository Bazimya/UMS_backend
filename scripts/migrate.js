/**
 * Creates the complete UMS database structure in PostgreSQL from the SQL files in backend/migrations/.
 *
 *   npm run migrate
 *
 * - Needs only the PostgreSQL settings (PG*) of backend/.env. It does NOT need the old MySQL database.
 * - Creates structure only: 51 tables, primary keys, foreign keys, indexes, identity columns. No records are inserted.
 * - Safe by default: it refuses to run when UMS tables already exist, so it can never overwrite existing data.
 */
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
const { Client } = require('pg');

(async () => {
  const dir = path.join(__dirname, '..', 'migrations');
  const files = fs.readdirSync(dir).filter((f) => /^\d+.*\.sql$/.test(f)).sort();
  if (!files.length) throw new Error('no migration files found in ' + dir);

  const pg = new Client();
  try { await pg.connect(); } catch (e) {
    console.error(`Cannot connect to PostgreSQL (${e.code || e.message}). Check PGHOST, PGPORT, PGUSER, PGPASSWORD and PGDATABASE in backend/.env.`);
    process.exit(1);
  }
  const existing = (await pg.query(
    `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name LIKE 'ums\\_%'`)).rows[0].n;
  if (existing > 0) {
    console.error(`Database "${process.env.PGDATABASE}" already contains ${existing} UMS table(s). Nothing was changed.\n` +
      'Use an empty database for a fresh setup (the migration never drops or overwrites existing data).');
    await pg.end();
    process.exit(1);
  }
  try {
    await pg.query('BEGIN');
    for (const f of files) {
      process.stdout.write(`applying ${f} ... `);
      await pg.query(fs.readFileSync(path.join(dir, f), 'utf8'));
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
