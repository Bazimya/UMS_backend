'use strict';
// Audit logging. Records are written INSIDE the caller's transaction (so a change and its audit record commit or
// fail together). The table is append-only (database trigger), see migrations/002_admin_foundation.sql.

const SENSITIVE_KEY = /pass(word)?|hash|secret|token|authorization|cookie|private.?key|ciphertext/i;

/** Deep copy without any secret-looking key; keeps audit rows free of passwords and tokens. */
function redact(value, depth = 0) {
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object') return value;
  if (depth > 6) return '[truncated]';
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((x) => redact(x, depth + 1));
  const out = {};
  for (const [k, val] of Object.entries(value)) if (!SENSITIVE_KEY.test(k)) out[k] = redact(val, depth + 1);
  return out;
}

/**
 * @param db     a pg client (inside a transaction) or the pool
 * @param entry  { actor: {userId, username}|null, action, entityType, entityId, reason, oldValues, newValues,
 *                 approvalId, incidentId, ip }
 */
async function record(db, entry) {
  const a = entry.actor || {};
  await db.query(
    `INSERT INTO ums_audit_logs (audit_actor_id, audit_actor_name, audit_action, audit_entity_type, audit_entity_id,
        audit_reason, audit_old, audit_new, audit_approval_id, audit_incident_id, audit_ip)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [a.userId ?? null, a.username ?? null, entry.action, entry.entityType, entry.entityId == null ? null : String(entry.entityId),
      entry.reason ?? null,
      entry.oldValues === undefined ? null : JSON.stringify(redact(entry.oldValues)),
      entry.newValues === undefined ? null : JSON.stringify(redact(entry.newValues)),
      entry.approvalId ?? null, entry.incidentId ?? null, entry.ip ?? null]);
}

module.exports = { record, redact };
