-- Rollback of 009_community_core.sql
-- Refuses (and changes nothing) if the module already holds data that this rollback would destroy.
DO $$
DECLARE n bigint; q text;
BEGIN
  FOREACH q IN ARRAY ARRAY['SELECT count(*) FROM ums_households', 'SELECT count(*) FROM ums_residents', 'SELECT count(*) FROM ums_relocation_requests', 'SELECT count(*) FROM ums_correction_requests', 'SELECT count(*) FROM ums_attachments', 'SELECT count(*) FROM ums_account_invitations', 'SELECT count(*) FROM ums_notification_outbox', 'SELECT count(*) FROM ums_user_roles WHERE ur_scope_type = ''HOUSEHOLD'''] LOOP
    EXECUTE q INTO n;
    IF n > 0 THEN RAISE EXCEPTION 'Rollback refused: "%" returned % row(s). Data would be lost; roll forward or restore a backup instead.', q, n; END IF;
  END LOOP;
END $$;

DELETE FROM ums_authz_role_permissions WHERE role_code IN ('HOUSEHOLD_HEAD', 'RESIDENT') OR perm_code IN (
  'unit.read','resident.read','resident.search','resident.register','resident.verify','resident.remove','resident.invite','resident.account.manage',
  'correction.request','household.manage','relocation.request','relocation.review','relocation.register','relocation.read','settings.read','settings.manage');
DELETE FROM ums_authz_permissions WHERE perm_code IN (
  'unit.read','resident.read','resident.search','resident.register','resident.verify','resident.remove','resident.invite','resident.account.manage',
  'correction.request','household.manage','relocation.request','relocation.review','relocation.register','relocation.read','settings.read','settings.manage');
DELETE FROM ums_authz_roles WHERE role_code IN ('HOUSEHOLD_HEAD', 'RESIDENT');
DROP TABLE ums_attachments, ums_relocation_requests, ums_correction_requests, ums_notification_outbox, ums_account_invitations,
           ums_household_registrations, ums_residents, ums_households, ums_platform_settings;
ALTER TABLE ums_authz_roles DROP CONSTRAINT ums_authz_roles_scope_type_check;
ALTER TABLE ums_authz_roles ADD CONSTRAINT ums_authz_roles_scope_type_check CHECK (scope_type IN ('PLATFORM', 'AKAGALI', 'ISIBO'));
ALTER TABLE ums_user_roles DROP CONSTRAINT ums_user_roles_ur_scope_type_check;
ALTER TABLE ums_user_roles ADD CONSTRAINT ums_user_roles_ur_scope_type_check CHECK (ur_scope_type IN ('PLATFORM', 'AKAGALI', 'ISIBO'));
