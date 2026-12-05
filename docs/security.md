# Security

How WealthCortex protects client data, what an operator must do to deploy it safely, and what it does not do.
Read it with `docs/architecture.md`. Code references are under `server/src`.

## Security model

### Sessions and sign-in (`auth.js`, `lib/sessions.js`, `config.js`, `lib/security.js`, `lib/password.js`)
- Signing in creates a row in `user_session` and returns a JWT that names it (`sid`; HS256 only, `none` and every
  other algorithm are refused). The token is accepted from the `Authorization: Bearer` header only, never from the
  URL. A token works only while its session row is not revoked, has not expired (`JWT_TTL`, default 8 hours, the
  absolute lifetime) and has been used within `SESSION_IDLE_MINUTES` (default 60; `0` switches the idle limit off).
  Every request checks this with one lookup by primary key; "last seen" is written at most once a minute.
- **Sign-out is real.** `POST /api/auth/logout` revokes the caller's session on the server; the token is dead at
  once, wherever a copy of it may be. `POST /api/auth/logout-all` ends every session of the user. A user sees
  their open sessions (device, address, when) under Security in the user menu (`GET /api/auth/sessions`) and can
  end any of them (`DELETE /api/auth/sessions/:id`; somebody else's session answers 404). An administrator sees a
  user's open sessions and can sign them out everywhere from the user's page
  (`POST /api/admin/users/:id/revoke-sessions`, audited, and recorded as the security event `sessions_revoked`).
- Every token also carries the user's `token_version`. Changing or resetting a password, deactivating a user,
  changing their roles, resetting their two-step sign-in or signing out everywhere bumps it and revokes the
  session rows: all earlier tokens stop working at once. A password change keeps the session it was made from
  (with a fresh token) and ends the others. Roles and access rules are read from the database on every request,
  so they take effect immediately.
- In production (`NODE_ENV=production`) the server refuses to start without a `JWT_SECRET` of at least 32
  characters, and never accepts the development default or a placeholder. Tokens issued before sessions existed
  carry no session and are refused: after this upgrade everybody signs in once more.
- Sign-in answers identically (same status, body and bcrypt work) for an unknown login, a wrong password, an
  inactive user and a locked user. Five wrong passwords lock a user for 15 minutes (counted atomically in the
  database). An in-memory limiter caps attempts per address and per login, and password changes per user.
- One password policy on create, reset and change: at least 10 characters (14 for administrators), at most 72
  bytes, not the login, not a common password. bcrypt cost 12 outside tests.
- Only administrators create or change users, roles and access rules. An administrator cannot reset their own
  password without the current one, deactivate themselves, or remove the last active administrator.

### Two-step sign-in (`lib/totp.js`, `lib/mfa.js`)
- A time-based code from an authenticator app (RFC 6238: HMAC-SHA-1, 6 digits, 30-second steps), implemented with
  Node's `crypto` and checked against the RFC's test vectors. The current code and one step either side are
  accepted (clock drift). The step of the last accepted code is stored, and nothing at or before it is taken
  again, so a code that was watched being typed cannot be replayed.
- **Setting up** (Security in the user menu): the user confirms their password, scans a QR code (drawn in the
  browser by `web/src/lib/qr.js`; the secret never goes to a third party) or types the key, and proves the app
  has it by entering a code. Only then does it take effect. Ten single-use recovery codes (80 random bits each)
  are shown once; the user must tick that they have saved them. Other sessions of the user end.
- **Signing in** becomes two steps: the password (or single sign-on) answers with a short-lived challenge (5
  minutes, good for nothing else) instead of a session; `POST /api/auth/mfa/verify` with a code, or a recovery
  code, gives the session. Wrong codes are rate limited per address and per user and count towards the same
  lockout as wrong passwords (`login_locked`); they are recorded as `mfa_failed`.
- **Storage**: the secret is encrypted with the data key (below). Recovery codes are stored as SHA-256 hashes and
  marked used in the statement that accepts them. Neither is ever returned by a read route or written to the
  audit log.
- **Changing it**: new recovery codes and turning it off both need the password and a current code (or a recovery
  code). A user who signs in only through single sign-on has no password; for them the code alone is asked.
- **Requiring it**: the parameter `mfa_required_roles` (Security; a comma-separated list of roles, `*` for
  everyone; only an administrator can change it, and the change is audited) names the roles that must use it.
  A user in such a role who has not set it up gets a session that reaches nothing but the set-up routes (every
  other route answers `403 mfa_setup_required`), and the web app shows the set-up screen in place of the
  application. Such a user cannot turn it off. **The default is empty, so that the seeded demo users and a fresh
  development database can sign in with a password alone: in production set it to `admin` at least**, and set
  up your own second step first.
- **A lost phone**: an administrator resets the user's two-step sign-in from the user's page
  (`POST /api/admin/users/:id/mfa/reset`): secret and recovery codes are deleted, the user is signed out
  everywhere, the action is in the audit log (`reset_mfa`) and the security events (`mfa_reset`). Nobody can reset
  their own this way. The last administrator who loses phone and recovery codes needs another administrator, or
  a new one created with `npm run admin:create -w server -- --additional`; keep the recovery codes.

### Single sign-on (`lib/oidc.js`), off unless configured
- OpenID Connect authorization-code flow with PKCE (S256), `state` and `nonce`. It is switched on by
  `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_REDIRECT_URI` (plus `OIDC_CLIENT_SECRET` for a confidential client);
  the sign-in page shows the button only when `GET /api/auth/config` says it is set up.
- The provider's endpoints come from `<issuer>/.well-known/openid-configuration`, which must name the configured
  issuer. The ID token's signature is verified against the provider's published keys (JWKS; RSA and EC
  algorithms only, never `none` or a shared-secret algorithm), then issuer, audience (this client), expiry,
  `azp` and the `nonce` of this attempt. Keys are cached and fetched again, at most once a minute, when a token
  names a key that is not known. In production every provider address must be `https://`.
- **Nobody is created by signing in.** The ID token must carry an email address the provider marks as verified,
  and exactly one active user must have that address (compared without case); anything else is refused with a
  reason the sign-in page puts in plain words, and recorded as `sso_failed`. `OIDC_ALLOWED_DOMAINS` narrows it
  further to the firm's domains. Give a user an email address on their user page to let them in this way.
- **No token in any URL.** The provider's code is single-use and bound to the PKCE verifier (kept encrypted on
  the server). The server then sends the browser to the sign-in page with a one-time code in the URL *fragment*
  (not sent to servers, removed from the address at once), which the page exchanges by `POST` together with a
  key that only the browser tab that started the attempt holds. The one-time code lives one minute, works once,
  and is useless in any other browser: a link carrying someone else's code cannot sign a victim into the wrong
  account. Only hashes of the state, the browser key and the one-time code are stored.
