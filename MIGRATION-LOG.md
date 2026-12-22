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

## Phase 4 - Village (Umudugudu) module (spec "UMS - Village backend module")
The village level already existed (`ums_village` between `ums_cell` and `ums_isibo`, mirrored into `ums_admin_units`);
the module adds controlled management on top of it. Legacy pages and their tables are unchanged.
- Migration `005_village_module` (+ `.down.sql`, refuses once real history or requests exist):
  `ums_admin_units` gains official_code (unique per level), description, status (active/inactive/archived),
  effective_from/to, created_by/updated_by/updated_at; `ums_unit_levels.type_code`; `ums_village.village_name` widened
  to 100; `ums_village_code_seq` for new legacy codes; `ums_unit_history` (append-only, baseline row per existing
  village/isibo); `ums_unit_change_requests`; `ums_settings` with `od03.village_leader_enabled = false`;
  triggers: village needs an existing active cell (VIL-01/03), isibo needs an existing active village (VIL-02/04),
  villages with dependants/history cannot be deleted (VIL-10), `ums_audit_log` and `ums_unit_history` append-only;
  view `ums_unmapped_units` (village/isibo without a parent: listed, never auto-assigned).
- API (`src/api/villages.js`): `GET /villages` (filter cell_id/status/q, paginated), `GET /villages/unmapped`,
  `GET /villages/:id`, `/isibos`, `/statistics`, `/history`, `/reports`, `GET /cells/:id/villages`,
  `GET /cells/:id/village-statistics`; platform admin (SystemAdmin) direct changes: `POST /villages`,
  `PATCH /villages/:id`, `PATCH /villages/:id/status`, `POST /villages/:id/transfer` (to another cell),
  `POST /villages/:id/merge`, `POST /isibos/:id/transfer`; requests: `POST/GET /village-requests`,
  `POST /village-requests/:id/approve|reject|cancel` (decided by a SystemAdmin other than the requester; the request
  is dry-run on submit); `GET /settings`, `PUT /settings/:key` (SystemAdmin, reason required, audited).
- Access: SystemAdmin all; Akagari/Sector/District full read inside their jurisdiction, Akagari submits requests;
  Isibo, village leader (Admin) and committees basic read of their own village (Isibo: own isibo only); families none.
  Denied attempts audited. Statistics are counts only; modules that do not exist yet are returned as null + reason.
- OD-03 off: village leaders (Admin) no longer appoint/verify/end leaders through `/api/v1/leadership` and nobody can
  appoint a Village Leader; switching the setting on restores it. `POST /units` no longer creates villages.
- Applied to the dev database `ums` (1 cell, 1 village, 1 isibo kept; 2 baseline rows; 0 unmapped).

Tests: 51 (adds `test/villages.test.js` and the 005 migration test).

## Phase 4b - change password in the new app
- `POST /api/v1/me/password` {current_password, new_password, confirm_password}: current password required (bcrypt),
  at least 8 characters, must differ; wrong attempts count toward the login lockout (5 -> 15 min); audited
  (`password.change`, `password.change_failed`). Session stays open. Works for every role, including SystemAdmin.
- Frontend: `/app/password` page, linked from the top bar (rw/en). Browser-checked: 9/9.
- Tests: 52.

## Phase 4c - Village module verification pass (uncommitted)
Defects found and fixed: (1) a change request could be applied twice by concurrent approvals -> the request row is
locked and re-checked inside the applying transaction; (2) concurrent creates/renames could duplicate a village name in a
cell -> village structure changes are serialized (advisory lock); (3) reject/cancel races -> conditional update;
(4) non-integer ids (`1.5`) caused 500 -> strict id parsing in the village API, and invalid-number database errors map
to 400 across `/api/v1`; (5) denied statistics/report/history reads were not audited; (6) the Leaders page still showed
verify/appoint to village leaders while OD-03 is off -> `/me.can_lead` from the same server rule drives the page.
Tests: 60 backend (both race tests shown to fail without their fix), 19 browser checks, realistic run on a copy of the
dev database (26 checks), 005 on a representative dataset (4 cells, 24 villages, 97 isibos, 192 households).

## Phase 5 - leader-assisted password reset (for narada's login page; decision: leader-assisted, on `paccy`)
- Frontend: narada's branch merged into `paccy` (new login page + green theme for Isibo/Family pages). Her
  "Wibagiwe ijambo banga" link now opens `/password-reset` (public page in her design); leaders get
  `/app/password-resets`.
- Migration `006_password_resets` (+ down, refuses once records exist): `ums_password_resets` (one open reset per
  account, bcrypt hash of the code only), index on `ums_audit_log (action, ip, at)` for rate limiting.
- API: `POST /public/password-reset` {username} (no login; same answer for unknown/inactive accounts; 10 requests per
  address per hour), `GET /password-resets`, `POST /password-resets/:id/issue` {note} (code shown once, valid 30 min),
  `POST /password-resets/:id/reject` {note}, `POST /public/password-reset/complete` {username, code, new_password,
  confirm_password} (5 wrong codes cancel the code). Requests expire after 7 days.
- Who issues: SystemAdmin (another SystemAdmin for a SystemAdmin account); for families the Isibo, village, Akagari,
  Sector or District official over the household; for leaders the leadership line strictly above (OD-03 aware).
  Never one's own account. Everything audited; the code is never stored or logged in clear.
- Applied to the dev database `ums`. Tests: 68 backend; browser: 12 reset-flow + 19 regression checks.

## Phase 6 - frontend/backend integration audit (paccy, with narada's frontend merged; uncommitted)
Every legacy page was requested as its owning role (369 pages), every page was scanned for another village's data, the
Isibo and Family pages were rendered and their forms were submitted in a browser. Defects found and fixed:
1. Isibo "add family" always failed (village hard-coded to 2, house number dropped by a field-name mismatch
   `houseNummber`, not transactional so a failed attempt left a login account behind). It now uses the same
   `src/services/households.js` as `POST /api/v1/households`. The Umudugudu form (no isibo field) points to UMS+.
2. Isibo "add member" could not be submitted without NID, phone and email (`required` in the page): children have none.
   Frontend override `views-manual/isibo/kureba_umuryango.jsx`; the backend stores a missing NID as NULL.
3. Report (kuranga) pages showed every report in the system, with the reporter's NID, phone and email in the page data
   (isibo/amatangazo, umudugudu/amatangazo, akagari/amatangazo, family/ibyaranzwe). Now scoped to the isibo / village /
   cell / the family's village, and only the displayed columns are read.
4. Logout and password changes did not end sessions: a copy of the cookie kept working. Migration
   `007_session_revocation` (+ down): logged-out session ids are refused; sessions issued before
   `usr_password_changed_at` are refused (the session that changed the password stays); sessions idle for over 2 hours
   are refused server-side (CodeIgniter `sess_expiration`). The session id is not sent to the page.
5. `isibo/read` of a missing notice was a server error; now a message.
Tests: 79 backend (logout-replay and report-scoping tests shown to fail without their fix); browser: Isibo/Family forms
21/22 (the remaining check is "my issues", a static page in the original), 19 UMS+ checks, 12 reset-flow checks.
Migration 007 is NOT yet applied to the dev database `ums`.
