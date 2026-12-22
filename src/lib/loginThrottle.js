'use strict';
// Minimal in-memory brute-force guard for the login endpoint (per client address + username).
// Resets on restart and is per process; put a reverse-proxy rate limit in front for multi-process deployments.
const MAX_FAILURES = Number(process.env.LOGIN_MAX_FAILURES) || 8;
const WINDOW_MS = 15 * 60 * 1000;
const hits = new Map();

const key = (ip, username) => `${ip}|${String(username).toLowerCase()}`;
function isBlocked(ip, username) {
  const h = hits.get(key(ip, username));
  if (!h) return false;
  if (Date.now() - h.first > WINDOW_MS) { hits.delete(key(ip, username)); return false; }
  return h.count >= MAX_FAILURES;
}
function fail(ip, username) {
  const k = key(ip, username);
  const h = hits.get(k);
  if (!h || Date.now() - h.first > WINDOW_MS) hits.set(k, { count: 1, first: Date.now() });
  else h.count += 1;
  if (hits.size > 10000) hits.clear();   // bound memory
}
const succeed = (ip, username) => hits.delete(key(ip, username));

module.exports = { isBlocked, fail, succeed, resetForTests: () => hits.clear() };
