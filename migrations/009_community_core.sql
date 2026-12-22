-- UMS community core (additive): settings, household/resident registry, registration history, activation invitations,
-- correction requests, relocation workflow. Legacy tables (ums_leaders, ums_members, ...) are NOT touched.
-- Jurisdiction vocabulary is unchanged (PLATFORM / AKAGALI / ISIBO) plus HOUSEHOLD for the account owner's own household.

-- widen the two scope CHECK constraints (no data is changed; existing rows already satisfy the wider rule)
ALTER TABLE ums_authz_roles DROP CONSTRAINT IF EXISTS ums_authz_roles_scope_type_check;
ALTER TABLE ums_authz_roles ADD CONSTRAINT ums_authz_roles_scope_type_check CHECK (scope_type IN ('PLATFORM', 'AKAGALI', 'ISIBO', 'HOUSEHOLD'));
ALTER TABLE ums_user_roles DROP CONSTRAINT IF EXISTS ums_user_roles_ur_scope_type_check;
ALTER TABLE ums_user_roles ADD CONSTRAINT ums_user_roles_ur_scope_type_check CHECK (ur_scope_type IN ('PLATFORM', 'AKAGALI', 'ISIBO', 'HOUSEHOLD'));

-- platform settings (Senior Admin editable, audited)
CREATE TABLE ums_platform_settings (
  st_key varchar(60) PRIMARY KEY,
  st_value jsonb NOT NULL,
  st_description text NOT NULL,
  st_updated_by integer REFERENCES ums_users (usr_id),
  st_updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO ums_platform_settings (st_key, st_value, st_description) VALUES
  ('adult_age_years', '18', 'Age from which a resident is an adult (adults need a National ID to receive an account). To be confirmed by the community rules.'),
  ('relocation_completion_hours', '24', 'Target hours between closing the old Isibo registration and completing the new one; later completion needs an explanation.'),
  ('invitation_valid_hours', '168', 'Hours an account activation code stays valid.');

-- households and residents
CREATE TABLE ums_households (
  hh_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  hh_isibo_code integer NOT NULL REFERENCES ums_isibo (isibo_code),
  hh_house_number varchar(30),
  hh_status varchar(12) NOT NULL DEFAULT 'ACTIVE' CHECK (hh_status IN ('ACTIVE', 'IN_TRANSFER', 'CLOSED')),
  hh_registered_by integer NOT NULL REFERENCES ums_users (usr_id),
  hh_created_at timestamptz NOT NULL DEFAULT now(),
  hh_updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ums_households_isibo ON ums_households (hh_isibo_code, hh_status);

CREATE TABLE ums_residents (
  res_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  res_household_id integer NOT NULL REFERENCES ums_households (hh_id),
  res_first_name varchar(100) NOT NULL,
  res_last_name varchar(100) NOT NULL,
  res_gender varchar(6) NOT NULL CHECK (res_gender IN ('MALE', 'FEMALE')),
  res_dob date NOT NULL,
  res_national_id varchar(16),
  res_phone varchar(20),
  res_email varchar(100),
  res_relationship varchar(10) NOT NULL DEFAULT 'OTHER' CHECK (res_relationship IN ('HEAD', 'SPOUSE', 'CHILD', 'PARENT', 'SIBLING', 'OTHER')),
  res_is_head boolean NOT NULL DEFAULT false,
  res_user_id integer UNIQUE REFERENCES ums_users (usr_id),
  res_verification varchar(10) NOT NULL DEFAULT 'PENDING' CHECK (res_verification IN ('PENDING', 'VERIFIED', 'REJECTED')),
  res_verified_by integer REFERENCES ums_users (usr_id),
  res_verified_at timestamptz,
  res_verification_note text,
  res_status varchar(10) NOT NULL DEFAULT 'ACTIVE' CHECK (res_status IN ('ACTIVE', 'REMOVED')),
  res_removed_reason varchar(12) CHECK (res_removed_reason IN ('RELOCATION', 'DEATH', 'SUSPICIOUS', 'OTHER')),
  res_removed_note text,
  res_removed_by integer REFERENCES ums_users (usr_id),
  res_removed_at timestamptz,
  res_registered_by integer NOT NULL REFERENCES ums_users (usr_id),
  res_created_at timestamptz NOT NULL DEFAULT now(),
  res_updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (res_is_head = (res_relationship = 'HEAD')),
  CHECK ((res_status = 'REMOVED') = (res_removed_reason IS NOT NULL AND res_removed_at IS NOT NULL))
);
CREATE UNIQUE INDEX ums_residents_nid_uq ON ums_residents (res_national_id) WHERE res_national_id IS NOT NULL;
CREATE UNIQUE INDEX ums_residents_one_head ON ums_residents (res_household_id) WHERE res_is_head AND res_status = 'ACTIVE';
CREATE INDEX ums_residents_household ON ums_residents (res_household_id);
CREATE INDEX ums_residents_name ON ums_residents (lower(res_last_name), lower(res_first_name));
CREATE INDEX ums_residents_verification ON ums_residents (res_verification) WHERE res_status = 'ACTIVE';

-- which Isibo a household was registered in, and when (history is never deleted)
CREATE TABLE ums_household_registrations (
  hr_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  hr_household_id integer NOT NULL REFERENCES ums_households (hh_id),
  hr_isibo_code integer NOT NULL REFERENCES ums_isibo (isibo_code),
  hr_started_at timestamptz NOT NULL DEFAULT now(),
  hr_ended_at timestamptz,
  hr_end_reason varchar(12) CHECK (hr_end_reason IN ('RELOCATION', 'CORRECTION', 'OTHER')),
  hr_registered_by integer NOT NULL REFERENCES ums_users (usr_id),
  hr_closed_by integer REFERENCES ums_users (usr_id),
  CHECK ((hr_ended_at IS NULL) = (hr_end_reason IS NULL AND hr_closed_by IS NULL))
);
CREATE UNIQUE INDEX ums_household_registrations_open ON ums_household_registrations (hr_household_id) WHERE hr_ended_at IS NULL;
CREATE INDEX ums_household_registrations_isibo ON ums_household_registrations (hr_isibo_code);

-- activation invitations: only a hash of the one-time code is stored; the resident chooses the password
CREATE TABLE ums_account_invitations (
  inv_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  inv_resident_id integer NOT NULL REFERENCES ums_residents (res_id),
  inv_code_hash char(64) NOT NULL UNIQUE,
  inv_created_by integer NOT NULL REFERENCES ums_users (usr_id),
  inv_created_at timestamptz NOT NULL DEFAULT now(),
  inv_expires_at timestamptz NOT NULL,
  inv_used_at timestamptz,
  inv_revoked_at timestamptz
);
CREATE INDEX ums_account_invitations_resident ON ums_account_invitations (inv_resident_id);

-- messages waiting for a future SMS / e-mail sender (no provider is selected yet; no API reads this table)
CREATE TABLE ums_notification_outbox (
  nt_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  nt_kind varchar(30) NOT NULL,
  nt_recipient_phone varchar(20),
  nt_recipient_email varchar(100),
  nt_payload jsonb NOT NULL,
  nt_status varchar(8) NOT NULL DEFAULT 'PENDING' CHECK (nt_status IN ('PENDING', 'SENT', 'FAILED')),
  nt_created_at timestamptz NOT NULL DEFAULT now(),
  nt_sent_at timestamptz
);
CREATE INDEX ums_notification_outbox_pending ON ums_notification_outbox (nt_status, nt_id) WHERE nt_status = 'PENDING';

-- leaders cannot edit household personal data; they ask the Household Head to correct it
CREATE TABLE ums_correction_requests (
  cr_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cr_household_id integer NOT NULL REFERENCES ums_households (hh_id),
  cr_resident_id integer REFERENCES ums_residents (res_id),
  cr_field varchar(40) NOT NULL,
  cr_note text NOT NULL,
  cr_status varchar(10) NOT NULL DEFAULT 'OPEN' CHECK (cr_status IN ('OPEN', 'RESOLVED', 'DISMISSED')),
  cr_requested_by integer NOT NULL REFERENCES ums_users (usr_id),
  cr_created_at timestamptz NOT NULL DEFAULT now(),
  cr_resolved_by integer REFERENCES ums_users (usr_id),
  cr_resolved_at timestamptz,
  cr_resolution_note text,
  CHECK ((cr_status = 'OPEN') = (cr_resolved_at IS NULL))
);
CREATE INDEX ums_correction_requests_household ON ums_correction_requests (cr_household_id, cr_status);

-- relocation of a household between Isibo units
CREATE TABLE ums_relocation_requests (
  rl_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  rl_household_id integer NOT NULL REFERENCES ums_households (hh_id),
  rl_from_isibo integer NOT NULL REFERENCES ums_isibo (isibo_code),
  rl_to_isibo integer NOT NULL REFERENCES ums_isibo (isibo_code),
  rl_requested_by integer NOT NULL REFERENCES ums_users (usr_id),
  rl_reason text NOT NULL,
  rl_status varchar(16) NOT NULL DEFAULT 'REQUESTED' CHECK (rl_status IN ('REQUESTED', 'CLOSURE_APPROVED', 'REJECTED', 'COMPLETED', 'CANCELLED')),
  rl_reviewed_by integer REFERENCES ums_users (usr_id),
  rl_reviewed_at timestamptz,
  rl_review_note text,
  rl_closed_at timestamptz,
  rl_completed_by integer REFERENCES ums_users (usr_id),
  rl_completed_at timestamptz,
  rl_delay_explanation text,
  rl_created_at timestamptz NOT NULL DEFAULT now(),
  rl_updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (rl_from_isibo <> rl_to_isibo)
);
CREATE UNIQUE INDEX ums_relocation_requests_open ON ums_relocation_requests (rl_household_id) WHERE rl_status IN ('REQUESTED', 'CLOSURE_APPROVED');
CREATE INDEX ums_relocation_requests_from ON ums_relocation_requests (rl_from_isibo, rl_status);
CREATE INDEX ums_relocation_requests_to ON ums_relocation_requests (rl_to_isibo, rl_status);

-- uploaded files (private storage; downloaded only through authorised endpoints)
CREATE TABLE ums_attachments (
  att_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  att_owner_type varchar(30) NOT NULL,
  att_owner_id integer NOT NULL,
  att_original_name varchar(200) NOT NULL,
  att_stored_name varchar(80) NOT NULL UNIQUE,
  att_mime varchar(100) NOT NULL,
  att_size integer NOT NULL CHECK (att_size > 0),
  att_sha256 char(64) NOT NULL,
  att_uploaded_by integer NOT NULL REFERENCES ums_users (usr_id),
  att_created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ums_attachments_owner ON ums_attachments (att_owner_type, att_owner_id);

-- roles and permissions for the community modules
INSERT INTO ums_authz_roles (role_code, role_name, scope_type, description) VALUES
  ('HOUSEHOLD_HEAD', 'Household Head', 'HOUSEHOLD', 'Manages one household account and its members'),
  ('RESIDENT', 'Resident', 'HOUSEHOLD', 'Adult household member with an account');

INSERT INTO ums_authz_permissions (perm_code, description) VALUES
  ('unit.read', 'List Akagali / Isibo units within jurisdiction'),
  ('resident.read', 'Read resident and household records within jurisdiction (National ID masked)'),
  ('resident.search', 'Minimal resident lookup (name and unit only) for administrative workflows'),
  ('resident.register', 'Register households and residents in the own Isibo'),
  ('resident.verify', 'Set the verification status of residents in the own Isibo'),
  ('resident.remove', 'Remove a resident from the Isibo registration with a recorded reason'),
  ('resident.invite', 'Issue account activation invitations for residents in the own Isibo'),
  ('resident.account.manage', 'Activate or deactivate resident accounts (Admin controlled)'),
  ('correction.request', 'Ask a Household Head to correct household information'),
  ('household.manage', 'Manage the own household: members, corrections, visitors'),
  ('relocation.request', 'Request relocation of the own household to another Isibo'),
  ('relocation.review', 'Approve or reject closure of the registration when leaving the own Isibo'),
  ('relocation.register', 'Register an incoming household in the own Isibo'),
  ('relocation.read', 'Monitor relocation requests within jurisdiction'),
  ('settings.read', 'View platform settings'),
  ('settings.manage', 'Change platform settings (Senior Admin)');

INSERT INTO ums_authz_role_permissions (role_code, perm_code)
SELECT r, p FROM (VALUES
  ('ADMIN', 'unit.read'), ('SENIOR_ADMIN', 'unit.read'), ('AKAGALI_LEADER', 'unit.read'), ('ISIBO_LEADER', 'unit.read'),
  ('ADMIN', 'resident.search'), ('SENIOR_ADMIN', 'resident.search'),
  ('ADMIN', 'resident.account.manage'), ('SENIOR_ADMIN', 'resident.account.manage'),
  ('ADMIN', 'relocation.read'), ('SENIOR_ADMIN', 'relocation.read'),
  ('ADMIN', 'settings.read'), ('SENIOR_ADMIN', 'settings.read'), ('SENIOR_ADMIN', 'settings.manage'),
  ('ISIBO_LEADER', 'resident.read'), ('ISIBO_LEADER', 'resident.search'), ('ISIBO_LEADER', 'resident.register'), ('ISIBO_LEADER', 'resident.verify'),
  ('ISIBO_LEADER', 'resident.remove'), ('ISIBO_LEADER', 'resident.invite'), ('ISIBO_LEADER', 'correction.request'),
  ('ISIBO_LEADER', 'relocation.review'), ('ISIBO_LEADER', 'relocation.register'), ('ISIBO_LEADER', 'relocation.read'),
  ('AKAGALI_LEADER', 'resident.read'), ('AKAGALI_LEADER', 'resident.search'), ('AKAGALI_LEADER', 'correction.request'), ('AKAGALI_LEADER', 'relocation.read'),
  ('HOUSEHOLD_HEAD', 'household.manage'), ('HOUSEHOLD_HEAD', 'relocation.request'), ('HOUSEHOLD_HEAD', 'household.read'), ('RESIDENT', 'household.read')
) AS t (r, p);
