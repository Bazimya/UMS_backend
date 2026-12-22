-- UMS contributions and payments (additive). No payment provider is selected yet: payments are recorded as PENDING and completed
-- through a provider adapter (future) or an Admin confirmation. Transaction references and provider references are unique.

CREATE TABLE ums_contribution_types (
  ct_code varchar(20) PRIMARY KEY,
  ct_name varchar(60) NOT NULL,
  ct_description text NOT NULL,
  ct_active boolean NOT NULL DEFAULT false
);
INSERT INTO ums_contribution_types (ct_code, ct_name, ct_description, ct_active) VALUES
  ('UMUSANZU', 'Umusanzu', 'Waste collection / cleanliness', true),
  ('UMUTEKANO', 'Umutekano', 'Security', true),
  ('EJOHEZA', 'Ejoheza', 'Long-term savings', true),
  ('IGICERI', 'Igiceri', 'Details still to be confirmed by the community - inactive until then', false);

-- monthly amount per household; the most specific scope wins (ISIBO > AKAGALI > PLATFORM), the latest effective_from <= the month wins.
-- Rates are never edited: a new row supersedes the old one, so past balances stay reproducible.
CREATE TABLE ums_contribution_rates (
  cr_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cr_type varchar(20) NOT NULL REFERENCES ums_contribution_types (ct_code),
  cr_scope_type varchar(10) NOT NULL CHECK (cr_scope_type IN ('PLATFORM', 'AKAGALI', 'ISIBO')),
  cr_scope_id integer,
  cr_monthly_amount numeric(12, 2) NOT NULL CHECK (cr_monthly_amount > 0),
  cr_effective_from date NOT NULL CHECK (cr_effective_from = date_trunc('month', cr_effective_from)::date),
  cr_set_by integer NOT NULL REFERENCES ums_users (usr_id),
  cr_reason text NOT NULL,
  cr_created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((cr_scope_type = 'PLATFORM') = (cr_scope_id IS NULL))
);
CREATE INDEX ums_contribution_rates_lookup ON ums_contribution_rates (cr_type, cr_scope_type, cr_scope_id, cr_effective_from DESC);

CREATE TABLE ums_payments (
  pay_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  pay_reference varchar(30) NOT NULL UNIQUE,
  pay_household_id integer NOT NULL REFERENCES ums_households (hh_id),
  pay_type varchar(20) NOT NULL REFERENCES ums_contribution_types (ct_code),
  pay_months integer NOT NULL CHECK (pay_months BETWEEN 1 AND 12),
  pay_amount numeric(12, 2) NOT NULL CHECK (pay_amount > 0),
  pay_status varchar(10) NOT NULL DEFAULT 'PENDING' CHECK (pay_status IN ('PENDING', 'SUCCESSFUL', 'FAILED', 'CANCELLED')),
  pay_provider varchar(30),
  pay_provider_ref varchar(100),
  pay_idempotency_key varchar(80),
  pay_initiated_by integer NOT NULL REFERENCES ums_users (usr_id),
  pay_created_at timestamptz NOT NULL DEFAULT now(),
  pay_completed_at timestamptz,
  pay_completed_by integer REFERENCES ums_users (usr_id),
  pay_note text,
  CHECK ((pay_status IN ('PENDING')) = (pay_completed_at IS NULL)),
  CHECK (pay_status <> 'SUCCESSFUL' OR pay_provider_ref IS NOT NULL)
);
-- a provider reference can settle one payment only (duplicate processing is impossible)
CREATE UNIQUE INDEX ums_payments_provider_ref_uq ON ums_payments (pay_provider, pay_provider_ref) WHERE pay_provider_ref IS NOT NULL;
CREATE UNIQUE INDEX ums_payments_idempotency_uq ON ums_payments (pay_household_id, pay_idempotency_key) WHERE pay_idempotency_key IS NOT NULL;
CREATE INDEX ums_payments_household ON ums_payments (pay_household_id, pay_id DESC);
CREATE INDEX ums_payments_status ON ums_payments (pay_status, pay_created_at);

-- one row per (household, type, month); a month cannot be paid twice while a payment for it is pending or successful
CREATE TABLE ums_payment_periods (
  pp_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  pp_payment_id integer NOT NULL REFERENCES ums_payments (pay_id),
  pp_household_id integer NOT NULL REFERENCES ums_households (hh_id),
  pp_type varchar(20) NOT NULL REFERENCES ums_contribution_types (ct_code),
  pp_period char(7) NOT NULL CHECK (pp_period ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  pp_amount numeric(12, 2) NOT NULL CHECK (pp_amount > 0),
  pp_active boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX ums_payment_periods_active_uq ON ums_payment_periods (pp_household_id, pp_type, pp_period) WHERE pp_active;
CREATE INDEX ums_payment_periods_payment ON ums_payment_periods (pp_payment_id);

INSERT INTO ums_authz_permissions (perm_code, description) VALUES
  ('contribution.read', 'Read contribution payments and balances within jurisdiction'),
  ('contribution.pay', 'Start contribution payments for the own household'),
  ('contribution.rate.manage', 'Set contribution rates and activate contribution types'),
  ('payment.confirm', 'Confirm, fail or reconcile a payment'),
  ('contribution.report', 'View collection reports within jurisdiction');
INSERT INTO ums_authz_role_permissions (role_code, perm_code)
SELECT r, p FROM (VALUES
  ('ISIBO_LEADER', 'contribution.read'), ('AKAGALI_LEADER', 'contribution.read'),
  ('ISIBO_LEADER', 'contribution.report'), ('AKAGALI_LEADER', 'contribution.report'), ('ADMIN', 'contribution.report'), ('SENIOR_ADMIN', 'contribution.report'),
  ('HOUSEHOLD_HEAD', 'contribution.pay'),
  ('ADMIN', 'contribution.rate.manage'), ('SENIOR_ADMIN', 'contribution.rate.manage'), ('ADMIN', 'payment.confirm'), ('SENIOR_ADMIN', 'payment.confirm')
) AS t (r, p);
