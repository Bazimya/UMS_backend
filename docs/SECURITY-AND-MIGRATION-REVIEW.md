# UMS backend – final security, requirements and migration-readiness review

Scope: backend only. Nothing was applied to the real database. All migration work was done on a copy restored into a scratch schema
(dropped afterwards); the real `public` schema was fingerprinted (rows + content checksums of all 68 tables) before and after the review
and is **identical**.

## 1. Ballot secrecy – finding, fix, evidence

**Finding (critical, corrects the earlier report).** In the design shipped with migration 006 a vote wrote the participation row and
the ballot row in one transaction. Every row carries the system columns `xmin` (transaction id) and `ctid` (physical position), so
`SELECT … FROM participation p JOIN ballots b ON b.xmin = p.xmin` returned every voter's choice. This needs only `SELECT` rights –
not a DBA with raw access as first reported – so any SQL read flaw, read-only reporting user, backup or statement log exposed all
votes. Reproduced: 4 of 4 voters de-anonymised.

**Fix (migration 008 + `ballotService`).**

| Step | What happens | What a database reader sees |
|---|---|---|
| Key ceremony (Senior Admin, before opening) | server generates an RSA key pair per election, stores only the public key, shows the private key once | public key + fingerprint only |
| Casting | participation row (who voted; time coarsened to the day by a DB trigger) + the choice encrypted with RSA-OAEP (random per ballot) into `ums_ballot_queue` | ciphertext only; the plaintext candidate is never in a SQL statement, log, dump or table |
| Tally (Senior Admin, after closing) | key holder supplies the private key; one transaction decrypts, validates, shuffles (CSPRNG), inserts ballots, empties the queue | all ballots share one transaction id that belongs to no voter; order is random |
| Aggregate verification | counts reconcile (participation = ballots), candidate totals sum to turnout, `ballots_sha256` fingerprint can be recomputed | counts only |

Preserved: one vote per eligible person (unique index + transaction rollback), duplicate-vote prevention, integrity audit, anonymous
ballot storage, verifiable aggregates. Tally is all-or-nothing and refuses a wrong key, a tampered queue (missing or undecryptable
ballot) or a count mismatch. Results approval is blocked until the box has been tallied.

**Tests** (`tests/ballot-secrecy.test.js`, 8): a baseline proving the attack method recovers votes from a naive design; then the same
attack (join on `xmin`, positional pairing by `ctid`, column inspection, FK inspection, timestamp inspection, audit inspection,
ciphertext equality/length) fails against the new design.

**Honest limits – secrecy is not "guaranteed".** It holds against anyone with database access (read-only user, SQL injection, backups,
statement logs, DBA). It does **not** hold against: (a) a compromised application server while a vote is cast (the choice is briefly in
memory); (b) the private-key holder combined with a copy of the database taken *before* the tally (queue rows are still linked to
participation rows until then); (c) loss of the private key (the election can then only be invalidated). Key custody is a business
decision (see D10). Splitting the key between several officers (threshold scheme) is possible future work.

## 2. Resident activation – review and hardening

| Check | Result |
|---|---|
| Code generation | `crypto.randomBytes`, 12 symbols from a 32-symbol alphabet = 60 bits, no modulo bias (256 % 32 = 0), no look-alike characters |
| Storage | SHA-256 hash only. **Fixed:** the plaintext code was also copied into the outbox table; now only in `outbox` delivery mode, where a sender needs it |
| Expiry / single use | 7 days (setting); row locked `FOR UPDATE`; concurrent activation test: exactly 1 of 4 succeeds |
| Throttling | per address (8 failures / 15 min → 429). **Added:** per code – wrong National ID/date of birth with a valid code is counted (committed even though the request fails), the code locks after 5 (setting) and must be re-issued |
| Revocation / re-issue | re-issue revokes the previous code; removal of a resident revokes open codes; locked codes need re-issue |
| Duplicate activation | `res_user_id` UNIQUE + guard; an activated resident cannot be invited again |
| Audit | `INVITATION_ISSUED`, `ACTIVATION_FAILED`, `ACTIVATION_CODE_LOCKED`, `RESIDENT_ACCOUNT_ACTIVATED` |
| Someone who knows the ID and birth date | cannot activate without the code (tested). A *registrar* who knows all three can still activate first – inherent without an out-of-band channel |

