-- UMS Akagali Leader portal (additive only).
--  * ums_notifications: one row per recipient (fan-out at write time), so reading is always "my rows" and automatically
--    respects role and area. Used by every account type (Akagali Leader, Umudugudu Leader, ...).
--  * three permissions for the Akagali portal, given to the Akagali Leader role only (never platform-wide).

CREATE TABLE ums_notifications (
  ntf_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ntf_user_id integer NOT NULL REFERENCES ums_users (usr_id) ON DELETE CASCADE,
  ntf_type varchar(40) NOT NULL,
  ntf_title varchar(200) NOT NULL,
  ntf_body text NOT NULL,
  ntf_village_code integer,
  ntf_cell_code integer,
  ntf_data jsonb,
  ntf_created_by integer REFERENCES ums_users (usr_id) ON DELETE SET NULL,
  ntf_created_at timestamptz NOT NULL DEFAULT now(),
  ntf_read_at timestamptz
);
CREATE INDEX ums_notifications_user ON ums_notifications (ntf_user_id, ntf_id DESC);
CREATE INDEX ums_notifications_unread ON ums_notifications (ntf_user_id) WHERE ntf_read_at IS NULL;

INSERT INTO ums_authz_permissions (perm_code, description) VALUES
  ('akagali.portal', 'Use the Akagali Leader portal: aggregated read-only view of the Umudugudu units of the own Akagali'),
  ('umudugudu.leader.manage', 'Add Umudugudu Leaders (with an activation code, never a password) and end their term, in the own Akagali'),
  ('notification.read', 'Read the own notifications');

INSERT INTO ums_authz_role_permissions (role_code, perm_code) VALUES
  ('AKAGALI_LEADER', 'akagali.portal'), ('AKAGALI_LEADER', 'umudugudu.leader.manage'), ('AKAGALI_LEADER', 'notification.read');
