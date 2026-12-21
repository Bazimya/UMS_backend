'use strict';
// PostgreSQL connection (replaces CodeIgniter's mysqli database library).
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Pool, types } = require('pg');

// MySQL/CodeIgniter returned DATE / TIMESTAMP columns as plain strings ('2022-01-12',
// '2022-03-20 21:34:00') and every integer as a number; keep exactly that.
types.setTypeParser(1082, (v) => v);          // date
types.setTypeParser(1114, (v) => v);          // timestamp
types.setTypeParser(20, (v) => Number(v));    // bigint (count(*) etc.)
types.setTypeParser(1700, (v) => Number(v));  // numeric

const pool = new Pool();

/** Runs a query and returns the rows (array of plain objects, like $query->result()). */
async function rows(sql, params = []) {
  const r = await pool.query(sql, params);
  return r.rows;
}

/** CodeIgniter models in this project return `false` when a SELECT finds no rows. */
async function rowsOrFalse(sql, params = []) {
  const r = await rows(sql, params);
  return r.length > 0 ? r : false;
}

/** Runs an INSERT ... RETURNING and gives back the first column of the first row ($this->db->insert_id()). */
async function insertId(sql, params = []) {
  const r = await pool.query(sql, params);
  return r.rows[0] ? Object.values(r.rows[0])[0] : null;
}

/** Builds and runs an INSERT from an object (CI: $this->db->insert($table, $data)). */
async function insert(table, data, returning) {
  const keys = Object.keys(data);
  const sql = `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(', ')})` +
    (returning ? ` RETURNING ${returning}` : '');
  const r = await pool.query(sql, keys.map((k) => data[k]));
  return returning ? r.rows[0][returning] : true;
}

// TIMESTAMPDIFF(...) equivalents used by the original queries
const AGE_YEARS = (col) => `date_part('year', age(CURRENT_DATE, ${col}))::int`;
const AGE_MONTHS = (col) => `(date_part('year', age(CURRENT_DATE, ${col})) * 12 + date_part('month', age(CURRENT_DATE, ${col})))::int`;
const AGE_DAYS = (col) => `(CURRENT_DATE - ${col})::int`;

module.exports = { pool, rows, rowsOrFalse, insert, insertId, AGE_YEARS, AGE_MONTHS, AGE_DAYS };
