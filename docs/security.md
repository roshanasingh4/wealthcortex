# Security

How WealthCortex protects client data, what an operator must do to deploy it safely, and what it does not do.
Read it with `docs/architecture.md`. Code references are under `server/src`.

## Security model

### Sessions and sign-in (`auth.js`, `config.js`, `lib/security.js`, `lib/password.js`)
- `POST /api/auth/login` returns a JWT (HS256 only; `none` and every other algorithm are refused). The token is
  accepted from the `Authorization: Bearer` header only, never from the URL. Default lifetime 8 hours (`JWT_TTL`).
- Every token carries the user's `token_version`. Changing or resetting a password, deactivating a user, changing
  their roles, or `POST /api/auth/logout` bumps it: all earlier tokens stop working at once. Roles and access rules
  are read from the database on every request, so they take effect immediately.
- In production (`NODE_ENV=production`) the server refuses to start without a `JWT_SECRET` of at least 32
  characters, and never accepts the development default or a placeholder.
- Sign-in answers identically (same status, body and bcrypt work) for an unknown login, a wrong password, an
  inactive user and a locked user. Five wrong passwords lock a user for 15 minutes (counted atomically in the
  database). An in-memory limiter caps attempts per address and per login, and password changes per user.
- One password policy on create, reset and change: at least 10 characters (14 for administrators), at most 72
  bytes, not the login, not a common password. bcrypt cost 12 outside tests.
- Only administrators create or change users, roles and access rules. An administrator cannot reset their own
  password without the current one, deactivate themselves, or remove the last active administrator.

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

### Audit trail
- `audit_log` records create/update/delete/approve/reject and the financial actions (postings, reversals, fee
  runs, imports, NAV, corporate actions, document downloads) with the acting user. Password hashes and file bytes
  are dropped and identifiers masked before a row is written.
- `security_event` records failed sign-ins, lockouts, rate limits and refused actions (403) with user, address,
  method and path. Read both at `GET /api/admin/audit-log` and `GET /api/admin/security-events` (admin, compliance).
- Both tables are append-only: there is no route that changes them and a database trigger refuses `UPDATE` and
  `DELETE`. (`TRUNCATE` and dropping the trigger remain possible for the table owner: see the database role below.)

### Data protection
- Tax ids, bank account numbers, demat ids and KYC references are masked to their last four characters in every
  list and lookup, and on single-record routes for users who cannot edit the record. Dates of birth are shown
  only to users who can edit. Masked columns cannot be searched partially or sorted on.
- Uploads (account documents, import files) are size- and count-limited, checked by content (not by name or
  claimed type), and always served as `attachment` with `nosniff` and a content type from a fixed list.
- CSV and XLSX exports neutralise cells that a spreadsheet would run as a formula (`lib/safeCell.js`).
- API responses carry `Cache-Control: no-store`, `X-Content-Type-Options`, `X-Frame-Options: DENY`, a
  deny-all `Content-Security-Policy`, `Referrer-Policy: no-referrer`, and HSTS in production. CORS is closed unless
  `CORS_ORIGINS` lists an origin. Error responses never include stack traces or PostgreSQL message details.

## Deployment checklist

1. **Environment** (see `.env.example`): `NODE_ENV=production`; a random `JWT_SECRET` (48 bytes or more);
   `CORS_ORIGINS` only if the web app is on another origin; `TRUST_PROXY=1` behind one reverse proxy;
   `HOST=127.0.0.1` (or a private interface) so the API is reachable only through the proxy.
2. **TLS**: terminate TLS at a reverse proxy; redirect HTTP to HTTPS; the API sends HSTS in production. Do not
   expose port 4000 or PostgreSQL to the internet. Make the proxy drop `?token=` style parameters from access logs
   if you log query strings (the API no longer accepts tokens there).
3. **Web app**: serve the built `web/dist` from the same origin as `/api`, with a Content-Security-Policy such as
   `default-src 'self'; script-src 'self' 'sha256-<hash of the inline theme script in index.html>'; style-src
   'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none';
   form-action 'self'; object-src 'none'`, plus `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
4. **Database role**: run migrations (`npm run db:setup`) as the schema owner, and run the API as a separate role
   with only `SELECT, INSERT, UPDATE, DELETE` on the tables and `USAGE` on sequences — and only `SELECT, INSERT`
   on `audit_log` and `security_event`. Then the append-only trigger cannot be removed by the application role.
   Note that `server.js` runs migrations at start; with a least-privilege role start it after `db:setup` has been
   run by the owner (the migration step then finds nothing to do and only needs to read `schema_migrations`).
   Require TLS and password (scram) authentication for database connections; consider `PG_STATEMENT_TIMEOUT_MS`.
5. **Encryption at rest and backups**: put the database on encrypted storage, encrypt backups, restrict who can
   restore them, and test a restore. Account documents are stored in the database and are part of every backup.
6. **Demo data**: never seed a production database. The seeder refuses under `NODE_ENV=production` unless
   `--allow-production` is passed and `SEED_PASSWORD` is a strong password of your own. If you seeded a server that
   later holds real data, deactivate or re-password every demo user (`admin`, `ops`, `checker`, `fm`, `rm`,
   `compliance`, `compliance2`, `viewer`). `docker-compose.yml` is for development only (well-known database password).
7. **First administrator**: create it deliberately, give every person their own login, give restricted staff
   (relationship managers, advisors) access rules, and keep `allow_self_approval` off.
8. **Monitoring**: watch `security_event` for `login_failed`, `login_locked`, `rate_limited` and
   `permission_denied`; ship server logs somewhere they cannot be edited; run `npm audit --omit=dev` regularly.

## Known limitations

- **No field-level encryption.** Tax ids, bank account numbers and documents are stored in clear text in
  PostgreSQL; several modules read them in SQL (search, fee invoices, regulatory files, import matching), so
  encrypting them in the application was not a small change. Rely on disk and backup encryption and a
  least-privilege database role, or add `pgcrypto`/application encryption for `account_bank.account_no`,
  `owner.tax_id`, `account_holder.tax_id` and `account_document.content` as a follow-up.
- **No multi-factor authentication, no single sign-on, no password history or expiry.** Put the application
  behind your identity provider or VPN if you need them.
- **Tokens are bearer tokens kept by the web app in `localStorage`.** Any script injection in the web app could
  read them. The web app has no `dangerouslySetInnerHTML`; keep it that way and deploy the CSP above.
  There is no refresh token: sessions end after `JWT_TTL`.
- **Rate limits and the report scheduler are in-process.** With several API processes each counts on its own;
  put a limiter in the reverse proxy as well. Account lockout is in the database and is shared.
  Lockout can be used to lock a known login out for 15 minutes at a time.
- **Restricted users and family groups**: a user who can see one account of a family group can see that group
  and its owners (names and contact details), not the sibling accounts. Records without a client reference
  (firm-level notes, complaints without an account, shared client lists) are visible to restricted users.
- **Four-eyes gaps left as design decisions**: fee credit notes and cancelling a posted fee run, superseding a
  published NAV, deleting a posted import batch (which reverses its transactions), paying a declared
  distribution, and verifying one's own order need only one authorised user.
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