- **Second step**: a user with two-step sign-in is still asked for their code after single sign-on, and a role
  that requires it must still set it up, unless `OIDC_MFA_AT_PROVIDER=true` says the provider enforces a second
  step itself.
- **Passwords alongside it**: with the parameter `sso_password_sign_in` set to `false` (Security; default
  `true`), users who are not administrators can no longer sign in with a password; administrators always can, so
  that an outage of the provider does not lock the firm out. The setting does nothing while single sign-on is
  not configured.

### Roles
`admin`, `operations`, `checker`, `fund_manager`, `dealer`, `relationship_manager`, `compliance`, `viewer`.
Reads need a session; every state-changing route names its roles with `requireRole(...)` as route middleware.
`test/routes.security.test.js` walks all routes (about 640) and fails if a POST/PUT/DELETE has no role guard or
answers anything but 403 to a viewer; the short list of open POSTs (previews that store nothing) is in that file.
Print the table with `node src/lib/routeTable.js` (from `server/`, with `PGDATABASE` set).

### Per-client isolation (`lib/coverage.js`, `lib/access.js`, `lib/crud.js`)
- A user with rows in `user_scope` is *restricted* to the accounts, owners and family groups those rules cover.
  A user without rules, or with a `firm` rule, sees everything. A rule that matches nothing grants nothing.
