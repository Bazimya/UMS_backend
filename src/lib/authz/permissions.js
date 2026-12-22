'use strict';
/**
 * Permission and role codes. The rows themselves are seeded by migrations/002_admin_foundation.sql
 * (tests/authz.test.js fails if a code here is missing from the database).
 *
 * To add a capability for a future module (Isibo / Akagali): INSERT it into ums_authz_permissions, map it to the
 * roles that may use it in ums_authz_role_permissions with a new migration, add the constant here, then protect the
 * route with requireAny(P.x) and - for jurisdiction-bound data - actor.covers(P.x, jurisdiction) / scopeSql().
 */
const P = Object.freeze({
  ADMIN_ACCOUNT_READ: 'admin.account.read',
  ADMIN_ACCOUNT_MANAGE: 'admin.account.manage',
  LEADER_READ: 'leader.read',
  LEADER_CREATE: 'leader.create',
  LEADER_UPDATE: 'leader.update',
  LEADER_STATUS_MANAGE: 'leader.status.manage',
  LEADER_SUSPENSION_REQUEST: 'leader.suspension.request',
  LEADER_SUSPENSION_DECIDE: 'leader.suspension.decide',
  LEADER_SUSPENSION_DECIDE_SENIOR: 'leader.suspension.decide_senior',
  APPROVAL_READ: 'approval.read',
  STAFF_READ: 'staff.read',
  STAFF_MANAGE: 'staff.manage',
  STAFF_PERMISSIONS_MANAGE: 'staff.permissions.manage',
  STAFF_ACTIVITY_READ: 'staff.activity.read',
  CANDIDATE_VERIFICATION: 'CANDIDATE_VERIFICATION',
  VOTER_AUDIT: 'VOTER_AUDIT',
  VOTE_AUDIT: 'VOTE_AUDIT',
  ELECTION_MONITORING: 'ELECTION_MONITORING',
  INCIDENT_REPORTING: 'INCIDENT_REPORTING',
  INCIDENT_REVIEW: 'INCIDENT_REVIEW',
  ELECTION_READ: 'election.read',
  ELECTION_CREATE: 'election.create',
  ELECTION_STATUS_MANAGE: 'election.status.manage',
  ELECTION_CANDIDATES_MANAGE: 'election.candidates.manage',
  ELECTION_REPORT_READ: 'election.report.read',
  ELECTION_INTEGRITY_READ: 'election.integrity.read',
  ELECTION_RESULTS_APPROVE: 'election.results.approve',
  ELECTION_INVALIDATE: 'election.invalidate',
  INCIDENT_READ_ALL: 'incident.read_all',
  INCIDENT_ASSIGN: 'incident.assign',
  INCIDENT_ESCALATE_SENIOR: 'incident.escalate_senior',
  INCIDENT_DECIDE: 'incident.decide',
  AUDIT_READ: 'audit.read',
  DASHBOARD_READ: 'dashboard.read',
  ISIBO_READ: 'isibo.read',
  HOUSEHOLD_READ: 'household.read',
});

const ROLES = Object.freeze({
  SENIOR_ADMIN: 'SENIOR_ADMIN',
  ADMIN: 'ADMIN',
  AKAGALI_LEADER: 'AKAGALI_LEADER',
  ISIBO_LEADER: 'ISIBO_LEADER',
  CHECKING_STAFF: 'CHECKING_STAFF',
  CHECKING_SUPERVISOR: 'CHECKING_SUPERVISOR',
});

const SCOPE = Object.freeze({ PLATFORM: 'PLATFORM', AKAGALI: 'AKAGALI', ISIBO: 'ISIBO' });

/** The only permissions that can be handed to individual Checking Team members (configurable responsibilities). */
const RESPONSIBILITIES = Object.freeze([
  P.CANDIDATE_VERIFICATION, P.VOTER_AUDIT, P.VOTE_AUDIT, P.ELECTION_MONITORING, P.INCIDENT_REPORTING, P.INCIDENT_REVIEW]);

/** Name of the legacy ums_roles row (login role) kept for each account type. Authorization never reads it. */
const LEGACY_LOGIN_ROLE = Object.freeze({
  SENIOR_ADMIN: 'PlatformAdmin', ADMIN: 'PlatformAdmin', AKAGALI_LEADER: 'Akagari', ISIBO_LEADER: 'Isibo', CHECKING_STAFF: 'CheckingTeam' });

module.exports = { P, ROLES, SCOPE, RESPONSIBILITIES, LEGACY_LOGIN_ROLE };
