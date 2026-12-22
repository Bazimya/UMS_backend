-- UMS elections: voting, self-applications, review before publication (additive; widens candidate/participation to the new residents).

ALTER TABLE ums_elections
  ADD COLUMN el_results_published_at timestamptz,
  ADD COLUMN el_results_published_by integer REFERENCES ums_users (usr_id);

-- candidates and voters are now residents of the new registry (legacy ums_members links keep working)
ALTER TABLE ums_election_candidates ALTER COLUMN ec_member_id DROP NOT NULL;
ALTER TABLE ums_election_candidates ADD COLUMN ec_resident_id integer REFERENCES ums_residents (res_id);
ALTER TABLE ums_election_candidates ADD CONSTRAINT ums_election_candidates_person_ck CHECK ((ec_member_id IS NULL) <> (ec_resident_id IS NULL));
CREATE UNIQUE INDEX ums_election_candidates_resident_uq ON ums_election_candidates (ec_election_id, ec_resident_id) WHERE ec_resident_id IS NOT NULL;

ALTER TABLE ums_election_participation DROP CONSTRAINT ums_election_participation_pkey;
ALTER TABLE ums_election_participation ALTER COLUMN ep_member_id DROP NOT NULL;
ALTER TABLE ums_election_participation ADD COLUMN ep_resident_id integer REFERENCES ums_residents (res_id);
ALTER TABLE ums_election_participation ADD CONSTRAINT ums_election_participation_person_ck CHECK ((ep_member_id IS NULL) <> (ep_resident_id IS NULL));
-- one vote per person per election
CREATE UNIQUE INDEX ums_election_participation_member_uq ON ums_election_participation (ep_election_id, ep_member_id) WHERE ep_member_id IS NOT NULL;
CREATE UNIQUE INDEX ums_election_participation_resident_uq ON ums_election_participation (ep_election_id, ep_resident_id) WHERE ep_resident_id IS NOT NULL;

-- Checking Team review findings, required before results are officially published
CREATE TABLE ums_election_reviews (
  rv_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  rv_election_id integer NOT NULL REFERENCES ums_elections (el_id),
  rv_author_id integer NOT NULL REFERENCES ums_users (usr_id),
  rv_summary varchar(300) NOT NULL,
  rv_findings text NOT NULL,
  rv_recommendation varchar(12) NOT NULL CHECK (rv_recommendation IN ('APPROVE', 'INVESTIGATE', 'INVALIDATE')),
  rv_status varchar(10) NOT NULL DEFAULT 'DRAFT' CHECK (rv_status IN ('DRAFT', 'SUBMITTED')),
  rv_created_at timestamptz NOT NULL DEFAULT now(),
  rv_submitted_at timestamptz,
  CHECK ((rv_status = 'SUBMITTED') = (rv_submitted_at IS NOT NULL))
);
CREATE INDEX ums_election_reviews_election ON ums_election_reviews (rv_election_id, rv_id);
-- submitted reviews are part of the investigation history: immutable
CREATE OR REPLACE FUNCTION ums_review_freeze() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'DELETE on % is not allowed: these records are append-only', TG_TABLE_NAME USING ERRCODE = 'restrict_violation'; END IF;
  IF OLD.rv_status = 'SUBMITTED' THEN RAISE EXCEPTION 'UPDATE on % is not allowed: submitted reviews are append-only', TG_TABLE_NAME USING ERRCODE = 'restrict_violation'; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER ums_election_reviews_freeze BEFORE UPDATE OR DELETE ON ums_election_reviews FOR EACH ROW EXECUTE FUNCTION ums_review_freeze();

INSERT INTO ums_authz_permissions (perm_code, description) VALUES
  ('election.vote', 'Vote in elections of the own area (one vote per election)'),
  ('election.apply', 'Apply as a candidate in elections of the own area'),
  ('election.results.publish', 'Officially publish approved election results after the Checking Team review'),
  ('election.suspension.request', 'Request an emergency temporary suspension of an election'),
  ('election.suspension.decide', 'Decide election suspension requests');
INSERT INTO ums_authz_role_permissions (role_code, perm_code)
SELECT r, p FROM (VALUES
  ('HOUSEHOLD_HEAD', 'election.vote'), ('RESIDENT', 'election.vote'), ('HOUSEHOLD_HEAD', 'election.apply'), ('RESIDENT', 'election.apply'),
  ('ADMIN', 'election.results.publish'), ('SENIOR_ADMIN', 'election.results.publish'),
  ('CHECKING_SUPERVISOR', 'election.suspension.request'), ('ADMIN', 'election.suspension.decide'), ('SENIOR_ADMIN', 'election.suspension.decide')
) AS t (r, p);
