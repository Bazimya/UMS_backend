-- Removes what 007 created. The rows are only short-lived revocation markers (no business data). After rolling back,
-- logged-out cookies are accepted again until they expire.
DROP TABLE IF EXISTS ums_revoked_sessions;
