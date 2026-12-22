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

## Phase 3 - residents & leaders (decisions: UMS number + unique optional NID; enforce access everywhere)
Database (`004_residents_leadership.sql`, rollback refuses while handovers/appointments exist):
- `ums_members.mbr_resident_no` (`UMS0000001`...): permanent number for every resident, existing ones numbered.
  `mbr_status` (active/moved/deceased), `mbr_created_at`. `mbr_nid` is now optional (children).
- Household heads that existed only in `ums_leaders` got their resident record (additive backfill).
- Trigger `ums_member_nid_unique`: a 16-digit NID can be registered to one resident only. Existing duplicates are not
  touched: view `ums_identity_duplicates` lists them, `ums_identity_reviews` records the leader's decision.
- Legacy FK `ums_admin.adm_id -> ums_village` (made a 3rd leader impossible, KNOWN-ORIGINAL-ISSUES) replaced by the
  intended `adm_village_code -> ums_village` (NOT VALID: existing rows are never rejected). Rollback restores the old one.
- `ums_leadership_assignments`: who leads which unit in which position, appointment + verification + term dates.
  Existing leaders were migrated as active, source `legacy`, *unverified* (no one lost access).
- `ums_handovers`: report (summary, checklist, assets, open issues) frozen by trigger once submitted.

API (`/api/v1`):
- Residents: `GET /residents?q=&unit_id=&status=`, `GET /residents/:no`, `PATCH /residents/:no` (reason required for NID
  or status changes; old/new values audited, NIDs masked in the log), `GET /households/:id`, `POST /households`
  (family login + household + head), `POST /households/:id/members`, `GET /residents/duplicates`,
  `POST /residents/duplicates/:nid/review`. NIDs are masked unless the caller is staff of that jurisdiction or the
  household itself.
- Leadership: `GET /leadership?unit_id=&status=&unverified=true`, `GET /leadership/my-leaders` (residents check that a
  leader is genuine and verified; no private data), `GET /leadership/:id`, `POST /leadership/appointments`,
  `POST /leadership/:id/verify` (approve/reject; also verifies migrated leaders), `POST /leadership/:id/end`.
  Two-person rule: verifier is above the unit and is neither the appointee nor the appointer (SystemAdmin exempt).
  New accounts stay suspended until verified. One active leader per unit + position.
- Handovers: `GET /handovers`, `GET /handovers/:id`, `POST /handovers`, `PATCH /handovers/:id` (draft only),
  `POST /handovers/:id/submit`, `POST /handovers/:id/cancel`, `POST /handovers/:id/acknowledge`. Verifying the successor
  ends the outgoing term and deactivates that account; the incoming leader acknowledges to complete.

Tests: 37 (adds residents/leadership/handover lifecycle and the 004 backfill on pre-existing data).

## Phase 3b - new pages (frontend branch `migration/upgrade`)
- `src/app/` in UMS_frontend: hand-written React pages under `/app` (Kinyarwanda default, English switch; strings in
  `src/app/i18n.js`, Kinyarwanda to be reviewed by a native speaker). Dashboard, residents (search, household,
  register household, add member, status change), leaders (appoint with unit picker, verify/reject/end, filters),
  handovers (report editor, submit, successor appointment, acknowledgement), my leaders (families), duplicate IDs.
- Legacy pages unchanged except a floating link to the new pages (`main.jsx`); same login and session.
- `vite.config.js`: backend proxy target can be overridden with `UMS_BACKEND` (default unchanged).
- Backend: `GET /api/v1/reference` (ubudehe categories, insurance schemes) for forms.
- Verified in a real browser (headless Edge) against an isolated backend on `ums_test`: 18 checks covering legacy login
  and link, dashboard, scoped resident list and search, household registration, field validation, member without NID,
  language switch, appointment through the unit picker, two-person verification, family view, new leader login,
  handover submission. No errors from the new pages.
