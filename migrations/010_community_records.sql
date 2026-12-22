-- UMS community records (additive): visitors, community activities (Umuganda), infrastructure, announcements and community posts.

CREATE TABLE ums_visitors (
  vis_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  vis_household_id integer NOT NULL REFERENCES ums_households (hh_id),
  vis_first_name varchar(100) NOT NULL,
  vis_last_name varchar(100) NOT NULL,
  vis_phone varchar(20),
  vis_origin varchar(200) NOT NULL,
  vis_national_id varchar(16),
  vis_arrived_at timestamptz NOT NULL DEFAULT now(),
  vis_departed_at timestamptz,
  vis_status varchar(8) NOT NULL DEFAULT 'PRESENT' CHECK (vis_status IN ('PRESENT', 'DEPARTED')),
  vis_registered_by integer NOT NULL REFERENCES ums_users (usr_id),
  vis_departed_by integer REFERENCES ums_users (usr_id),
  vis_created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((vis_status = 'DEPARTED') = (vis_departed_at IS NOT NULL)),
  CHECK (vis_departed_at IS NULL OR vis_departed_at >= vis_arrived_at)
);
CREATE INDEX ums_visitors_household ON ums_visitors (vis_household_id, vis_arrived_at DESC);
CREATE INDEX ums_visitors_status ON ums_visitors (vis_status);

