# UMS upgrade - migration log

Work happens on branch `migration/upgrade` (backend and frontend). Each phase ends with `npm test` green.

## Running
- `npm run migrate` - apply pending migrations (each in its own transaction). Safe on an existing database: one created
  by the original one-shot script is *adopted* (001 recorded as applied, no data changed).
- `npm run migrate:status` - list applied / pending migrations.
- `npm run migrate:down -- --confirm` - roll back the last migration with its `.down.sql` (refuses without `--confirm`;
  the baseline 001 can never be rolled back).
- `npm test` - regression + feature tests against the separate `ums_test` database (created once by the superuser;
  the harness refuses to reset any database whose name does not end in `_test`).

## Phase 0 - protect the project
- Branch `migration/upgrade` created in both repos; nothing pushed.
- Password change fix committed (see KNOWN-ORIGINAL-ISSUES.md #1).

## Phase 1 - foundation
- `scripts/migrate.js`: versioned runner with ledger `ums_schema_migrations` (name, checksum, applied_at), baseline
  adoption, checksum drift warning, guarded rollback.
- `migrations/002_national_id_as_text.sql`: `ums_members.mbr_nid` and `ums_admin.adm_nid` integer -> varchar(16)
  (16-digit Rwandan NIDs overflowed integer). Lossless. Rollback refuses (and changes nothing) once a real NID is stored.
- `test/`: node:test harness running the real app against `ums_test`; regression tests for login per role, session
  guard, logout, village/isibo/cell/family pages, guest register/dismiss, password-change isolation, migration rollback.

## Phase 2 - security, roles, hierarchy (decision: enforce access everywhere)
Database (`003_hierarchy_roles_audit.sql`, rollback `.down.sql`):
- `ums_unit_levels` + `ums_admin_units`: one expandable tree (country > province > district > sector > cell > village >
  isibo; new levels can be inserted by rank). Triggers mirror the six legacy location tables on insert/update/delete, so
  units created by legacy pages appear in the tree; existing rows were backfilled.
- Roles added by name (Akagari, Imibereho, Iterambere, Umutekano, Sector, District, SystemAdmin); ids 2/3/5 that the
  legacy code hard-codes are kept.
- `ums_users`: status (active/suspended/deactivated), failed-login counter, lock-until, last login, password-changed-at.
- `ums_audit_log`: append-only trail (actor, action, entity, unit, details, ip).

Application:
- `src/lib/auth.js`: principal re-read from the database on every request (suspension takes effect at once), jurisdiction
  unit per role, `isWithin` tree checks, household access rule, audit helper.
- Legacy routes: per-section role gating (403 + alert + redirect to the user's home), committee sections require login.
- Legacy list queries scoped to the leader's village / isibo (they returned the whole database); IDOR checks on
  household, committee member, guest and invoice ids.
- Fixed while scoping: `Umudugudu::abaturage` (always empty), `Mod_Isibo::isibo` (used the first user in the database,
  so new households were put in the wrong isibo), `insertIsibo` (always village 1).
- Login: 5 failures lock the username for 15 minutes; inactive accounts refused; logins audited.
- Responses scrubbed of `usr_password` (several legacy `SELECT *` joins sent bcrypt hashes to the browser).
- `src/app.js`: security headers, secure cookie + required SESSION_SECRET in production, SQL errors hidden in production,
  body size limits.
- `/api/v1` (new JSON API): `{data}` / `{error:{code,message,details}}`, validation helper, login required, header
  `X-UMS-Client: 1` required on writes (CSRF), endpoints `GET /me`, `GET|POST /unit-levels`, `GET /units/:id`,
  `GET /units/:id/children`, `POST /units`.

Tests: 27 (legacy regression, migrations, security, API).

Known remaining (not changed): `ums_parent_evening` has no village column, so "akagoroba" lists stay global;
`Akagari::abagize_komite` looks for role name `Umudugudu` while village leaders have role `Admin`.
