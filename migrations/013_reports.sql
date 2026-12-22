-- UMS reports (additive): one permission for scoped community statistics; indexes for the aggregate queries.
INSERT INTO ums_authz_permissions (perm_code, description) VALUES
  ('report.community', 'View aggregated community statistics (residents, households, visitors, activities, relocations, infrastructure) within jurisdiction');
INSERT INTO ums_authz_role_permissions (role_code, perm_code)
SELECT r, p FROM (VALUES
  ('ISIBO_LEADER', 'report.community'), ('AKAGALI_LEADER', 'report.community'), ('ADMIN', 'report.community'), ('SENIOR_ADMIN', 'report.community')
) AS t (r, p);
CREATE INDEX ums_visitors_arrived ON ums_visitors (vis_arrived_at);
CREATE INDEX ums_community_activities_date ON ums_community_activities (act_date);
CREATE INDEX ums_incidents_created ON ums_incidents (inc_created_at);
CREATE INDEX ums_residents_household_status ON ums_residents (res_household_id, res_status);
