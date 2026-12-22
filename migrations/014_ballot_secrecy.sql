-- UMS ballot secrecy hardening + activation hardening (additive).
--
-- PROBLEM FIXED: with migration 006 a vote inserted the participation row and the ballot row in ONE transaction, so the system columns
-- xmin / ctid of the two rows matched and `JOIN ... ON b.xmin = p.xmin` recovered every voter's choice with plain SELECT rights.
--
-- NEW DESIGN: casting a vote records only THAT the person voted (participation, timestamp coarsened to the day) and queues the choice
-- ENCRYPTED with a per-election public key (RSA-OAEP). The private key is never stored on the server. After voting closes, the key holder
-- supplies it; the server decrypts all queued ballots, shuffles them with a CSPRNG and inserts them in ONE new transaction, then empties
-- the queue. Final ballots therefore share a single transaction id that belongs to no voter, and arrival order is destroyed.

ALTER TABLE ums_elections
  ADD COLUMN el_ballot_public_key text,
  ADD COLUMN el_ballot_key_fingerprint char(64),
  ADD COLUMN el_tallied_at timestamptz;

CREATE TABLE ums_ballot_queue (
  bq_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bq_election_id integer NOT NULL REFERENCES ums_elections (el_id) ON DELETE RESTRICT,
  bq_ciphertext bytea NOT NULL CHECK (length(bq_ciphertext) >= 128)
);
CREATE INDEX ums_ballot_queue_election ON ums_ballot_queue (bq_election_id);
CREATE TRIGGER ums_ballot_queue_no_update BEFORE UPDATE ON ums_ballot_queue FOR EACH ROW EXECUTE FUNCTION ums_forbid_change();

-- the participation timestamp is coarsened by the database itself: exact vote times would let timing be matched to other logs
CREATE OR REPLACE FUNCTION ums_participation_coarse_time() RETURNS trigger AS $$
BEGIN
  NEW.ep_voted_at := date_trunc('day', NEW.ep_voted_at);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER ums_election_participation_coarse BEFORE INSERT ON ums_election_participation FOR EACH ROW EXECUTE FUNCTION ums_participation_coarse_time();

-- activation hardening: a code that keeps being tried with wrong National ID / date of birth locks itself
ALTER TABLE ums_account_invitations ADD COLUMN inv_failed_attempts integer NOT NULL DEFAULT 0;
INSERT INTO ums_platform_settings (st_key, st_value, st_description) VALUES
  ('invitation_max_failed_attempts', '5', 'Wrong National ID / date of birth attempts after which an activation code is revoked and must be re-issued.');
