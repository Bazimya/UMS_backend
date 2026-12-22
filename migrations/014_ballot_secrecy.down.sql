-- Rollback of 014_ballot_secrecy.sql
-- Refuses (and changes nothing) if the module already holds data that this rollback would destroy.
DO $$
DECLARE n bigint; q text;
BEGIN
  FOREACH q IN ARRAY ARRAY['SELECT count(*) FROM ums_ballot_queue', 'SELECT count(*) FROM ums_elections WHERE el_ballot_public_key IS NOT NULL OR el_tallied_at IS NOT NULL'] LOOP
    EXECUTE q INTO n;
    IF n > 0 THEN RAISE EXCEPTION 'Rollback refused: "%" returned % row(s). Data would be lost; roll forward or restore a backup instead.', q, n; END IF;
  END LOOP;
END $$;

DROP TRIGGER ums_election_participation_coarse ON ums_election_participation;
DROP FUNCTION ums_participation_coarse_time();
DROP TABLE ums_ballot_queue;
ALTER TABLE ums_elections DROP COLUMN el_ballot_public_key, DROP COLUMN el_ballot_key_fingerprint, DROP COLUMN el_tallied_at;
ALTER TABLE ums_account_invitations DROP COLUMN inv_failed_attempts;
DELETE FROM ums_platform_settings WHERE st_key = 'invitation_max_failed_attempts';
