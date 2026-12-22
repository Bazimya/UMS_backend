-- Rollback of 012_elections_voting.sql
-- Refuses (and changes nothing) if the module already holds data that this rollback would destroy.
DO $$
DECLARE n bigint; q text;
BEGIN
  FOREACH q IN ARRAY ARRAY['SELECT count(*) FROM ums_election_reviews', 'SELECT count(*) FROM ums_election_candidates WHERE ec_resident_id IS NOT NULL', 'SELECT count(*) FROM ums_election_participation WHERE ep_resident_id IS NOT NULL', 'SELECT count(*) FROM ums_approval_requests WHERE apr_type = ''ELECTION_SUSPENSION''', 'SELECT count(*) FROM ums_elections WHERE el_results_published_at IS NOT NULL'] LOOP
    EXECUTE q INTO n;
    IF n > 0 THEN RAISE EXCEPTION 'Rollback refused: "%" returned % row(s). Data would be lost; roll forward or restore a backup instead.', q, n; END IF;
  END LOOP;
END $$;

DELETE FROM ums_authz_role_permissions WHERE perm_code IN ('election.vote','election.apply','election.results.publish','election.suspension.request','election.suspension.decide');
DELETE FROM ums_authz_permissions WHERE perm_code IN ('election.vote','election.apply','election.results.publish','election.suspension.request','election.suspension.decide');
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
