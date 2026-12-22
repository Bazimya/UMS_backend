'use strict';
// Shared helpers of the /api/v1 JSON API: errors, async handlers, validation, auth guards.
const { loadPrincipal, audit } = require('../lib/auth');

class HttpError extends Error {
  constructor(status, code, message, details) { super(message); this.status = status; this.code = code; this.details = details; }
}
const bad = (message, details) => new HttpError(400, 'validation_failed', message, details);
const forbidden = (message = 'You are not allowed to do this') => new HttpError(403, 'forbidden', message);
const notFound = (what = 'Record') => new HttpError(404, 'not_found', `${what} not found`);
const conflict = (message, details) => new HttpError(409, 'conflict', message, details);

/** wraps an async route handler; the value it returns is sent as { data } */
const h = (fn) => async (req, res, next) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.status(req.method === 'POST' && res.statusCode === 200 ? 201 : res.statusCode).json({ data: out === undefined ? null : out });
  } catch (e) { next(e); }
};

/**
 * Minimal schema validation. schema: { field: { type: 'string'|'int'|'date'|'bool'|'enum', required, max, min, values, pattern } }
 * Returns a clean object with only the declared fields; throws 400 with per-field messages.
 */
function validate(body, schema) {
  const out = {}; const errors = {};
  for (const [k, rule] of Object.entries(schema)) {
    let v = body == null ? undefined : body[k];
    if (typeof v === 'string') v = v.trim();
    if (v === undefined || v === null || v === '') {
      if (rule.required) errors[k] = 'required';
      else if (rule.default !== undefined) out[k] = rule.default;
      continue;
    }
    switch (rule.type) {
      case 'int': {
        const n = Number(v);
        if (!Number.isInteger(n)) { errors[k] = 'must be a whole number'; continue; }
        if (rule.min !== undefined && n < rule.min) { errors[k] = `must be >= ${rule.min}`; continue; }
        if (rule.max !== undefined && n > rule.max) { errors[k] = `must be <= ${rule.max}`; continue; }
        v = n; break;
      }
      case 'date':
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v)) || Number.isNaN(Date.parse(v))) { errors[k] = 'must be a date YYYY-MM-DD'; continue; }
        v = String(v); break;
      case 'bool': v = v === true || v === 'true' || v === 1 || v === '1'; break;
      case 'enum':
        if (!rule.values.includes(v)) { errors[k] = `must be one of: ${rule.values.join(', ')}`; continue; }
        break;
      case 'object': if (typeof v !== 'object') { errors[k] = 'must be an object'; continue; } break;
      default:
        v = String(v);
        if (rule.max && v.length > rule.max) { errors[k] = `at most ${rule.max} characters`; continue; }
        if (rule.pattern && !rule.pattern.test(v)) { errors[k] = rule.message || 'invalid format'; continue; }
    }
    out[k] = v;
  }
  if (Object.keys(errors).length) throw bad('Some fields are invalid', errors);
  return out;
}

/** every /api/v1 route requires a logged-in, active account */
const requireAuth = (req, res, next) => loadPrincipal(req).then((p) => {
  if (!p) return next(new HttpError(401, 'unauthenticated', 'Please log in'));
  req.user = p; return next();
}, next);

const requireRole = (...roles) => (req, res, next) => (
  roles.includes(req.user.role) ? next() : next(forbidden()));

/** CSRF defence for cookie auth: state-changing requests must carry a header a cross-site form cannot set */
const requireAppHeader = (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.get('X-UMS-Client') !== '1') return next(new HttpError(403, 'csrf', 'Missing X-UMS-Client header'));
  return next();
};

module.exports = { HttpError, bad, forbidden, notFound, conflict, h, validate, requireAuth, requireRole, requireAppHeader, audit };
