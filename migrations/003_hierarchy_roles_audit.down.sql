-- Removes only what 003 created. Roles added by 003 are removed only when no user holds them.
DROP TABLE IF EXISTS ums_audit_log;
ALTER TABLE ums_users DROP CONSTRAINT IF EXISTS ums_users_status_chk;
ALTER TABLE ums_users DROP COLUMN IF EXISTS usr_status, DROP COLUMN IF EXISTS usr_failed_logins,
  DROP COLUMN IF EXISTS usr_locked_until, DROP COLUMN IF EXISTS usr_last_login, DROP COLUMN IF EXISTS usr_password_changed_at;
DELETE FROM ums_roles r WHERE roles_name IN ('Akagari', 'Imibereho', 'Iterambere', 'Umutekano', 'Sector', 'District', 'SystemAdmin')
  AND NOT EXISTS (SELECT 1 FROM ums_users WHERE usr_roles_id = r.roles_id);
DROP TRIGGER IF EXISTS ums_province_root ON ums_province;
DROP FUNCTION IF EXISTS ums_province_root();
DROP TRIGGER IF EXISTS ums_province_mirror ON ums_province;
DROP TRIGGER IF EXISTS ums_district_mirror ON ums_district;
DROP TRIGGER IF EXISTS ums_sector_mirror ON ums_sector;
DROP TRIGGER IF EXISTS ums_cell_mirror ON ums_cell;
DROP TRIGGER IF EXISTS ums_village_mirror ON ums_village;
DROP TRIGGER IF EXISTS ums_isibo_mirror ON ums_isibo;
DROP FUNCTION IF EXISTS ums_mirror_legacy_unit();
DROP TABLE IF EXISTS ums_admin_units;
DROP TABLE IF EXISTS ums_unit_levels;