- `visibility(db, user)` is the single source of truth. CRUD resources apply it automatically (list, lookup, get,
  update, delete, approve; a restricted user cannot create a record for, or move a record to, another client).
  A resource is scoped when it is the account/owner/family-group table or has an `account_id` / `owner_id` /
  `family_group_id` field; others declare `scope` or `scope: false` (reference data).
- Module routes use `assertAccountVisible` / `assertAccountsVisible` (404, the same answer as "does not exist"),
  and `requireUnrestricted` (403) for firm-wide work: day-end processing, imports, reconciliation runs,
  regulatory filings, corporate-action application, model maintenance, the audit log and job list.
- Records that span clients (fee runs, order blocks, rebalance runs, funds, stored reports) are visible to a
  restricted user only when every account in them is inside their coverage.

### Maker-checker
New and edited records of maker-checker resources are `pending` until a `checker` (or admin) approves them.
Nobody who created or edited the record since its last approval may approve or reject it, whatever roles they
hold; the makers are read from the audit log. The same rule is applied by the bespoke flows (fee runs and
templates, models, import batches, NAV publishing, regulatory review, order overrides). The `allow_self_approval`
parameter switches the rule off; only an administrator can change it and the change is audited. Leave it `false`.

### Second approver for money-moving corrections (`lib/secondApproval.js`, table `action_request`)
Five actions that undo or move money cannot be done by one person:

| Action | Asked for by | Kind |
| --- | --- | --- |
| Issue a fee credit note | operations | `fee_credit_note` |
| Cancel a posted fee run (a draft or approved run is cancelled at once: nothing was posted) | operations | `fee_run_cancel` |
| Supersede a published NAV | checker, fund_manager | `nav_supersede` |
| Delete a posted import batch (an unposted batch is discarded at once) | operations | `import_batch_delete` |
| Pay a declared fund distribution | operations | `distribution_pay` |

- The action's own route records a request with a mandatory reason and answers `202` with it; nothing else changes.
  A different user with the `checker` role (or an administrator) approves or rejects it under
  `POST /api/action-requests/:id/approve|reject`. The action runs on approval, inside the same database transaction
  as the approval, as the approver. The person who asked can withdraw the request, and can never approve or reject
  it: the server compares the session user with the recorded `requested_by`, whatever roles that user holds, and a
  check constraint on the table refuses a row decided by its requester. `allow_self_approval` does not apply here.
- One open request per action and object (a unique index); a second one is a 409. Requests show on the object's
  page ("Waiting for approval", with who asked, when and why) and in the approvals inbox.
- If the object has changed so that the action is no longer possible when it is approved (the invoice was credited
  in full, the distribution was cancelled, a row can no longer be undone), nothing is done, the approver gets the
  action's own 409 or 422 with an explanation, and the request is closed as `stale`.
- Per-client isolation: a request is visible, and can be decided, only by a user whose coverage holds every account
  of the object (the invoice's account, every account billed in the fee run, the fund account and every investor
  of the fund). Requests about import batches span the firm and are never shown to a user limited to some clients.
  Outside coverage a request answers 404.
- Every step is in `audit_log` under the entity `action_request` (`request`, `approve`, `reject`, `withdraw`,
  `stale`), next to the action's own entry.
- The parameter `second_approval_required` (General, boolean, default `true`) is the firm setting. Only an
  administrator can change a parameter and the change is audited. When it is `false` the five routes act at once,
  as they did before this control existed. Leave it `true`; there is no per-user or per-request way around it.
