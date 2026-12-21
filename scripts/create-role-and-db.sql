-- Optional helper, run ONCE as the PostgreSQL superuser to create an empty database for UMS:
--   sudo -u postgres psql -f backend/scripts/create-role-and-db.sql
-- Replace CHANGE_ME with a strong password and use the same value for PGPASSWORD in backend/.env.
CREATE ROLE ums_app WITH LOGIN PASSWORD 'CHANGE_ME';
CREATE DATABASE ums OWNER ums_app ENCODING 'UTF8' TEMPLATE template0;
