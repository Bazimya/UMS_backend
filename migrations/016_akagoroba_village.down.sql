-- Rollback of 016_akagoroba_village.sql (drops only the village link; the records stay)
DROP INDEX ums_parent_evening_village;
ALTER TABLE ums_parent_evening DROP COLUMN village_code;
