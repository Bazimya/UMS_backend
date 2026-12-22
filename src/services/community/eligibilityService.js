'use strict';
/**
 * Election-specific eligibility. A National ID alone never makes a person eligible. Admin sets the criteria per election
 * (ums_elections.el_eligibility); the enforceable vocabulary is deliberately small and explicit:
 *
 *   min_age                    whole number; never lower than the platform adult age (children cannot vote)
 *   require_verified_resident  boolean; default TRUE - the Isibo Leader must have verified the resident
 *
 * Always required (not configurable): an active resident with an activated account and a National ID, in an active household
 * located inside the election's area (its Isibo or Akagali). Any other key is stored as a note and NOT enforced.
 */
const { invalid } = require('../../lib/http');
const { ageYears } = require('../../lib/pii');

function validateCriteria(c) {
  const errs = [];
  if (c && c.min_age !== undefined && (!Number.isInteger(c.min_age) || c.min_age < 1 || c.min_age > 120)) errs.push('min_age must be a whole number between 1 and 120');
  if (c && c.require_verified_resident !== undefined && typeof c.require_verified_resident !== 'boolean') errs.push('require_verified_resident must be true or false');
  if (errs.length) throw invalid({ eligibility: errs.join('; ') });
}

const resolve = (criteria, adultAge) => ({
  minAge: Math.max(Number.isInteger(criteria && criteria.min_age) ? criteria.min_age : adultAge, adultAge),
  requireVerified: !(criteria && criteria.require_verified_resident === false) });

/** r needs: res_status, res_user_id, res_national_id, res_dob, res_verification, hh_status, hh_isibo_code, cell_code */
function evaluate(election, r, adultAge, now = new Date()) {
  const { minAge, requireVerified } = resolve(election.el_eligibility, adultAge);
  const reasons = [];
  if (r.res_status !== 'ACTIVE') reasons.push('NOT_ACTIVE');
  if (!r.res_user_id) reasons.push('NO_ACCOUNT');
  if (!r.res_national_id) reasons.push('NO_NATIONAL_ID');
  if (ageYears(r.res_dob, now) < minAge) reasons.push('UNDER_MINIMUM_AGE');
  if (requireVerified && r.res_verification !== 'VERIFIED') reasons.push('NOT_VERIFIED');
  if (r.hh_status !== 'ACTIVE') reasons.push('HOUSEHOLD_NOT_ACTIVE');
  const inArea = election.el_scope_type === 'ISIBO' ? r.hh_isibo_code === election.el_scope_id : r.cell_code === election.el_scope_id;
  if (!inArea) reasons.push('OUTSIDE_ELECTION_AREA');
  return { eligible: reasons.length === 0, reasons };
}

module.exports = { validateCriteria, resolve, evaluate };