CREATE TABLE ums_community_activities (
  act_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  act_isibo_code integer NOT NULL REFERENCES ums_isibo (isibo_code),
  act_kind varchar(10) NOT NULL DEFAULT 'UMUGANDA' CHECK (act_kind IN ('UMUGANDA', 'OTHER')),
  act_title varchar(200) NOT NULL,
  act_description text,
  act_date date NOT NULL,
  act_achievements text,
  act_participants integer CHECK (act_participants >= 0),
  act_women integer CHECK (act_women >= 0),
  act_men integer CHECK (act_men >= 0),
  act_youth integer CHECK (act_youth >= 0),
  act_cost numeric(14, 2) CHECK (act_cost >= 0),
  act_cost_note varchar(300),
  act_status varchar(10) NOT NULL DEFAULT 'PLANNED' CHECK (act_status IN ('PLANNED', 'COMPLETED', 'CANCELLED')),
  act_created_by integer NOT NULL REFERENCES ums_users (usr_id),
  act_created_at timestamptz NOT NULL DEFAULT now(),
  act_updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ums_community_activities_isibo ON ums_community_activities (act_isibo_code, act_date DESC);

CREATE TABLE ums_infrastructure_categories (
  ic_code varchar(30) PRIMARY KEY,
  ic_name varchar(100) NOT NULL
);
INSERT INTO ums_infrastructure_categories (ic_code, ic_name) VALUES
  ('SHOP', 'Shop'), ('SUPERMARKET', 'Supermarket'), ('MARKET', 'Market'), ('SCHOOL', 'School'), ('HEALTH_FACILITY', 'Health facility'),
  ('PHARMACY', 'Pharmacy'), ('RESTAURANT', 'Restaurant'), ('BAR', 'Bar'), ('HOTEL', 'Hotel'), ('SALON', 'Salon'), ('BANK', 'Bank'),
  ('COOPERATIVE', 'Cooperative'), ('FACTORY', 'Factory'), ('CHURCH', 'Place of worship'), ('OTHER', 'Other');

CREATE TABLE ums_infrastructure (
  inf_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  inf_isibo_code integer NOT NULL REFERENCES ums_isibo (isibo_code),
  inf_category varchar(30) NOT NULL REFERENCES ums_infrastructure_categories (ic_code),
  inf_name varchar(200) NOT NULL,
  inf_owner varchar(200),
  inf_contact varchar(100),
  inf_description text,
  inf_status varchar(8) NOT NULL DEFAULT 'ACTIVE' CHECK (inf_status IN ('ACTIVE', 'CLOSED')),
  inf_created_by integer NOT NULL REFERENCES ums_users (usr_id),
  inf_created_at timestamptz NOT NULL DEFAULT now(),
  inf_updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ums_infrastructure_isibo ON ums_infrastructure (inf_isibo_code, inf_category);

-- official announcements (leaders/Admin) and community posts (residents): notices, looking-for, found-item
CREATE TABLE ums_posts (
  post_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  post_kind varchar(12) NOT NULL CHECK (post_kind IN ('ANNOUNCEMENT', 'NOTICE', 'LOOKING_FOR', 'FOUND_ITEM')),
  post_title varchar(200) NOT NULL,
  post_body text NOT NULL,
  post_scope_type varchar(10) NOT NULL CHECK (post_scope_type IN ('PLATFORM', 'AKAGALI', 'ISIBO')),
  post_scope_id integer,
  post_author_id integer NOT NULL REFERENCES ums_users (usr_id),
  post_status varchar(10) NOT NULL DEFAULT 'PUBLISHED' CHECK (post_status IN ('PUBLISHED', 'CLOSED', 'HIDDEN')),
  post_status_reason text,
  post_created_at timestamptz NOT NULL DEFAULT now(),
  post_updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((post_scope_type = 'PLATFORM') = (post_scope_id IS NULL))
);
CREATE INDEX ums_posts_scope ON ums_posts (post_scope_type, post_scope_id, post_created_at DESC);
CREATE INDEX ums_posts_kind ON ums_posts (post_kind, post_status);

CREATE TABLE ums_post_replies (
  rep_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  rep_post_id integer NOT NULL REFERENCES ums_posts (post_id),
  rep_author_id integer NOT NULL REFERENCES ums_users (usr_id),
  rep_body text NOT NULL,
  rep_created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ums_post_replies_post ON ums_post_replies (rep_post_id, rep_id);

INSERT INTO ums_authz_permissions (perm_code, description) VALUES
  ('visitor.read', 'Read visitor records within jurisdiction (National ID masked)'),
  ('community.read', 'Read community content (activities, infrastructure, posts) of the own Isibo and Akagali'),
  ('activity.read', 'Read community activities within jurisdiction'),
  ('activity.manage', 'Record and update community activities (Umuganda) within jurisdiction'),
  ('infrastructure.read', 'Read infrastructure records'),
  ('infrastructure.manage', 'Create and update infrastructure records within jurisdiction'),
  ('announcement.manage', 'Publish and moderate official announcements within jurisdiction'),
  ('post.read', 'Read community posts and replies within jurisdiction'),
  ('post.create', 'Create community notices and looking-for / found-item posts');

INSERT INTO ums_authz_role_permissions (role_code, perm_code)
SELECT r, p FROM (VALUES
  ('ISIBO_LEADER', 'visitor.read'), ('AKAGALI_LEADER', 'visitor.read'),
  ('ISIBO_LEADER', 'activity.read'), ('AKAGALI_LEADER', 'activity.read'), ('ISIBO_LEADER', 'activity.manage'), ('AKAGALI_LEADER', 'activity.manage'),
  ('ISIBO_LEADER', 'infrastructure.read'), ('AKAGALI_LEADER', 'infrastructure.read'), ('ADMIN', 'infrastructure.read'), ('SENIOR_ADMIN', 'infrastructure.read'),
  ('ISIBO_LEADER', 'infrastructure.manage'), ('AKAGALI_LEADER', 'infrastructure.manage'),
  ('ISIBO_LEADER', 'announcement.manage'), ('AKAGALI_LEADER', 'announcement.manage'), ('ADMIN', 'announcement.manage'), ('SENIOR_ADMIN', 'announcement.manage'),
  ('ISIBO_LEADER', 'post.read'), ('AKAGALI_LEADER', 'post.read'), ('ADMIN', 'post.read'), ('SENIOR_ADMIN', 'post.read'),
  ('HOUSEHOLD_HEAD', 'community.read'), ('RESIDENT', 'community.read'), ('HOUSEHOLD_HEAD', 'post.create'), ('RESIDENT', 'post.create')
) AS t (r, p);