- The service functions (`issueCreditNote`, `cancelFeeRun`, `supersedeNav`, `deleteBatch`, `payDistribution`) do the
  work and do not ask for a second approver themselves; the control is in the routes. Server code that calls them
  directly (a new job, a new route) must go through `submitAction` instead.

### Audit trail
- `audit_log` records create/update/delete/approve/reject and the financial actions (postings, reversals, fee
  runs, imports, NAV, corporate actions, document downloads) with the acting user. Password hashes and file bytes
  are dropped and identifiers masked before a row is written.
- `security_event` records failed sign-ins, lockouts, rate limits and refused actions (403) with user, address,
  method and path, and what happens to the way people sign in: `mfa_failed`, `mfa_enabled`, `mfa_disabled`,
  `mfa_recovery_used`, `mfa_reset`, `sessions_revoked`, `sso_failed`. Read both at `GET /api/admin/audit-log` and
  `GET /api/admin/security-events` (admin, compliance).
- Both tables are append-only: there is no route that changes them and a database trigger refuses `UPDATE` and
  `DELETE`. (`TRUNCATE` and dropping the trigger remain possible for the table owner: see the database role below.)

### Data protection
- Tax ids, bank account numbers, demat ids and KYC references are masked to their last four characters in every
  list and lookup, and on single-record routes for users who cannot edit the record. Dates of birth are shown
  only to users who can edit. Masked columns cannot be searched partially or sorted on.
- The same fields are **encrypted in the database** (next section).

### Encryption of sensitive fields (`lib/datakey.js`, `lib/sensitive.js`, `db.js`, `lib/crud.js`)
- **What**: `owner.tax_id`, `account_holder.tax_id`, `account.kyc_ref`, `account_bank.account_no`,
  `account_custody.client_id` (every text field marked `sensitive: true` in a resource: the list is
  `ENCRYPTED_COLUMNS` in `lib/sensitive.js`, and a resource with a sensitive text field that is not on it refuses
  to register), and the two-step sign-in secrets.
- **How**: AES-256-GCM in the application, with a random 96-bit nonce per value. The stored text is
  `enc:v1:<key id>:<nonce>:<ciphertext and tag>`. The column the value belongs to is authenticated with it, so a
  ciphertext copied into another column, or altered, does not decrypt. The key comes from `WC_DATA_KEY` (32
  random bytes in base64); two working keys are derived from it (HKDF-SHA-256), one for encryption and one for
  the index below. A database dump, a backup or a read-only SQL account therefore shows ciphertext only.
- **Where it happens**: `insert()` and `update()` in `db.js` encrypt on the way in and hand back a readable row,
  so every write through them is covered (CRUD screens, master-data imports, the seeder). The CRUD engine
  decrypts what it reads; the hand-written queries that read these columns (`modules/clients/accounts.js`,
  `modules/imports/lookups.js`, `modules/imports/templates/masters.js`) call `revealRow`. Masking, the
  full-value rule for people who edit, and the masked audit log work on the decrypted value exactly as before.
  New SQL that selects one of these columns must pass the row through `revealRow(table, row)`; new SQL that
  writes one must go through `insert()`/`update()` or `protectRow(table, data)`.
- **Searching**: beside each column is `<column>_bidx`, a keyed hash (HMAC-SHA-256 under the derived index key)
  of the value in upper case without surrounding spaces. Search boxes, list filters and import matching compare
  against it, so **a search finds a tax id or an account number only when the whole value is typed** (any
  case); there is no "contains" or "starts with" on these fields, and no sorting by them. To make a value
  unique, put a unique index on its `_bidx` column. The index reveals which rows of one column hold the same
  value and nothing else; it differs per column and per key.
- **Existing data**: values stored before encryption was switched on keep working (they are read, masked,
  searched and matched as text) until `npm run db:encrypt -w server` encrypts them. The command is safe to run
  more than once and while the server is up; `-- --dry-run` only counts. Run it once after this upgrade, and
  after seeding demo data on a database that was seeded by an older version.
