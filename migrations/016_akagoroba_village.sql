-- Akagoroba (parent evening) records belonged to no Umudugudu, so every Umudugudu Leader saw every record. The Umudugudu portal
-- already writes a village_code when it saves one; the column simply did not exist. Existing rows keep NULL and are shown to nobody
-- until someone assigns them a village (fail closed: no leader sees another village's records).
ALTER TABLE ums_parent_evening ADD COLUMN village_code integer REFERENCES ums_village (village_code);
CREATE INDEX ums_parent_evening_village ON ums_parent_evening (village_code);
