-- Rwandan national IDs have 16 digits, which overflow PostgreSQL integer (max 2147483647).
-- ums_leaders.ldr_nid and ums_guests.gue_nid are already varchar(16); align the two integer columns.
-- Lossless: every existing integer value converts to its decimal text.
ALTER TABLE ums_members ALTER COLUMN mbr_nid TYPE varchar(16) COLLATE ums_ci USING mbr_nid::text;
ALTER TABLE ums_admin   ALTER COLUMN adm_nid TYPE varchar(16) COLLATE ums_ci USING adm_nid::text;
