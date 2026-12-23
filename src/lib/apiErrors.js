'use strict';
// One JSON error format for every new API prefix: { error: { code, message, details? } }. Internal details are never returned.
const { AppError } = require('./http');

const PG_MESSAGES = {
  ums_account_profiles_nid_uq: [409, 'A person with this national ID already has an account'],
  ums_user_roles_one_supervisor: [409, 'The Checking Team already has a supervisor'],
  ums_approval_requests_one_pending: [409, 'A request of this type is already pending for this record'],
  ums_residents_nid_uq: [409, 'This National ID is already registered'],
  ums_residents_one_head: [409, 'This household already has a Household Head'],
  ums_relocation_requests_open: [409, 'This household already has an open relocation request'],
  ums_household_registrations_open: [409, 'This household already has an open Isibo registration'],
};

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  let status = 500;
  let code = 'INTERNAL_ERROR';
  let message = 'Internal server error';
  let details;
  if (err instanceof AppError) ({ status, code, message, details } = err);
  else if (err && err.type === 'entity.parse.failed') { status = 400; code = 'BAD_JSON'; message = 'Malformed JSON body'; }
  else if (err && err.code === 'LIMIT_FILE_SIZE') { status = 413; code = 'PAYLOAD_TOO_LARGE'; message = 'The file is larger than 5 MB'; }
  else if (err && err.name === 'MulterError') { status = 400; code = 'BAD_UPLOAD'; message = 'The upload could not be processed'; }
  else if (err && err.type === 'entity.too.large') { status = 413; code = 'PAYLOAD_TOO_LARGE'; message = 'Request body too large'; }
  else if (err && err.code === '23505') { [status, message] = PG_MESSAGES[err.constraint] || [409, 'A record with the same unique value already exists']; code = 'CONFLICT'; }
  else if (err && err.code === '23503') { status = 409; code = 'CONFLICT'; message = 'The record references, or is referenced by, other records'; }
  else if (err && err.code === '23001') { status = 409; code = 'CONFLICT'; message = 'These records are append-only and cannot be changed or deleted'; }
  else if (err && ['22P02', '22003', '22007', '22008', '22001'].includes(err.code)) { status = 400; code = 'BAD_REQUEST'; message = 'A value is out of range or malformed'; }
  if (status === 500) console.error('[admin-api]', req.method, req.originalUrl, err && (err.code || ''), err && err.message);   // never the body or parameters
  res.status(status).json({ error: { code, message, ...(details ? { details } : {}) } });
}

module.exports = { errorHandler };
