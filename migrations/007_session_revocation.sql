-- 007: server-side session revocation.
-- Sessions live in a signed cookie (cookie-session), so before 007 a copy of the cookie kept working after logout and
-- after a password change. Now each login gets a random session id (sid). Logout records that sid here until the
-- session could have expired by inactivity (2 hours), and the server refuses any cookie whose sid is listed.
-- A password change refuses sessions issued before ums_users.usr_password_changed_at (added in 003); no new column.
CREATE TABLE ums_revoked_sessions (
  sid        varchar(64) PRIMARY KEY,
  user_id    integer REFERENCES ums_users (usr_id) ON DELETE CASCADE,
  revoked_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX ums_revoked_sessions_expires ON ums_revoked_sessions (expires_at);
