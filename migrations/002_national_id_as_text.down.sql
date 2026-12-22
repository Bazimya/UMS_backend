-- Fails (and changes nothing) if any stored ID is not an integer that fits in int4, e.g. a real 16-digit NID.
ALTER TABLE ums_members ALTER COLUMN mbr_nid TYPE integer USING mbr_nid::integer;
ALTER TABLE ums_admin   ALTER COLUMN adm_nid TYPE integer USING adm_nid::integer;
