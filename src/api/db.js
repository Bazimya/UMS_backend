'use strict';
const { pool } = require('../db');
/** runs fn(client) in a transaction */
async function tx(fn) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const out = await fn(c); await c.query('COMMIT'); return out; } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const one = async (q, sql, params) => (await q.query(sql, params)).rows[0];
module.exports = { pool, tx, one };
