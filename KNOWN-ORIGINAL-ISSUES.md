# Defects of the original CodeIgniter application that were migrated as they are

The migration is a faithful copy, so these behaviours were reproduced on purpose. Each one is a one-line fix if you want it changed.

## Data-destroying / security
1. **`Umudugudu::guhindura_umwirondoro`** (change password) runs `UPDATE ums_users SET usr_password = ?, usr_isibo = 1` with
   the `WHERE usr_id = …` commented out in `Mod_Umudugudu::updatePassword`. One password change overwrites the password of *every* user.
   (`backend/src/models/Mod_Umudugudu.js`, `updatePassword`)
   **FIXED:** only the logged-in user's password changes and `usr_isibo` is left alone. The controller also checked a `send`
   field the form never posts (its button is `submit`), so the form did nothing; it now accepts `submit` and requires the
   new and confirm fields to match. The route also required an `id` URL argument the sidebar link never passes (500 error on
   opening the page); it is now optional in `src/routes/manifest.json`.
2. **No authorization by role.** Controllers only check that someone is logged in: any logged-in user can open any staff page
   (`/Umudugudu/...`, `/Akagari/...`) and the `Imibereho`, `Iterambere`, `Umutekano` pages need no login at all.
   **FIXED (Phase 2):** each section is limited to its roles (`SECTION_ROLES` in `src/routes/pages.js`), the committee
   sections need a committee or village-leader login, lists are limited to the leader's village / isibo / cell, and
   household, guest and invoice ids are checked against the caller's jurisdiction or household.
3. Output is not escaped (PHP `echo`), so text stored in the database that contains HTML is rendered as HTML (stored XSS) – kept, because
   some fields (announcement bodies, activity descriptions) deliberately contain markup. CSRF protection is disabled, as in the original.
4. Passwords were stored and compared in plain text (now bcrypt – see README). New users created by the admin forms get password `123`
   (`insertAdmin`) or the phone number (`Akagari::emeza_umuyobozi_data`), hashed.
5. Paypack API credentials were hard-coded in `application/views/pay/*.php` (they are in the original's git history). They were moved to
   `backend/.env`; consider rotating them.

## Features that fail in the original (and therefore here)
* Announcement with a PDF (`do_upload_ikira`, Umudugudu/Isibo/Akagari): `do_upload()` is called twice; the second call always fails, so the
  file is stored but nothing is saved and the page is blank. Without a file the announcement is saved.
* `Umudugudu::ongeramo_umuryango` / `Isibo::ongeramo_umuryango` (add family): INSERTs omit NOT NULL columns (`usr_isibo`, `ldr_house`) → database error.
  **Fixed in the integration audit:** the Isibo form now registers through the shared household service (village from the
  isibo, house number kept, one transaction, clear duplicate messages). The Umudugudu form has no isibo field, so it now
  sends the leader to UMS+ (`/app/households/new`) instead of failing.
* `Umudugudu::insertAdmin`: `ums_admin.adm_id` has a foreign key to `ums_village.village_code`; a 3rd admin cannot be created.
* `Umudugudu::add_akagoroba` writes a non-existent column `village_code`; `Umudugudu::do_upload` writes to a non-existent table `test`;
  `Umudugudu::read` calls a model method that does not exist; `Family::invoice` joins non-existent columns (`vlg_code`, …).
* `Mod_Umudugudu::abaturage` uses an undefined `$village_id` (always returns nothing).
* `Akagari::ibikorwaremezo` has no `$id` argument; `Welcome` loads a missing model; `Umuduguduu.php` declares class `Umudugudu` (unreachable).
* 15 controller methods load view files that do not exist (e.g. `umudugudu/ongeramo_umuyobozi`) → CodeIgniter's error page.
* `getIgiceriPayed / getIsukuPayed` overwrite the result for each leader, so only the last leader's result is shown.