- **The key** is required in production: the server (and the command above) refuse to start without a
  `WC_DATA_KEY` that is 32 random bytes, and never accept the development key. Development and tests fall back
  to a fixed, public development key with a loud warning at start.
  - Generate: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.
  - Keep it in a secrets manager, not in the repository and **not with the database backups**: a backup plus
    the key is everything; a backup without it has no readable tax ids or account numbers.
  - **Losing the key loses those fields for good**, in the live database and in every backup. There is no
    recovery: the values would have to be collected again. Losing it also breaks everybody's two-step sign-in
    (empty `user_mfa` and `user_recovery_code` in SQL, then users enrol again). Store a second copy somewhere
    separate, and test that a restore works with the stored key.
  - One key per installation. A copy of production restored elsewhere (a test system) needs the same key; a
    test system is better filled with the demo seeder than with a copy of production.
- **Rotating the data key** (yearly, or at once if it may have leaked):
  1. Generate a new key. Set `WC_DATA_KEY` to the new key and `WC_DATA_KEYS_OLD` to the old one (comma-separated
     if there are several). Restart the server: new values are written under the new key, old values are still
     read, and searches look under both.
  2. Run `npm run db:encrypt -w server`. It re-encrypts every value under the new key and rebuilds the index;
     its report says how many values were "moved to the current key".
  3. Run it again: it must report nothing left to move. Then remove `WC_DATA_KEYS_OLD` and restart. Keep the
     old key for as long as you keep backups taken while it was in use.
  The key id inside each stored value is how the right key is found; a value whose key is not configured fails
  loudly (the request answers 500 and the log names the missing key id) rather than showing something wrong.
- Uploads (account documents, import files) are size- and count-limited, checked by content (not by name or
  claimed type), and always served as `attachment` with `nosniff` and a content type from a fixed list.
- CSV and XLSX exports neutralise cells that a spreadsheet would run as a formula (`lib/safeCell.js`).
- API responses carry `Cache-Control: no-store`, `X-Content-Type-Options`, `X-Frame-Options: DENY`, a
  deny-all `Content-Security-Policy`, `Referrer-Policy: no-referrer`, and HSTS in production. CORS is closed unless
  `CORS_ORIGINS` lists an origin. Error responses never include stack traces or PostgreSQL message details.

### Feed files and outbound downloads (`modules/feeds`)

- Feed uploads (exchange, AMFI and registrar files) follow the import rules: role guard before the body is read,
  firm-wide users only, one file of at most 25 MB, a zip limited to one entry and 64 MB inflated. A registrar
  file's bytes are kept only until the run is committed or discarded; PAN and bank columns are never read.
- The server makes outbound requests only if the firm switches `feeds_auto_download` on and an administrator
  enables a source. Addresses must be https on a named public host (no IP literals, local names or credentials)
  and redirects are not followed. A public name that resolves to a private address is not detected: restrict
  egress at the network where that matters. Details in `modules/feeds/README.md`.

## Deployment checklist

[deploy.md](deploy.md) is the step-by-step guide (Docker image, `docker-compose.prod.yml`, backups, upgrades); the
production stack it describes satisfies items 1 to 4 below as shipped. With `WEB_DIST` set the API serves the web
app itself and sends the policy of item 3.

1. **Environment** (see `.env.example`): `NODE_ENV=production`; a random `JWT_SECRET` (48 bytes or more); a
   random `WC_DATA_KEY` (32 bytes, base64) with a copy kept apart from the backups;
   `CORS_ORIGINS` only if the web app is on another origin; `TRUST_PROXY=1` behind one reverse proxy;
   `HOST=127.0.0.1` (or a private interface) so the API is reachable only through the proxy.
2. **TLS**: terminate TLS at a reverse proxy; redirect HTTP to HTTPS; the API sends HSTS in production. Do not
   expose port 4000 or PostgreSQL to the internet. Make the proxy drop `?token=` style parameters from access logs
   if you log query strings (the API no longer accepts tokens there).