**Is an additional mechanism needed?** Yes, ideally an out-of-band channel (SMS/e-mail) – blocked on provider choice. Interim measures
now in place: `INVITATION_DELIVERY=outbox` switch (leader never sees the code); activation from an address the registering leader used in
the last 72 hours is flagged `ACTIVATION_SUSPICIOUS` in the audit log for Admin review; a notice to the resident is queued after every
activation; Admin can deactivate/reactivate accounts and a leader can re-issue. These reduce, not remove, the registrar risk. No provider
was introduced.

## 3. Authentication compatibility

**Cause of the 500.** `controllers/index.js` login looks up `ums_leaders` (role `Family`) or `ums_admin` (everything else) after the
password check. Accounts of the role/permission system have neither row → `null.ldr_leader_id` / `undefined.adm_id` → 500 (the legacy
global handler also echoes `err.message`, a pre-existing leak). No session was created, so it was never a bypass.

**Fix (backward compatible).** `src/lib/unifiedLogin.js` runs after the legacy handler has verified the password: if the user has an
`ums_account_profiles` row it starts the *new* session (`auth_user`, the same as `POST /api/auth/login`), applies the same status check
(suspended/deactivated → the same "Invalid Username / Password" answer) and redirects (`/admin`, or `RESIDENT_PORTAL_PATH` for residents).
Legacy accounts return `null` here and follow the untouched legacy code. The legacy `user id` session keys are deliberately not set for
new accounts, so they do not gain legacy page access. Legacy `Logout` now also clears the new session key. Tests prove both directions
(new accounts sign in; real legacy Admin/Family accounts keep their redirects and session keys).
Long term: new `/api/auth/login` is the single architecture; the legacy page is a compatibility bridge until the frontend moves.

## 4. Business rules vs. the official documentation

| Decision | Documentation says | Implemented | Configurable today | Needs your confirmation |
|---|---|---|---|---|
| Akagali Leader powers (§6) | views all records; resident/household screens read-only; sidebar "view/monitor" for activities, contributions, infrastructure, relocations | read-only on residents, households, visitors; **can create/update** activities, infrastructure and announcements in its Akagali | data rows in `ums_authz_role_permissions` (SQL; no API) | **Yes.** The documentation describes view/monitor only; the write access came from an instruction, not the document. Recommended default: remove the three write permissions unless you confirm (SQL below) |
| Election eligibility (§8, §11) | criteria per election set by Admin; precise rules open; ID alone not enough | min age (never below the adult age) and "verified resident" per election; always: active resident, account, National ID, active household, inside the election area; other keys stored not enforced | per election (`eligibility`), adult age (setting) | **Yes** – the approved community-election rules |
| Relocation (§5) | "a **resident** requests to leave the current Isibo" | whole **household** moves | 24 h target (setting) | **Yes** – individual vs household |
| Contributions (§4, §11) | household shows categories, amounts, outstanding; Igiceri undefined | per household, per month, from the registration month; versioned Admin-set rates; Igiceri inactive | rates, type on/off, scope (platform/Akagali/Isibo) | **Yes** – charging basis (household vs person) and start month |
| Emergency voting suspension (§8, §11) | staff "may be given the ability to **request or initiate**"; authority open | Checking Team Supervisor *requests*, Admin decides (approval workflow); no direct initiation | role permission rows | **Yes** – who may request/initiate, and whether initiation without approval is allowed |
| Review and publication (§8) | checking team reviews → **Admin** authorises publication; **Senior Admin** may invalidate | Checking Team review → **Senior Admin approves results** → Admin publishes; Senior invalidates | role permission rows | **Yes – deviation:** the Senior Admin approval step is not in the document. Recommended: give `election.results.approve` to ADMIN, keep invalidation and incident decisions with Senior |
| Ballot key custody (new) | – | Senior Admin creates keys, holds the private key, tallies | – | **Yes** – who holds the key, backup/escrow, who witnesses the tally |

Exact SQL for the two role-permission recommendations (not applied – run only after you decide):
```sql
-- Akagali Leader: documentation-faithful (view only)
DELETE FROM ums_authz_role_permissions WHERE role_code = 'AKAGALI_LEADER'
  AND perm_code IN ('activity.manage','infrastructure.manage','announcement.manage');
-- Admin approves results as in the document
INSERT INTO ums_authz_role_permissions (role_code, perm_code) VALUES ('ADMIN','election.results.approve');
```

## 5. Outstanding modules – waiting vs missing

