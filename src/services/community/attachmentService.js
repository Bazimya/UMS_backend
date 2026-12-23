'use strict';
/**
 * Secure file attachments (evidence, relocation documents, photos).
 *  - Only JPEG, PNG and PDF; the content must match the declared type (magic bytes) and be at most 5 MB.
 *  - Stored privately under a random name (never served statically); the original name is kept as metadata only.
 *  - Downloaded only through GET /api/attachments/:id after the owning module authorises the actor.
 *  - Files are never deleted through the API (history is preserved).
 * Each owning module registers an access policy with register(ownerType, { access(db, actor, ownerId, write) }).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pool } = require('../../db');
const audit = require('../../lib/audit');
const { conflict, invalid, notFound } = require('../../lib/http');

const MAX_BYTES = 5 * 1024 * 1024;
const TYPES = {
  'image/jpeg': { ext: 'jpg', magic: [0xff, 0xd8, 0xff] },
  'image/png': { ext: 'png', magic: [0x89, 0x50, 0x4e, 0x47] },
  'application/pdf': { ext: 'pdf', magic: [0x25, 0x50, 0x44, 0x46] },
};
const DIR = process.env.UPLOAD_PRIVATE_DIR || path.join(__dirname, '..', '..', '..', 'private-uploads');
const owners = new Map();
const register = (type, policy) => owners.set(type, policy);

function cleanName(name) {
  const base = path.basename(String(name || 'file')).replace(/[^\w.\- ()]/g, '_').slice(0, 150);
  return base || 'file';
}

function validateFile(file) {
  if (!file || !file.buffer || !file.buffer.length) throw invalid({ file: 'is required' });
  const t = TYPES[file.mimetype];
  if (!t) throw invalid({ file: 'must be a JPEG, PNG or PDF file' });
  if (file.buffer.length > MAX_BYTES) throw invalid({ file: 'is larger than 5 MB' });
  if (!t.magic.every((b, i) => file.buffer[i] === b)) throw invalid({ file: 'content does not match its declared type' });
  return t;
}

async function save(tx, ctx, ownerType, ownerId, file) {
  const policy = owners.get(ownerType);
  if (!policy) throw notFound('Unknown attachment target');
  if (!(await policy.access(tx, ctx.actor, ownerId, true))) throw notFound('Record not found');
  const t = validateFile(file);
  const stored = `${crypto.randomBytes(16).toString('hex')}.${t.ext}`;
  const sha = crypto.createHash('sha256').update(file.buffer).digest('hex');
  const r = (await tx.query(
    `INSERT INTO ums_attachments (att_owner_type, att_owner_id, att_original_name, att_stored_name, att_mime, att_size, att_sha256, att_uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING att_id, att_created_at`,
    [ownerType, ownerId, cleanName(file.originalname), stored, file.mimetype, file.buffer.length, sha, ctx.actor.userId])).rows[0];
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(DIR, stored), file.buffer, { mode: 0o600, flag: 'wx' });
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'ATTACHMENT_ADDED', entityType: ownerType, entityId: ownerId, newValues: { attachment_id: r.att_id, mime: file.mimetype, size: file.buffer.length, sha256: sha } });
  return { id: r.att_id, name: cleanName(file.originalname), mime: file.mimetype, size: file.buffer.length, created_at: r.att_created_at };
}

async function list(actor, ownerType, ownerId) {
  const policy = owners.get(ownerType);
  if (!policy || !(await policy.access(pool, actor, ownerId, false))) throw notFound('Record not found');
  const rows = (await pool.query('SELECT att_id, att_original_name, att_mime, att_size, att_created_at, att_uploaded_by FROM ums_attachments WHERE att_owner_type = $1 AND att_owner_id = $2 ORDER BY att_id', [ownerType, ownerId])).rows;
  return rows.map((r) => ({ id: r.att_id, name: r.att_original_name, mime: r.att_mime, size: r.att_size, created_at: r.att_created_at, uploaded_by: r.att_uploaded_by }));
}

async function open(actor, id) {
  const a = (await pool.query('SELECT * FROM ums_attachments WHERE att_id = $1', [id])).rows[0];
  const policy = a && owners.get(a.att_owner_type);
  if (!a || !policy || !(await policy.access(pool, actor, a.att_owner_id, false))) throw notFound('Attachment not found');
  const file = path.join(DIR, a.att_stored_name);
  if (!fs.existsSync(file)) throw conflict('The stored file is missing');
  return { file, mime: a.att_mime, name: a.att_original_name };
}

module.exports = { register, save, list, open, MAX_BYTES };