3. **Web app**: serve the built `web/dist` from the same origin as `/api`, with a Content-Security-Policy such as
   `default-src 'self'; script-src 'self'; style-src
   'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none';
   form-action 'self'; object-src 'none'`, plus `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
4. **Database role**: run migrations (`npm run db:setup`) as the schema owner, and run the API as a separate role
   with only `SELECT, INSERT, UPDATE, DELETE` on the tables and `USAGE` on sequences — and only `SELECT, INSERT`
   on `audit_log` and `security_event`. Then the append-only trigger cannot be removed by the application role.
   `npm run db:prepare -w server` does both as the owner: it migrates, then creates or updates the role named by
   `WC_APP_DB_USER` with exactly those rights (and read-only on `schema_migrations`). In production `server.js`
   does not migrate: it checks that the database matches its build and refuses to start while migrations are
   pending (`MIGRATE_ON_START=true` restores migrate-at-start for development-style installs).
   Require TLS and password (scram) authentication for database connections; consider `PG_STATEMENT_TIMEOUT_MS`.
5. **Encryption at rest and backups**: identifiers are encrypted by the application (see "Encryption of sensitive
   fields"); everything else is not, so still put the database on encrypted storage, encrypt backups, restrict
   who can restore them, and test a restore **with the stored `WC_DATA_KEY`**. Account documents are stored in the
   database and are part of every backup. After upgrading a database that already holds data, run
   `npm run db:encrypt -w server` once.
6. **Demo data**: never seed a production database. The seeder refuses under `NODE_ENV=production` unless
   `--allow-production` is passed and `SEED_PASSWORD` is a strong password of your own. If you seeded a server that
   later holds real data, deactivate or re-password every demo user (`admin`, `ops`, `checker`, `fm`, `rm`,
   `compliance`, `compliance2`, `viewer`). `docker-compose.yml` is for development only (well-known database password).
7. **First administrator**: create it deliberately with `npm run admin:create -w server` (the password is typed at
   a prompt, piped or taken from `WC_ADMIN_PASSWORD`, never a command-line argument), give every person their own login, give restricted staff
   (relationship managers, advisors) access rules, keep `allow_self_approval` off and `second_approval_required` on,
   and make sure at least two people hold the `checker` or `admin` role (one person cannot approve their own request).
8. **Two-step sign-in**: set up your own (Security in the user menu) and keep the recovery codes; then set the
   parameter `mfa_required_roles` to `admin` at least (it is empty by default). Consider every role that can
   change data. Set `SESSION_IDLE_MINUTES` to what your policy asks for.
9. **Single sign-on** (optional): register WealthCortex with your identity provider as a web application using
   the authorization-code flow, with the redirect address `https://<your host>/api/auth/sso/callback` and the
   scopes `openid email profile`. Set `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`,
   `OIDC_REDIRECT_URI` (that same address) and `OIDC_ALLOWED_DOMAINS`, and restart. Give each user the email
   address the provider knows them by. Sign in once that way yourself before setting `sso_password_sign_in` to
   `false`. Set `OIDC_MFA_AT_PROVIDER=true` only if the provider enforces a second step for every user.
10. **Monitoring**: watch `security_event` for `login_failed`, `login_locked`, `rate_limited`,
   `permission_denied`, `mfa_failed`, `mfa_reset`, `sessions_revoked` and `sso_failed`; ship server logs somewhere
   they cannot be edited; run `npm audit --omit=dev` regularly.

## Known limitations

- **Parallel-run workspaces.** A parallel run (Operations > Parallel run) loads a whole book exported from another
  system. The book is built in a schema of its own (`prw_<id>`), reached only through a transaction whose
  `search_path` is that schema, so it cannot mix with live accounts; see
  `server/src/modules/parallel-run/README.md`. The routes are for firm-wide users in the admin, operations,
  checker and compliance roles only. The rows of the files loaded are kept in clear text in
  `parallel_run_file.records` and in the workspace until the run is deleted, and field encryption does not apply
  inside a workspace: load exports that have been through `npm run anonymise` (`docs/anonymising-exports.md`).
  The database user must be allowed to create schemas.

