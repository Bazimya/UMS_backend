-- UMS Admin backend foundation (additive only: new tables, indexes, triggers and static catalog rows).
-- No existing table is altered, no existing row is changed or removed.
--
-- Jurisdiction model used by every scoped table below (matches the existing geography tables):
--   PLATFORM = whole system | AKAGALI = ums_cell.c_cell_code | ISIBO = ums_isibo.isibo_code (isibo -> village -> cell)

-- ---------------------------------------------------------------------------------------------
-- Append-only guard shared by the audit log, incident timeline, ballots and voter participation
-- ---------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ums_forbid_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% on % is not allowed: these records are append-only', TG_OP, TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------------------------------------
-- Account profile: status + identity of the accounts managed by the Admin module.
-- Credentials stay in ums_users (usr_username / usr_password); this table never stores secrets.
-- (ums_admin / ums_leaders are NOT reused: ums_leaders holds household heads, and ums_admin has a
--  foreign key adm_id -> village_code that makes it unusable for new platform accounts.)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE ums_account_profiles (
  ap_user_id integer PRIMARY KEY REFERENCES ums_users (usr_id) ON UPDATE CASCADE ON DELETE RESTRICT,
  ap_first_name varchar(100) NOT NULL,
  ap_last_name varchar(100) NOT NULL,
  ap_phone varchar(20) NOT NULL,
  ap_email varchar(100),
  ap_national_id varchar(16),
  ap_status varchar(10) NOT NULL DEFAULT 'ACTIVE' CHECK (ap_status IN ('ACTIVE', 'INACTIVE', 'SUSPENDED')),
  ap_status_reason text,
  ap_status_changed_at timestamptz,
  ap_status_changed_by integer REFERENCES ums_users (usr_id),
  ap_must_change_password boolean NOT NULL DEFAULT true,
  ap_created_by integer REFERENCES ums_users (usr_id),
  ap_created_at timestamptz NOT NULL DEFAULT now(),
  ap_updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ums_account_profiles_nid_uq ON ums_account_profiles (ap_national_id) WHERE ap_national_id IS NOT NULL;
CREATE INDEX ums_account_profiles_status ON ums_account_profiles (ap_status);

-- ---------------------------------------------------------------------------------------------
-- Authorization foundation (shared by Admin, and later Akagali Leader and Isibo Leader modules)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE ums_authz_roles (
  role_code varchar(40) PRIMARY KEY,
  role_name varchar(100) NOT NULL,
  scope_type varchar(10) NOT NULL CHECK (scope_type IN ('PLATFORM', 'AKAGALI', 'ISIBO')),
  description text NOT NULL
);

CREATE TABLE ums_authz_permissions (
  perm_code varchar(60) PRIMARY KEY,
  description text NOT NULL
);

CREATE TABLE ums_authz_role_permissions (
  role_code varchar(40) NOT NULL REFERENCES ums_authz_roles (role_code) ON DELETE RESTRICT,
  perm_code varchar(60) NOT NULL REFERENCES ums_authz_permissions (perm_code) ON DELETE RESTRICT,
  PRIMARY KEY (role_code, perm_code)
);

-- A user holds a role inside one jurisdiction. Assignments are ended (ur_ended_at), never deleted.
CREATE TABLE ums_user_roles (
  ur_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ur_user_id integer NOT NULL REFERENCES ums_users (usr_id) ON UPDATE CASCADE ON DELETE RESTRICT,
  ur_role_code varchar(40) NOT NULL REFERENCES ums_authz_roles (role_code) ON DELETE RESTRICT,
  ur_scope_type varchar(10) NOT NULL CHECK (ur_scope_type IN ('PLATFORM', 'AKAGALI', 'ISIBO')),
  ur_scope_id integer,
  ur_assigned_by integer REFERENCES ums_users (usr_id),
  ur_assigned_at timestamptz NOT NULL DEFAULT now(),
  ur_ended_at timestamptz,
  ur_ended_by integer REFERENCES ums_users (usr_id),
  ur_end_reason text,
  CHECK ((ur_scope_type = 'PLATFORM' AND ur_scope_id IS NULL) OR (ur_scope_type <> 'PLATFORM' AND ur_scope_id IS NOT NULL)),
  CHECK ((ur_ended_at IS NULL) = (ur_end_reason IS NULL))
);
CREATE UNIQUE INDEX ums_user_roles_active_uq ON ums_user_roles (ur_user_id, ur_role_code, ur_scope_type, COALESCE(ur_scope_id, 0)) WHERE ur_ended_at IS NULL;
CREATE INDEX ums_user_roles_user ON ums_user_roles (ur_user_id) WHERE ur_ended_at IS NULL;
CREATE INDEX ums_user_roles_scope ON ums_user_roles (ur_role_code, ur_scope_type, ur_scope_id) WHERE ur_ended_at IS NULL;
-- the Checking Team has exactly one supervisor at a time
CREATE UNIQUE INDEX ums_user_roles_one_supervisor ON ums_user_roles (ur_role_code) WHERE ur_role_code = 'CHECKING_SUPERVISOR' AND ur_ended_at IS NULL;

-- Extra, individually granted permissions (Checking Team responsibilities). Platform-wide. Revoked, never deleted.
CREATE TABLE ums_user_permissions (
  up_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  up_user_id integer NOT NULL REFERENCES ums_users (usr_id) ON UPDATE CASCADE ON DELETE RESTRICT,
  up_perm_code varchar(60) NOT NULL REFERENCES ums_authz_permissions (perm_code) ON DELETE RESTRICT,
  up_reason text NOT NULL,
  up_granted_by integer NOT NULL REFERENCES ums_users (usr_id),
  up_granted_at timestamptz NOT NULL DEFAULT now(),
  up_revoked_at timestamptz,
  up_revoked_by integer REFERENCES ums_users (usr_id),
  up_revoke_reason text,
  CHECK ((up_revoked_at IS NULL) = (up_revoke_reason IS NULL))
);
CREATE UNIQUE INDEX ums_user_permissions_active_uq ON ums_user_permissions (up_user_id, up_perm_code) WHERE up_revoked_at IS NULL;
CREATE INDEX ums_user_permissions_user ON ums_user_permissions (up_user_id) WHERE up_revoked_at IS NULL;

INSERT INTO ums_authz_roles (role_code, role_name, scope_type, description) VALUES
  ('SENIOR_ADMIN', 'Senior Admin', 'PLATFORM', 'Platform administrator who also takes the final decisions reserved for Senior Admin'),
  ('ADMIN', 'Admin', 'PLATFORM', 'Platform administrator; permissions are those listed for the role'),
  ('AKAGALI_LEADER', 'Akagali Leader', 'AKAGALI', 'Supervises the Isibo units and Isibo Leaders of one Akagali'),
  ('ISIBO_LEADER', 'Isibo Leader', 'ISIBO', 'Manages one Isibo'),
  ('CHECKING_STAFF', 'Checking Team Staff', 'PLATFORM', 'Checking Team member; has no permission until responsibilities are assigned'),
  ('CHECKING_SUPERVISOR', 'Checking Team Supervisor', 'PLATFORM', 'Coordinates the Checking Team and escalates serious incidents to Senior Admin');

INSERT INTO ums_authz_permissions (perm_code, description) VALUES
  ('admin.account.read', 'View Admin accounts'),
  ('admin.account.manage', 'Create Admin accounts and change their status'),
  ('leader.read', 'View leader accounts (within jurisdiction)'),
  ('leader.create', 'Create Isibo Leader and Akagali Leader accounts'),
  ('leader.update', 'Update permitted leader account information'),
  ('leader.status.manage', 'Activate or deactivate leader accounts'),
  ('leader.suspension.request', 'Request suspension or reactivation of a leader account'),
  ('leader.suspension.decide', 'Decide suspension requests for Isibo Leaders of the own Akagali'),
  ('leader.suspension.decide_senior', 'Decide suspension requests for Akagali Leaders'),
  ('approval.read', 'View approval requests (within jurisdiction)'),
  ('staff.read', 'View Checking Team staff'),
  ('staff.manage', 'Create and update Checking Team staff, activate/deactivate, assign the supervisor'),
  ('staff.permissions.manage', 'Assign Checking Team responsibilities'),
  ('staff.activity.read', 'View Checking Team staff activity and investigation records'),
  ('CANDIDATE_VERIFICATION', 'Responsibility: verify election candidates and submit verification reports'),
  ('VOTER_AUDIT', 'Responsibility: audit voter participation counts (never ballot choices)'),
  ('VOTE_AUDIT', 'Responsibility: audit ballot integrity counts (never voter identity)'),
  ('ELECTION_MONITORING', 'Responsibility: monitor election status'),
  ('INCIDENT_REPORTING', 'Responsibility: report incidents'),
  ('INCIDENT_REVIEW', 'Responsibility: review and investigate assigned incidents'),
  ('election.read', 'View elections'),
  ('election.create', 'Create and configure elections'),
  ('election.status.manage', 'Schedule, open, close, suspend and resume elections'),
  ('election.candidates.manage', 'Record candidate applications, approve/reject and publish candidates'),
  ('election.report.read', 'View election reports (results once the election is closed)'),
  ('election.integrity.read', 'View election integrity counts'),
  ('election.results.approve', 'Approve results for official publication'),
  ('election.invalidate', 'Invalidate an election'),
  ('incident.read_all', 'View every incident'),
  ('incident.assign', 'Assign incidents to reviewers'),
  ('incident.escalate_senior', 'Escalate incidents to Senior Admin'),
  ('incident.decide', 'Record final incident decisions and corrective actions (Senior Admin)'),
  ('audit.read', 'View audit logs'),
  ('dashboard.read', 'View the Admin dashboard'),
  ('isibo.read', 'Read Isibo records within jurisdiction (shared Isibo/Akagali capability)'),
  ('household.read', 'Read household summaries within jurisdiction; personal information stays protected');

INSERT INTO ums_authz_role_permissions (role_code, perm_code)
SELECT r, p FROM (VALUES
  ('ADMIN', 'admin.account.read'), ('ADMIN', 'leader.read'), ('ADMIN', 'leader.create'), ('ADMIN', 'leader.update'),
  ('ADMIN', 'leader.status.manage'), ('ADMIN', 'leader.suspension.request'), ('ADMIN', 'approval.read'),
  ('ADMIN', 'staff.read'), ('ADMIN', 'staff.manage'), ('ADMIN', 'staff.permissions.manage'), ('ADMIN', 'staff.activity.read'),
  ('ADMIN', 'election.read'), ('ADMIN', 'election.create'), ('ADMIN', 'election.status.manage'), ('ADMIN', 'election.candidates.manage'),
  ('ADMIN', 'election.report.read'), ('ADMIN', 'election.integrity.read'),
  ('ADMIN', 'incident.read_all'), ('ADMIN', 'incident.assign'), ('ADMIN', 'audit.read'), ('ADMIN', 'dashboard.read'),
  ('SENIOR_ADMIN', 'admin.account.read'), ('SENIOR_ADMIN', 'admin.account.manage'), ('SENIOR_ADMIN', 'leader.read'),
  ('SENIOR_ADMIN', 'leader.create'), ('SENIOR_ADMIN', 'leader.update'), ('SENIOR_ADMIN', 'leader.status.manage'),
  ('SENIOR_ADMIN', 'leader.suspension.request'), ('SENIOR_ADMIN', 'leader.suspension.decide_senior'), ('SENIOR_ADMIN', 'approval.read'),
  ('SENIOR_ADMIN', 'staff.read'), ('SENIOR_ADMIN', 'staff.manage'), ('SENIOR_ADMIN', 'staff.permissions.manage'), ('SENIOR_ADMIN', 'staff.activity.read'),
  ('SENIOR_ADMIN', 'election.read'), ('SENIOR_ADMIN', 'election.create'), ('SENIOR_ADMIN', 'election.status.manage'),
  ('SENIOR_ADMIN', 'election.candidates.manage'), ('SENIOR_ADMIN', 'election.report.read'), ('SENIOR_ADMIN', 'election.integrity.read'),
  ('SENIOR_ADMIN', 'election.results.approve'), ('SENIOR_ADMIN', 'election.invalidate'),
  ('SENIOR_ADMIN', 'incident.read_all'), ('SENIOR_ADMIN', 'incident.assign'), ('SENIOR_ADMIN', 'incident.decide'),
  ('SENIOR_ADMIN', 'audit.read'), ('SENIOR_ADMIN', 'dashboard.read'),
  ('AKAGALI_LEADER', 'leader.read'), ('AKAGALI_LEADER', 'approval.read'), ('AKAGALI_LEADER', 'leader.suspension.decide'),
  ('AKAGALI_LEADER', 'isibo.read'), ('AKAGALI_LEADER', 'household.read'),
  ('ISIBO_LEADER', 'isibo.read'), ('ISIBO_LEADER', 'household.read'),
  ('CHECKING_SUPERVISOR', 'incident.read_all'), ('CHECKING_SUPERVISOR', 'incident.assign'), ('CHECKING_SUPERVISOR', 'incident.escalate_senior'),
  ('CHECKING_SUPERVISOR', 'staff.read'), ('CHECKING_SUPERVISOR', 'staff.activity.read'), ('CHECKING_SUPERVISOR', 'election.read')
) AS t (r, p);

-- ---------------------------------------------------------------------------------------------
-- Approval workflow (reusable: one row per request, the type decides who may approve and what happens)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE ums_approval_requests (
  apr_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  apr_type varchar(50) NOT NULL,
  apr_status varchar(10) NOT NULL DEFAULT 'PENDING' CHECK (apr_status IN ('PENDING', 'APPROVED', 'REJECTED')),
  apr_subject_type varchar(30) NOT NULL,
  apr_subject_id integer NOT NULL,
  apr_requested_by integer NOT NULL REFERENCES ums_users (usr_id),
  apr_request_reason text NOT NULL,
  apr_evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
  apr_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  apr_approver_permission varchar(60) NOT NULL REFERENCES ums_authz_permissions (perm_code),
  apr_approver_scope_type varchar(10) NOT NULL CHECK (apr_approver_scope_type IN ('PLATFORM', 'AKAGALI', 'ISIBO')),
  apr_approver_scope_id integer,
  apr_decided_by integer REFERENCES ums_users (usr_id),
  apr_decided_at timestamptz,
  apr_decision_reason text,
  apr_created_at timestamptz NOT NULL DEFAULT now(),
  apr_updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((apr_approver_scope_type = 'PLATFORM') = (apr_approver_scope_id IS NULL)),
  -- separation of duties, enforced by the database as well as by the service
  CHECK (apr_decided_by IS NULL OR apr_decided_by <> apr_requested_by),
  CHECK ((apr_status = 'PENDING') = (apr_decided_by IS NULL AND apr_decided_at IS NULL AND apr_decision_reason IS NULL))
);
CREATE UNIQUE INDEX ums_approval_requests_one_pending ON ums_approval_requests (apr_type, apr_subject_type, apr_subject_id) WHERE apr_status = 'PENDING';
CREATE INDEX ums_approval_requests_inbox ON ums_approval_requests (apr_status, apr_approver_scope_type, apr_approver_scope_id);
CREATE INDEX ums_approval_requests_requester ON ums_approval_requests (apr_requested_by);
CREATE INDEX ums_approval_requests_subject ON ums_approval_requests (apr_subject_type, apr_subject_id);

-- ---------------------------------------------------------------------------------------------
-- Elections (Admin side foundation)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE ums_elections (
  el_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  el_title varchar(200) NOT NULL,
  el_description text,
  el_scope_type varchar(10) NOT NULL CHECK (el_scope_type IN ('AKAGALI', 'ISIBO')),
  el_scope_id integer NOT NULL,
  el_opens_at timestamptz NOT NULL,
  el_closes_at timestamptz NOT NULL,
  el_eligibility jsonb NOT NULL DEFAULT '{}'::jsonb,
  el_status varchar(20) NOT NULL DEFAULT 'DRAFT'
    CHECK (el_status IN ('DRAFT', 'SCHEDULED', 'OPEN', 'CLOSED', 'RESULTS_APPROVED', 'SUSPENDED', 'INVALIDATED')),
  el_status_before_suspension varchar(20),
  el_status_reason text,
  el_results_approved_by integer REFERENCES ums_users (usr_id),
  el_results_approved_at timestamptz,
  el_invalidated_by integer REFERENCES ums_users (usr_id),
  el_invalidated_at timestamptz,
  el_invalidation_reason text,
  el_created_by integer NOT NULL REFERENCES ums_users (usr_id),
  el_created_at timestamptz NOT NULL DEFAULT now(),
  el_updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (el_closes_at > el_opens_at),
  CHECK (el_status <> 'INVALIDATED' OR (el_invalidated_at IS NOT NULL AND el_invalidation_reason IS NOT NULL))
);
CREATE INDEX ums_elections_status ON ums_elections (el_status);
CREATE INDEX ums_elections_scope ON ums_elections (el_scope_type, el_scope_id);

CREATE TABLE ums_election_candidates (
  ec_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ec_election_id integer NOT NULL REFERENCES ums_elections (el_id) ON DELETE RESTRICT,
  ec_member_id integer NOT NULL REFERENCES ums_members (mbr_member_id) ON UPDATE CASCADE ON DELETE RESTRICT,
  ec_statement text,
  ec_status varchar(10) NOT NULL DEFAULT 'APPLIED' CHECK (ec_status IN ('APPLIED', 'APPROVED', 'REJECTED')),
  ec_decision_reason text,
  ec_decided_by integer REFERENCES ums_users (usr_id),
  ec_decided_at timestamptz,
  ec_published_at timestamptz,
  ec_published_by integer REFERENCES ums_users (usr_id),
  ec_created_by integer NOT NULL REFERENCES ums_users (usr_id),
  ec_created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (ec_election_id, ec_member_id),
  UNIQUE (ec_id, ec_election_id),
  CHECK (ec_published_at IS NULL OR ec_status = 'APPROVED')
);

CREATE TABLE ums_candidate_verifications (
  cv_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cv_candidate_id integer NOT NULL REFERENCES ums_election_candidates (ec_id) ON DELETE RESTRICT,
  cv_outcome varchar(12) NOT NULL CHECK (cv_outcome IN ('VERIFIED', 'NOT_VERIFIED', 'INCONCLUSIVE')),
  cv_findings text NOT NULL,
  cv_evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
  cv_verified_by integer NOT NULL REFERENCES ums_users (usr_id),
  cv_created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ums_candidate_verifications_candidate ON ums_candidate_verifications (cv_candidate_id, cv_id DESC);

-- Ballot secrecy by construction: WHO voted and WHAT was chosen live in two tables that share no key and no
-- timestamp. A person can vote once per election (primary key). Both tables are append-only, so the original
-- records are preserved when an election is invalidated. (The voting module that writes them is not part of
-- the Admin backend; the Admin APIs only ever read counts.)
CREATE TABLE ums_election_participation (
  ep_election_id integer NOT NULL REFERENCES ums_elections (el_id) ON DELETE RESTRICT,
  ep_member_id integer NOT NULL REFERENCES ums_members (mbr_member_id) ON UPDATE CASCADE ON DELETE RESTRICT,
  ep_voted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (ep_election_id, ep_member_id)
);

CREATE TABLE ums_election_ballots (
  eb_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  eb_election_id integer NOT NULL,
  eb_candidate_id integer NOT NULL,
  FOREIGN KEY (eb_candidate_id, eb_election_id) REFERENCES ums_election_candidates (ec_id, ec_election_id) ON DELETE RESTRICT
);
CREATE INDEX ums_election_ballots_election ON ums_election_ballots (eb_election_id, eb_candidate_id);

CREATE TRIGGER ums_election_participation_append_only BEFORE UPDATE OR DELETE ON ums_election_participation
  FOR EACH ROW EXECUTE FUNCTION ums_forbid_change();
CREATE TRIGGER ums_election_ballots_append_only BEFORE UPDATE OR DELETE ON ums_election_ballots
  FOR EACH ROW EXECUTE FUNCTION ums_forbid_change();

-- ---------------------------------------------------------------------------------------------
-- Incidents and investigations
-- ---------------------------------------------------------------------------------------------
CREATE TABLE ums_incident_categories (
  ic_code varchar(40) PRIMARY KEY,
  ic_name varchar(100) NOT NULL,
  ic_active boolean NOT NULL DEFAULT true
);
INSERT INTO ums_incident_categories (ic_code, ic_name) VALUES
  ('ELECTION_IRREGULARITY', 'Election irregularity'),
  ('VOTER_ACCOUNT_ANOMALY', 'Voter account anomaly'),
  ('CANDIDATE_ISSUE', 'Candidate issue'),
  ('SUSPICIOUS_ACTIVITY', 'Suspicious activity'),
  ('OTHER', 'Other');

CREATE TABLE ums_incidents (
  inc_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  inc_category varchar(40) NOT NULL REFERENCES ums_incident_categories (ic_code),
  inc_election_id integer REFERENCES ums_elections (el_id) ON DELETE RESTRICT,
  inc_title varchar(200) NOT NULL,
  inc_description text NOT NULL,
  inc_evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
  inc_status varchar(15) NOT NULL DEFAULT 'REPORTED'
    CHECK (inc_status IN ('REPORTED', 'UNDER_REVIEW', 'INVESTIGATING', 'ESCALATED', 'RESOLVED', 'CLOSED')),
  inc_reported_by integer NOT NULL REFERENCES ums_users (usr_id),
  inc_assigned_to integer REFERENCES ums_users (usr_id),
  inc_assigned_by integer REFERENCES ums_users (usr_id),
  inc_escalated_to varchar(15) CHECK (inc_escalated_to IN ('SUPERVISOR', 'SENIOR_ADMIN')),
  inc_escalated_at timestamptz,
  inc_decision text,
  inc_corrective_actions text,
  inc_decided_by integer REFERENCES ums_users (usr_id),
  inc_decided_at timestamptz,
  inc_created_at timestamptz NOT NULL DEFAULT now(),
  inc_updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (inc_status NOT IN ('RESOLVED', 'CLOSED') OR (inc_decision IS NOT NULL AND inc_decided_by IS NOT NULL))
);
CREATE INDEX ums_incidents_status ON ums_incidents (inc_status);
CREATE INDEX ums_incidents_assigned ON ums_incidents (inc_assigned_to);
CREATE INDEX ums_incidents_reporter ON ums_incidents (inc_reported_by);
CREATE INDEX ums_incidents_election ON ums_incidents (inc_election_id);

CREATE TABLE ums_incident_events (
  ie_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ie_incident_id integer NOT NULL REFERENCES ums_incidents (inc_id) ON DELETE RESTRICT,
  ie_type varchar(20) NOT NULL CHECK (ie_type IN ('REPORTED', 'ASSIGNED', 'STATUS_CHANGED', 'FINDING', 'ESCALATED', 'DECISION')),
  ie_actor_id integer NOT NULL REFERENCES ums_users (usr_id),
  ie_from_status varchar(15),
  ie_to_status varchar(15),
  ie_note text,
  ie_evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
  ie_created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ums_incident_events_incident ON ums_incident_events (ie_incident_id, ie_id);
CREATE INDEX ums_incident_events_actor ON ums_incident_events (ie_actor_id);
CREATE TRIGGER ums_incident_events_append_only BEFORE UPDATE OR DELETE ON ums_incident_events
  FOR EACH ROW EXECUTE FUNCTION ums_forbid_change();

-- ---------------------------------------------------------------------------------------------
-- Audit log (append-only; passwords, hashes and tokens are never written - see src/lib/audit.js)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE ums_audit_logs (
  audit_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  audit_at timestamptz NOT NULL DEFAULT now(),
  audit_actor_id integer,
  audit_actor_name varchar(100),
  audit_action varchar(80) NOT NULL,
  audit_entity_type varchar(50) NOT NULL,
  audit_entity_id varchar(64),
  audit_reason text,
  audit_old jsonb,
  audit_new jsonb,
  audit_approval_id integer REFERENCES ums_approval_requests (apr_id) ON DELETE RESTRICT,
  audit_incident_id integer REFERENCES ums_incidents (inc_id) ON DELETE RESTRICT,
  audit_ip varchar(45)
);
CREATE INDEX ums_audit_logs_entity ON ums_audit_logs (audit_entity_type, audit_entity_id, audit_id DESC);
CREATE INDEX ums_audit_logs_actor ON ums_audit_logs (audit_actor_id, audit_id DESC);
CREATE INDEX ums_audit_logs_action ON ums_audit_logs (audit_action, audit_id DESC);
CREATE INDEX ums_audit_logs_at ON ums_audit_logs (audit_at DESC);
CREATE INDEX ums_audit_logs_approval ON ums_audit_logs (audit_approval_id) WHERE audit_approval_id IS NOT NULL;
CREATE INDEX ums_audit_logs_incident ON ums_audit_logs (audit_incident_id) WHERE audit_incident_id IS NOT NULL;
CREATE TRIGGER ums_audit_logs_append_only BEFORE UPDATE OR DELETE ON ums_audit_logs
  FOR EACH ROW EXECUTE FUNCTION ums_forbid_change();
CREATE TRIGGER ums_audit_logs_no_truncate BEFORE TRUNCATE ON ums_audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION ums_forbid_change();
