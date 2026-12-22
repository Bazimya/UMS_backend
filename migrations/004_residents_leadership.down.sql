-- Removes what 004 created. Refuses (whole rollback undone) if it would lose data:
-- handovers / new appointments exist, or residents were added without an NID.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM ums_handovers) OR EXISTS (SELECT 1 FROM ums_leadership_assignments WHERE source <> 'legacy') THEN
    RAISE EXCEPTION 'handovers or appointments exist; export them before rolling back 004';
  END IF;
END $$;
DROP TRIGGER IF EXISTS ums_handover_freeze ON ums_handovers;
DROP FUNCTION IF EXISTS ums_handover_freeze();
ALTER TABLE ums_leadership_assignments DROP CONSTRAINT IF EXISTS ums_leadership_handover_fk;
DROP TABLE IF EXISTS ums_handovers;
DROP TABLE IF EXISTS ums_leadership_assignments;
ALTER TABLE ums_admin DROP CONSTRAINT IF EXISTS ums_admin_village_fk;
ALTER TABLE ums_admin ADD CONSTRAINT ums_admin_ibfk_2 FOREIGN KEY (adm_id) REFERENCES ums_village (village_code)
  ON UPDATE CASCADE ON DELETE CASCADE NOT VALID;
DROP VIEW IF EXISTS ums_identity_duplicates;
DROP TABLE IF EXISTS ums_identity_reviews;
DROP TRIGGER IF EXISTS ums_member_nid_unique ON ums_members;
DROP FUNCTION IF EXISTS ums_member_nid_unique();
DROP INDEX IF EXISTS ums_members_nid;
ALTER TABLE ums_members ALTER COLUMN mbr_nid SET NOT NULL;   -- fails if a resident without NID was added
ALTER TABLE ums_members DROP CONSTRAINT IF EXISTS ums_members_status_chk;
ALTER TABLE ums_members DROP CONSTRAINT IF EXISTS ums_members_resident_no_uniq;
ALTER TABLE ums_members DROP COLUMN IF EXISTS mbr_resident_no, DROP COLUMN IF EXISTS mbr_created_at, DROP COLUMN IF EXISTS mbr_status;
DROP SEQUENCE IF EXISTS ums_resident_no_seq;
-- head records backfilled by 004 are kept: they are valid residents and removing them could drop data entered since.
