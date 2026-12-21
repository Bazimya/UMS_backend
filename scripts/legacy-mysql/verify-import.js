/**
 * Phase 2c - verify the PostgreSQL copy against MySQL: row counts and every cell of every row.
 * (ums_users.usr_password is verified with bcrypt.compare against the original plain value.)
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });
const mysql = require('mysql2/promise');
const { Client, types } = require('pg');
const bcrypt = require('bcryptjs');
types.setTypeParser(1082, (v) => v);
types.setTypeParser(1114, (v) => v);

const q = (id) => '"' + id + '"';
async function main() {
  const my = await mysql.createConnection({
    host: process.env.MYSQL_HOST, user: process.env.MYSQL_USER, password: process.env.MYSQL_PASSWORD,
    database: process.env.MYSQL_DATABASE, dateStrings: true });
  const pg = new Client(); await pg.connect();
  const [tables] = await my.query(`SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_TYPE='BASE TABLE'`, [process.env.MYSQL_DATABASE]);
  let bad = 0, rowsChecked = 0;
  for (const { TABLE_NAME: n } of tables) {
    const [mr, fields] = await my.query(`SELECT * FROM \`${n}\``);
    const pr = (await pg.query(`SELECT * FROM ${q(n)}`)).rows;
    if (mr.length !== pr.length) { console.log(`COUNT MISMATCH ${n}: mysql=${mr.length} pg=${pr.length}`); bad++; continue; }
    const norm = (v) => (v === null || v === undefined ? null : String(v));
    const key = (r) => JSON.stringify(fields.map((f) => (n === 'ums_users' && f.name === 'usr_password') ? '' : norm(r[f.name])));
    const pgSet = new Map(); pr.forEach((r) => pgSet.set(key(r), (pgSet.get(key(r)) || 0) + 1));
    for (const r of mr) {
      const k = key(r);
      if (!pgSet.get(k)) { console.log(`ROW MISSING/DIFFERENT in ${n}:`, k); bad++; } else pgSet.set(k, pgSet.get(k) - 1);
      rowsChecked++;
    }
    if (n === 'ums_users') {
      for (const r of mr) {
        const p = pr.find((x) => x.usr_id === r.usr_id);
        if (!p || !bcrypt.compareSync(String(r.usr_password), p.usr_password)) { console.log('PASSWORD MISMATCH for user id', r.usr_id); bad++; }
      }
    }
  }
  console.log(bad ? `\n${bad} problem(s) found.` : `\nOK - ${tables.length} tables, ${rowsChecked} rows identical (passwords verified via bcrypt).`);
  await my.end(); await pg.end();
  process.exit(bad ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
