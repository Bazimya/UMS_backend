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
