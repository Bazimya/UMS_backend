-- Rollback of 013_reports.sql
DROP INDEX ums_residents_household_status;
DROP INDEX ums_incidents_created;
DROP INDEX ums_community_activities_date;
DROP INDEX ums_visitors_arrived;
DELETE FROM ums_authz_role_permissions WHERE perm_code = 'report.community';
DELETE FROM ums_authz_permissions WHERE perm_code = 'report.community';
