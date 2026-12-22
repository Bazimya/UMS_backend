-- Removes what 005 created. Refuses (everything undone) when it would lose administrative history or requests,
-- or when a village name longer than the legacy 20 characters is stored.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM ums_unit_history WHERE event <> 'baseline') OR EXISTS (SELECT 1 FROM ums_unit_change_requests) THEN
    RAISE EXCEPTION 'administrative history or change requests exist; export them before rolling back 005';
  END IF;
END $$;
DROP VIEW IF EXISTS ums_unmapped_units;
DROP TRIGGER IF EXISTS ums_audit_log_append_only ON ums_audit_log;
DROP TRIGGER IF EXISTS ums_unit_history_append_only ON ums_unit_history;
DROP FUNCTION IF EXISTS ums_append_only();
DROP TRIGGER IF EXISTS ums_village_no_delete ON ums_village;
DROP FUNCTION IF EXISTS ums_village_no_delete();
DROP TRIGGER IF EXISTS ums_isibo_parent_check ON ums_isibo;
DROP FUNCTION IF EXISTS ums_isibo_parent_check();
DROP TRIGGER IF EXISTS ums_village_parent_check ON ums_village;
DROP FUNCTION IF EXISTS ums_village_parent_check();
DROP TABLE IF EXISTS ums_settings;
DROP TABLE IF EXISTS ums_unit_change_requests;
DROP TABLE IF EXISTS ums_unit_history;
DROP SEQUENCE IF EXISTS ums_village_code_seq;
ALTER TABLE ums_village ALTER COLUMN village_name TYPE varchar(20) COLLATE ums_ci;
DROP INDEX IF EXISTS ums_admin_units_parent_status;
DROP INDEX IF EXISTS ums_admin_units_official_code;
ALTER TABLE ums_admin_units DROP CONSTRAINT IF EXISTS ums_admin_units_status_chk;
ALTER TABLE ums_admin_units DROP COLUMN IF EXISTS official_code, DROP COLUMN IF EXISTS description, DROP COLUMN IF EXISTS status,
  DROP COLUMN IF EXISTS effective_from, DROP COLUMN IF EXISTS effective_to, DROP COLUMN IF EXISTS created_by,
  DROP COLUMN IF EXISTS updated_by, DROP COLUMN IF EXISTS updated_at;
ALTER TABLE ums_unit_levels DROP CONSTRAINT IF EXISTS ums_unit_levels_type_code_uniq;
ALTER TABLE ums_unit_levels DROP COLUMN IF EXISTS type_code;
