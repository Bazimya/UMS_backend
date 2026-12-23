'use strict';
// Small HTTP toolkit for the Admin API: typed errors, input validation (no extra dependency) and pagination.

class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.expose = true;
  }
}
const badRequest = (m, d) => new AppError(400, 'BAD_REQUEST', m, d);
const unauthorized = (m = 'Authentication required') => new AppError(401, 'UNAUTHENTICATED', m);
const forbidden = (m = 'You are not allowed to perform this action') => new AppError(403, 'FORBIDDEN', m);
const notFound = (m = 'Not found') => new AppError(404, 'NOT_FOUND', m);
const conflict = (m, d) => new AppError(409, 'CONFLICT', m, d);
const invalid = (details) => new AppError(422, 'VALIDATION_FAILED', 'Some fields are invalid', details);

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/* ------------------------------------------------------------------ validation
 * validate(input, { field: rule }) returns ONLY the declared fields (so request bodies can never inject extra
 * columns) or throws a 422 listing every problem.  A rule is created with the helpers below.            */
const rule = (type, opts) => ({ type, ...opts });
const v = {
  str: (o = {}) => rule('str', { min: 1, max: 255, ...o }),
  int: (o = {}) => rule('int', o),
  bool: (o = {}) => rule('bool', o),
  oneOf: (values, o = {}) => rule('oneOf', { values, ...o }),
  list: (item, o = {}) => rule('list', { item, max: 20, ...o }),
  date: (o = {}) => rule('date', o),
  object: (o = {}) => rule('object', { maxBytes: 10000, ...o }),
};

function check(r, val) {
  switch (r.type) {
    case 'str': {
      if (typeof val !== 'string') return ['must be a string'];
      const s = r.trim === false ? val : val.trim();
      if (s.length < r.min) return [r.min <= 1 ? 'is required' : `must have at least ${r.min} characters`];
      if (s.length > r.max) return [`must have at most ${r.max} characters`];
      if (r.pattern && !r.pattern.test(s)) return [r.patternMessage || 'has an invalid format'];
      return [null, r.lower ? s.toLowerCase() : s];
    }
    case 'int': {
      const n = typeof val === 'string' && /^-?\d+$/.test(val) ? Number(val) : val;
      if (!Number.isSafeInteger(n)) return ['must be an integer'];
      if (r.min !== undefined && n < r.min) return [`must be at least ${r.min}`];
      if (r.max !== undefined && n > r.max) return [`must be at most ${r.max}`];
      return [null, n];
    }
    case 'bool':
      if (val === true || val === 'true') return [null, true];
      if (val === false || val === 'false') return [null, false];
      return ['must be true or false'];
    case 'oneOf':
      return r.values.includes(val) ? [null, val] : [`must be one of: ${r.values.join(', ')}`];
    case 'list': {
      if (!Array.isArray(val)) return ['must be a list'];
      if (val.length > r.max) return [`must have at most ${r.max} items`];
      const out = [];
      for (const item of val) {
        const [err, clean] = check(r.item, item);
        if (err) return [`contains an invalid item (${err})`];
        out.push(clean);
      }
      return [null, r.unique ? [...new Set(out)] : out];
    }
    case 'date': {
      if (typeof val !== 'string' || !/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(val)) {
        return ['must be an ISO 8601 date/time'];
      }
      const d = new Date(val);
      return Number.isNaN(d.getTime()) ? ['is not a valid date'] : [null, d.toISOString()];
    }
    case 'object': {
      if (val === null || typeof val !== 'object' || Array.isArray(val)) return ['must be an object'];
      if (Buffer.byteLength(JSON.stringify(val)) > r.maxBytes) return [`is too large (max ${r.maxBytes} bytes)`];
      return [null, val];
    }
    default: return ['unsupported rule'];
  }
}

function validate(input, schema) {
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const out = {};
  const errors = {};
  for (const [field, r] of Object.entries(schema)) {
    const val = body[field];
    if (val === undefined || val === null || val === '') {
      if (r.optional) continue;
      errors[field] = 'is required';
      continue;
    }
    const [err, clean] = check(r, val);
    if (err) errors[field] = err; else out[field] = clean;
  }
  if (Object.keys(errors).length) throw invalid(errors);
  return out;
}

/** Positive integer path parameter, e.g. /leaders/:id */
function idParam(value, name = 'id') {
  if (!/^\d{1,9}$/.test(String(value)) || Number(value) < 1) throw badRequest(`Invalid ${name}`);
  return Number(value);
}

/* ------------------------------------------------------------------ pagination */
function pagination(query, { defaultLimit = 20, maxLimit = 100 } = {}) {
  const { page, limit } = validate(query, {
    page: v.int({ min: 1, max: 1000000, optional: true }),
    limit: v.int({ min: 1, max: maxLimit, optional: true }) });
  const p = page || 1;
  const l = limit || defaultLimit;
  return { page: p, limit: l, offset: (p - 1) * l };
}
const pageResult = (data, total, { page, limit }) => ({
  data, pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } });

/** A reason that must be recorded for every sensitive action. */
const reasonRule = (o = {}) => v.str({ min: 5, max: 2000, ...o });
const evidenceRule = () => v.list(v.str({ min: 1, max: 500 }), { max: 10, optional: true });

module.exports = {
  AppError, badRequest, unauthorized, forbidden, notFound, conflict, invalid, asyncHandler,
  v, validate, idParam, pagination, pageResult, reasonRule, evidenceRule };
