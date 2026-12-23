'use strict';
// Transaction helper: every multi-record write of the Admin module runs through this.
const { pool } = require('../db');

/** Runs fn(client) in one transaction; commits on success, rolls back (and rethrows) on any error. */
async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* connection already broken */ }
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { withTransaction };
