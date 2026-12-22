-- Rollback of 011_contributions.sql
-- Refuses (and changes nothing) if the module already holds data that this rollback would destroy.
DO $$
DECLARE n bigint; q text;
BEGIN
  FOREACH q IN ARRAY ARRAY['SELECT count(*) FROM ums_payments', 'SELECT count(*) FROM ums_contribution_rates'] LOOP
    EXECUTE q INTO n;
    IF n > 0 THEN RAISE EXCEPTION 'Rollback refused: "%" returned % row(s). Data would be lost; roll forward or restore a backup instead.', q, n; END IF;
  END LOOP;
END $$;

DELETE FROM ums_authz_role_permissions WHERE perm_code IN ('contribution.read','contribution.pay','contribution.rate.manage','payment.confirm','contribution.report');
DELETE FROM ums_authz_permissions WHERE perm_code IN ('contribution.read','contribution.pay','contribution.rate.manage','payment.confirm','contribution.report');
DROP TABLE ums_payment_periods, ums_payments, ums_contribution_rates, ums_contribution_types;