- **What field encryption does not cover.** Only the identifier columns listed above are encrypted. Still in clear
  text in PostgreSQL: names, addresses, email addresses and phone numbers; dates of birth (hidden by the API but
  stored as dates); account documents (`account_document.content`); and **the rows of uploaded import files**
  (`import_row.raw` / `parsed`, and the "before" copy kept so that a batch can be undone), which hold whatever
  identifiers the file had until the batch is deleted. Rely on disk and backup encryption and a least-privilege
  database role for those. Encryption protects against someone who reads the database or a backup; it does not
  protect against someone who controls the running application, which holds the key.
- **Encrypted fields are found only by their whole value**, and equal values in one column have equal index
  entries (see "Searching" above). During a key rotation, between restarting with the new key and the end of
  `db:encrypt`, a unique index on a `_bidx` column would not see a duplicate of a value still stored under the
  old key; run the command straight after the restart.
- **Two-step sign-in is TOTP only.** No passkeys or hardware keys, no push approval. A code can still be phished
  in real time by a look-alike site; single sign-on with a phishing-resistant method at the provider is the
  stronger choice where it is available. It is optional until `mfa_required_roles` is set.
- **Single sign-on** matches users by verified email address only (there is no stored link to the provider's
  subject id, and no provisioning or de-provisioning: deactivate a leaver in WealthCortex as well, or their
  password still works unless `sso_password_sign_in` is `false`). There is no single log-out: signing out of
  WealthCortex does not sign the user out of the provider, and the reverse. Provider discovery and keys are
  cached per process. It is tested against a mock provider in the test suite; try your own provider on a test
  system first.
- **No password history or expiry.**
- **Tokens are bearer tokens kept by the web app in memory and `sessionStorage` (per tab).** Any script injection in the web app could
  read them. The web app has no `dangerouslySetInnerHTML`; keep it that way and deploy the CSP above.
  There is no refresh token: a session ends after `JWT_TTL` at the latest, sooner when idle, signed out or revoked.
  The list of signed-in devices shows the browser's own description of itself and the address the server saw.
- **Rate limits and the report scheduler are in-process.** With several API processes each counts on its own;
  put a limiter in the reverse proxy as well. Account lockout is in the database and is shared, and so are
  sessions, the used-code check of two-step sign-in and single sign-on attempts.
  Lockout can be used to lock a known login out for 15 minutes at a time.
- **Restricted users and family groups**: a user who can see one account of a family group can see that group
  and its owners (names and contact details), not the sibling accounts. Records without a client reference
  (firm-level notes, complaints without an account, shared client lists) are visible to restricted users.
- **Four-eyes gap left as a design decision**: verifying one's own order needs only one authorised user. (Fee
  credit notes, cancelling a posted fee run, superseding a NAV, deleting a posted import batch and paying a
  distribution need a second approver: see above. An administrator who switches `second_approval_required` off
  reopens those five; the change is in the audit log.)
- **Long synchronous requests** (large reports, statement packs, "since inception" books) are bounded by input
  caps and, if set, `PG_STATEMENT_TIMEOUT_MS`; there is no job queue.
- **Dependencies**: `exceljs` depends on an old `uuid` (moderate advisory about a caller-supplied buffer, a code
  path exceljs does not use); the only fix offered is a breaking downgrade. XLSX uploads are size-, entry- and
  cell-capped before parsing but are still parsed in memory.
- The audit trail records what the application did. A database superuser can still alter it.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use the repository host's private vulnerability
reporting ("Report a vulnerability" under the Security tab) or contact the maintainers privately through the
channel listed on the project page. Include the affected version or commit, what an attacker can do, and the
steps to reproduce. You should get an acknowledgement within a few working days; please give the maintainers
reasonable time to release a fix before publishing details.
