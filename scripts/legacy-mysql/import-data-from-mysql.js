/**
 * Phase 2b - copy ALL existing records from the live MySQL `ums` database into PostgreSQL.
 *
 * - MySQL is only read; nothing in it is modified or deleted.
 * - Every row of every table is copied unchanged (same primary keys, same values).
 * - The only transformation: ums_users.usr_password. The original system stored (and compared)
 *   passwords as PLAIN TEXT. They are converted to bcrypt hashes while copying so that no plain-text
 *   password is stored in PostgreSQL, and every existing user keeps logging in with the same
 *   credentials (the login compares with bcrypt).
 * - Identity sequences are set to continue exactly where MySQL's AUTO_INCREMENT counters were.
 *
 * Usage: node scripts/legacy-mysql/import-data-from-mysql.js
 * Refuses to run if the PostgreSQL tables already contain rows (use --force to truncate first).
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
const mysql = require('mysql2/promise');
const { Client } = require('pg');
const bcrypt = require('bcryptjs');

const FORCE = process.argv.includes('--force');
const q = (id) => '"' + String(id).replace(/"/g, '""') + '"';
const BCRYPT_RE = /^\$2[aby]\$\d{2}\$.{53}$/;

async function main() {
  const my = await mysql.createConnection({
    host: process.env.MYSQL_HOST, user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD, database: process.env.MYSQL_DATABASE,
    dateStrings: true, // keep DATE / TIMESTAMP values exactly as MySQL prints them
  });
  const pg = new Client();
  await pg.connect();
  const db = process.env.MYSQL_DATABASE;

  const [tables] = await my.query(
    `SELECT TABLE_NAME, AUTO_INCREMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_TYPE='BASE TABLE'`, [db]);
  const [fks] = await my.query(
    `SELECT DISTINCT TABLE_NAME, REFERENCED_TABLE_NAME FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA=? AND REFERENCED_TABLE_NAME IS NOT NULL`, [db]);

  // topological order: referenced tables first
  const names = tables.map((t) => t.TABLE_NAME);
  const deps = Object.fromEntries(names.map((n) => [n, new Set()]));
  for (const f of fks) if (f.TABLE_NAME !== f.REFERENCED_TABLE_NAME) deps[f.TABLE_NAME].add(f.REFERENCED_TABLE_NAME);
  const order = [];
  const seen = new Set();
  const visit = (n) => { if (seen.has(n)) return; seen.add(n); deps[n].forEach(visit); order.push(n); };
  names.sort().forEach(visit);

  const existing = [];
  for (const n of order) {
    const r = await pg.query(`SELECT count(*)::int AS c FROM ${q(n)}`);
    if (r.rows[0].c > 0) existing.push(n);
  }
  if (existing.length && !FORCE) {
    console.error('PostgreSQL already has data in:', existing.join(', '), '\nRe-run with --force to truncate and re-copy.');
    process.exit(1);
  }

  await pg.query('BEGIN');
  try {
    if (existing.length) await pg.query(`TRUNCATE ${order.map(q).join(', ')} RESTART IDENTITY CASCADE`);
    let total = 0;
    for (const n of order) {
      const [rows, fields] = await my.query(`SELECT * FROM ${q(n).replace(/"/g, '`')}`);
      if (!rows.length) { console.log(`${n.padEnd(24)} 0`); continue; }
      const colNames = fields.map((f) => f.name);
      for (const row of rows) {
        const vals = colNames.map((c) => {
          let v = row[c];
          if (n === 'ums_users' && c === 'usr_password' && !BCRYPT_RE.test(v)) v = bcrypt.hashSync(String(v), 10);
          return v;
        });
        // OVERRIDING SYSTEM VALUE lets us keep the original ids on identity columns
        await pg.query(
          `INSERT INTO ${q(n)} (${colNames.map(q).join(', ')}) OVERRIDING SYSTEM VALUE VALUES (${colNames.map((_, i) => '$' + (i + 1)).join(', ')})`, vals);
      }
      total += rows.length;
      console.log(`${n.padEnd(24)} ${rows.length}`);
    }

    // continue identity sequences where MySQL AUTO_INCREMENT was
    for (const t of tables) {
      const idCol = await pg.query(
        `SELECT column_name FROM information_schema.columns WHERE table_name=$1 AND table_schema=current_schema() AND is_identity='YES'`, [t.TABLE_NAME]);
      if (idCol.rows.length) {
        const next = t.AUTO_INCREMENT || 1;
        await pg.query(`ALTER TABLE ${q(t.TABLE_NAME)} ALTER COLUMN ${q(idCol.rows[0].column_name)} RESTART WITH ${Number(next)}`);
      }
    }
    await pg.query('COMMIT');
    console.log(`\nDone. ${total} rows copied across ${order.length} tables.`);
  } catch (e) {
    await pg.query('ROLLBACK');
    console.error('Copy failed, rolled back:', e.message);
    process.exitCode = 1;
  }
  await my.end();
  await pg.end();
}
main().catch((e) => { console.error(e); process.exit(1); });
