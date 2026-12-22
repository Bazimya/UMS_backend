'use strict';
// Helpers for personal data: National IDs are masked everywhere except the owner's own household view.
const maskNid = (nid) => (nid ? `${'*'.repeat(Math.max(0, nid.length - 4))}${nid.slice(-4)}` : null);

/** Whole years between a date (YYYY-MM-DD or Date) and now. */
function ageYears(dob, now = new Date()) {
  const d = new Date(dob);
  let age = now.getUTCFullYear() - d.getUTCFullYear();
  const m = now.getUTCMonth() - d.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < d.getUTCDate())) age -= 1;
  return age;
}

/** CHILD | ADULT_WITH_ID | ADULT_NO_ID - the distinction the specification requires. */
function categoryOf(dob, nationalId, adultAge, now) {
  if (ageYears(dob, now) < adultAge) return 'CHILD';
  return nationalId ? 'ADULT_WITH_ID' : 'ADULT_NO_ID';
}

module.exports = { maskNid, ageYears, categoryOf };