| Item | Status | Detail |
|---|---|---|
| Household Issues | **Waiting for a decision** (§11: who may create, view, respond) | not built; a design proposal is needed (e.g. leader→household threads vs household→leader) |
| Imibereho Myiza – security updates | **Available** | announcements/posts can carry them today |
| Parents' Night | **Waiting for content** (§4: "when operating details are supplied") | not built |
| Password recovery | **Waiting for a provider** (no out-of-band channel) | an Admin/leader-issued reset code is possible but has the same registrar risk as activation – decision needed |
| Notifications | **Delivery waits for a provider; in-app notifications are missing implementation** | the outbox table exists and is filled; no in-app notification centre yet |
| Igiceri | **Waiting for a decision** (§11) | type exists, inactive; rates/rules to be defined |
| Payment provider | **Waiting for a provider** | adapter interface, callback endpoint, idempotency, unique references, Admin confirmation are in place; no provider integrated |

## 6. Migration safety assessment (migrations 003–008)

Rehearsed on a restored copy of the real `public` schema (68 tables, 5 users incl. `Admin1`):

* **Existing records preserved:** 64 of 68 existing tables byte-identical (rows and content checksums). The 4 that changed are
  `ums_authz_permissions` (36→72 rows), `ums_authz_role_permissions` (60→139), `ums_authz_roles` (6→8) and `ums_schema_migrations`;
  every pre-existing catalog row is still present (checked row by row).
* **Nothing destructive:** no `TRUNCATE`, `DELETE`, `DROP TABLE` or data rewrite of existing rows. Structural changes to earlier tables:
  two `CHECK` constraints widened (add `HOUSEHOLD`); `ums_elections` +5 nullable columns; `ums_election_candidates`/`participation`
  gain a nullable resident link (the participation primary key is replaced by two partial unique indexes – both tables are empty
  in your database). Brief `ACCESS EXCLUSIVE` locks on tiny tables.
* **Admin accounts valid:** `Admin1` (SENIOR_ADMIN) loads with 41 permissions including the new ones; sign-in path unchanged.
* **Order and references:** 003 (registry) → 004/005 (reference households) → 006 (references residents and 002 elections) → 007 →
  008 (references elections, invitations). 101 foreign keys, 0 invalid/not-validated, none pointing outside `ums_*` tables.
* **Atomic and repeatable:** the runner applies all pending files in one transaction; a failure rolls back everything; re-running says
  "up to date".
* **Works on legacy-shaped data:** smoke test on the copy with the real cells/villages/Isibo (leader creation, household registration,
  activation, verification, reports, dashboard, legacy login page) – all pass.
* **Rollback:** no automatic down-migration. `migrations/009..014_*.down.sql` (run with `npm run migrate:down -- --confirm`, newest first; the former manual script was replaced by these) restores the
  original structure and **refuses to run if any new-module data exists**. Rehearsed: migrate → rollback → all 68 tables identical to the
  original → migrate again. After real data exists, rollback is intentionally impossible: restore a backup or roll forward.
* **Deployment order:** migrate first, then start the new code (the new code needs `ums_ballot_queue` and the new tables). Apply **003–008
  together**: 006 alone would leave the leaking vote design behind; 008 replaces it, and the application code only supports the new design.

## 7. Findings summary

| # | Finding | Severity | Status |
|---|---|---|---|
| F1 | voter/ballot correlation via `xmin`/`ctid` with plain SELECT | Critical | **Fixed** (008, tested) |
| F2 | plaintext candidate id in the vote INSERT (visible in statement logs next to the voter) | High | **Fixed** (never reaches SQL) |
| F3 | exact vote timestamp in participation | Medium | **Fixed** (day precision by trigger) |
| F4 | activation code plaintext copied to outbox | Medium | **Fixed** |
| F5 | no per-code limit for wrong identity details | Medium | **Fixed** (lock after 5, audited) |
| F6 | registrar can activate a resident's account | Medium | **Mitigated** (outbox mode, suspicious-activation flag, notice); needs provider to remove |
| F7 | legacy login 500 for new accounts | Medium | **Fixed** (unified bridge) |
| F8 | `change-me` session secret fallback / cookie not `Secure` | Medium | **Fixed** (production refuses weak secret; `COOKIE_SECURE`, `TRUST_PROXY` options) |
| F9 | legacy global error handler returns internal messages | Low | Open, legacy routes only (kept: the legacy UI renders it); recommend hiding in production later |
| F10 | `ctid`-order link participation↔queue **before** tally (ciphertext only) | Low | Accepted/documented |
