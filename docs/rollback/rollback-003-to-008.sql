-- MANUAL ROLLBACK of migrations 003..008 (never run by `npm run migrate`; kept outside backend/migrations on purpose).
--
-- USE ONLY: right after applying the migrations, before the new modules hold any data, and after taking a database backup.
-- The script REFUSES to run (nothing is changed) if any new-module data exists, so it cannot silently destroy households,
-- residents, visitors, payments, votes or reviews. Once real data exists, do not roll back: restore a backup or roll forward.
--
--   psql -v ON_ERROR_STOP=1 -f backend/docs/rollback/rollback-003-to-008.sql
-- (the target schema is whatever the session's search_path selects; the first schema must contain the UMS tables)

BEGIN;

DO $$
DECLARE
  n bigint;
  checks text[] := ARRAY[
    'SELECT count(*) FROM ums_households', 'SELECT count(*) FROM ums_residents', 'SELECT count(*) FROM ums_visitors',
    'SELECT count(*) FROM ums_community_activities', 'SELECT count(*) FROM ums_infrastructure', 'SELECT count(*) FROM ums_posts',
    'SELECT count(*) FROM ums_payments', 'SELECT count(*) FROM ums_contribution_rates', 'SELECT count(*) FROM ums_relocation_requests',
    'SELECT count(*) FROM ums_election_reviews', 'SELECT count(*) FROM ums_ballot_queue', 'SELECT count(*) FROM ums_attachments',
    'SELECT count(*) FROM ums_election_candidates WHERE ec_resident_id IS NOT NULL', 'SELECT count(*) FROM ums_election_participation WHERE ep_resident_id IS NOT NULL',
    'SELECT count(*) FROM ums_approval_requests WHERE apr_type = ''ELECTION_SUSPENSION''', 'SELECT count(*) FROM ums_user_roles WHERE ur_scope_type = ''HOUSEHOLD''',
    'SELECT count(*) FROM ums_elections WHERE el_ballot_public_key IS NOT NULL OR el_results_published_at IS NOT NULL OR el_tallied_at IS NOT NULL'];
  q text;
BEGIN
  FOREACH q IN ARRAY checks LOOP
    EXECUTE q INTO n;
    IF n > 0 THEN RAISE EXCEPTION 'Rollback refused: "%" returned % row(s). Data created by the new modules would be lost. Restore a backup or roll forward instead.', q, n; END IF;
  END LOOP;
END $$;

-- ---- 008
DROP TRIGGER ums_election_participation_coarse ON ums_election_participation;
DROP FUNCTION ums_participation_coarse_time();
DROP TABLE ums_ballot_queue;
ALTER TABLE ums_elections DROP COLUMN el_ballot_public_key, DROP COLUMN el_ballot_key_fingerprint, DROP COLUMN el_tallied_at;

-- ---- 007
DROP INDEX ums_incidents_created;

-- ---- 006
DROP TABLE ums_election_reviews;
DROP FUNCTION ums_review_freeze();
ALTER TABLE ums_elections DROP COLUMN el_results_published_at, DROP COLUMN el_results_published_by;
DROP INDEX ums_election_candidates_resident_uq;
ALTER TABLE ums_election_candidates DROP CONSTRAINT ums_election_candidates_person_ck;
ALTER TABLE ums_election_candidates DROP COLUMN ec_resident_id;
ALTER TABLE ums_election_candidates ALTER COLUMN ec_member_id SET NOT NULL;
DROP INDEX ums_election_participation_member_uq;
DROP INDEX ums_election_participation_resident_uq;
ALTER TABLE ums_election_participation DROP CONSTRAINT ums_election_participation_person_ck;
ALTER TABLE ums_election_participation DROP COLUMN ep_resident_id;
ALTER TABLE ums_election_participation ALTER COLUMN ep_member_id SET NOT NULL;
ALTER TABLE ums_election_participation ADD CONSTRAINT ums_election_participation_pkey PRIMARY KEY (ep_election_id, ep_member_id);

-- ---- 005 / 004 / 003 tables (children first)
DROP TABLE ums_payment_periods, ums_payments, ums_contribution_rates, ums_contribution_types;
DROP TABLE ums_post_replies, ums_posts, ums_infrastructure, ums_infrastructure_categories, ums_community_activities, ums_visitors;
DROP TABLE ums_attachments, ums_relocation_requests, ums_correction_requests, ums_notification_outbox, ums_account_invitations,
           ums_household_registrations, ums_residents, ums_households, ums_settings;

-- ---- permissions and roles added by 003..007 (role permissions first: they reference both)
DELETE FROM ums_authz_role_permissions WHERE perm_code IN (
  'unit.read','resident.read','resident.search','resident.register','resident.verify','resident.remove','resident.invite','resident.account.manage','correction.request',
  'household.manage','relocation.request','relocation.review','relocation.register','relocation.read','settings.read','settings.manage',
  'visitor.read','community.read','activity.read','activity.manage','infrastructure.read','infrastructure.manage','announcement.manage','post.read','post.create',
  'contribution.read','contribution.pay','contribution.rate.manage','payment.confirm','contribution.report',
  'election.vote','election.apply','election.results.publish','election.suspension.request','election.suspension.decide','report.community')
  OR role_code IN ('HOUSEHOLD_HEAD', 'RESIDENT');
DELETE FROM ums_authz_permissions WHERE perm_code IN (
  'unit.read','resident.read','resident.search','resident.register','resident.verify','resident.remove','resident.invite','resident.account.manage','correction.request',
  'household.manage','relocation.request','relocation.review','relocation.register','relocation.read','settings.read','settings.manage',
  'visitor.read','community.read','activity.read','activity.manage','infrastructure.read','infrastructure.manage','announcement.manage','post.read','post.create',
  'contribution.read','contribution.pay','contribution.rate.manage','payment.confirm','contribution.report',
  'election.vote','election.apply','election.results.publish','election.suspension.request','election.suspension.decide','report.community');
DELETE FROM ums_authz_roles WHERE role_code IN ('HOUSEHOLD_HEAD', 'RESIDENT');

-- ---- scope CHECK constraints back to the 002 definition
ALTER TABLE ums_authz_roles DROP CONSTRAINT ums_authz_roles_scope_type_check;
ALTER TABLE ums_authz_roles ADD CONSTRAINT ums_authz_roles_scope_type_check CHECK (scope_type IN ('PLATFORM', 'AKAGALI', 'ISIBO'));
ALTER TABLE ums_user_roles DROP CONSTRAINT ums_user_roles_ur_scope_type_check;
ALTER TABLE ums_user_roles ADD CONSTRAINT ums_user_roles_ur_scope_type_check CHECK (ur_scope_type IN ('PLATFORM', 'AKAGALI', 'ISIBO'));

-- ---- so that `npm run migrate` can apply them again later
DELETE FROM ums_schema_migrations WHERE filename IN ('003_community_core.sql','004_community_records.sql','005_contributions.sql','006_elections_voting.sql','007_reports.sql','008_ballot_secrecy.sql');

COMMIT;
