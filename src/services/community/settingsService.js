'use strict';
// Platform settings (Senior Admin editable). Values are validated per key; every change is audited with its reason.
const { pool } = require('../../db');
const audit = require('../../lib/audit');
const { invalid, notFound } = require('../../lib/http');

const RULES = {
  adult_age_years: { min: 1, max: 30 },
  relocation_completion_hours: { min: 1, max: 24 * 30 },
  invitation_valid_hours: { min: 1, max: 24 * 60 },
  invitation_max_failed_attempts: { min: 1, max: 20 },
};

async function get(db, key) {
  const r = (await db.query('SELECT st_value FROM ums_platform_settings WHERE st_key = $1', [key])).rows[0];
  if (!r) throw new Error(`setting ${key} is missing`);
  return r.st_value;
}

async function list() {
  const rows = (await pool.query('SELECT st_key, st_value, st_description, st_updated_at FROM ums_platform_settings ORDER BY st_key COLLATE "C"')).rows;
  return rows.map((r) => ({ key: r.st_key, value: r.st_value, description: r.st_description, updated_at: r.st_updated_at }));
}

async function update(tx, ctx, key, value, reason) {
  const rule = RULES[key];
  const cur = (await tx.query('SELECT st_value FROM ums_platform_settings WHERE st_key = $1 FOR UPDATE', [key])).rows[0];
  if (!cur || !rule) throw notFound('Setting not found');
  if (!Number.isInteger(value) || value < rule.min || value > rule.max) throw invalid({ value: `must be a whole number between ${rule.min} and ${rule.max}` });
  await tx.query('UPDATE ums_platform_settings SET st_value = $2, st_updated_by = $3, st_updated_at = now() WHERE st_key = $1', [key, JSON.stringify(value), ctx.actor.userId]);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'SETTING_CHANGED', entityType: 'SETTING', entityId: key, reason, oldValues: { value: cur.st_value }, newValues: { value } });
  return { key, value };
}

module.exports = { get, list, update, RULES };
