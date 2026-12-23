-- Rollback of 008_admin_foundation.sql (the Admin module: accounts, roles, approvals, elections, incidents, audit log)
-- Refuses (and changes nothing) if the module already holds data that this rollback would destroy.
DO $$
DECLARE n bigint; q text;
BEGIN
  FOREACH q IN ARRAY ARRAY['SELECT count(*) FROM ums_account_profiles', 'SELECT count(*) FROM ums_user_roles', 'SELECT count(*) FROM ums_user_permissions', 'SELECT count(*) FROM ums_approval_requests', 'SELECT count(*) FROM ums_elections', 'SELECT count(*) FROM ums_incidents', 'SELECT count(*) FROM ums_audit_logs'] LOOP
    EXECUTE q INTO n;
    IF n > 0 THEN RAISE EXCEPTION 'Rollback refused: "%" returned % row(s). Data would be lost; roll forward or restore a backup instead.', q, n; END IF;
  END LOOP;
END $$;

DROP TABLE ums_audit_logs, ums_incident_events, ums_incidents, ums_incident_categories,
           ums_election_ballots, ums_election_participation, ums_candidate_verifications, ums_election_candidates, ums_elections,
           ums_approval_requests, ums_user_permissions, ums_user_roles, ums_authz_role_permissions, ums_authz_permissions, ums_authz_roles,
           ums_account_profiles;
DROP FUNCTION ums_forbid_change();
