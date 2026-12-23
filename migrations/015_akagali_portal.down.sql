-- Rollback of 015_akagali_portal.sql
DO $$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM ums_notifications;
  IF n > 0 THEN RAISE EXCEPTION 'Rollback refused: ums_notifications holds % row(s). Data would be lost; roll forward or restore a backup instead.', n; END IF;
END $$;

DELETE FROM ums_authz_role_permissions WHERE perm_code IN ('akagali.portal', 'umudugudu.leader.manage', 'notification.read');
DELETE FROM ums_authz_permissions WHERE perm_code IN ('akagali.portal', 'umudugudu.leader.manage', 'notification.read');
DROP TABLE ums_notifications;
