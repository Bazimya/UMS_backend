-- Removes what 006 created. Refuses when reset records exist (they are part of the account audit trail).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM ums_password_resets) THEN
    RAISE EXCEPTION 'password reset records exist; export them before rolling back 006';
  END IF;
END $$;
DROP INDEX IF EXISTS ums_audit_log_action_ip;
DROP TABLE IF EXISTS ums_password_resets;
