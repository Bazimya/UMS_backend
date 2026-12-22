'use strict';
// Configuration stored in ums_settings (e.g. open decision OD-03). Read on every use: changes apply immediately.
const { pool } = require('../db');

async function getSetting(key, fallback = null) {
  const r = await pool.query('SELECT value FROM ums_settings WHERE key = $1', [key]);
  return r.rows[0] ? r.rows[0].value : fallback;
}
/** OD-03: Village Leader role. false until the project owner formally decides it (VIL-14). */
const villageLeaderEnabled = async () => (await getSetting('od03.village_leader_enabled', false)) === true;

module.exports = { getSetting, villageLeaderEnabled };
