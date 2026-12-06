# Deploying and operating WealthCortex

How to run WealthCortex for a firm: one server with Docker Compose first, then the variations (your own
PostgreSQL, several firms), and how to back it up, upgrade it, roll it back and watch it. Read
[security.md](security.md) with it: the deployment checklist there says what must be true, this guide says how.

What you get:

- **One image** (`Dockerfile`): the API and the built web app, served on one origin by one unprivileged process.
- **One compose file** (`docker-compose.prod.yml`): the application, PostgreSQL 16 on a private network, and an
  optional TLS proxy that obtains its own certificate.
- **Scripts** (`scripts/`): generate the secrets, run compose, back up, restore, compare.

Everything WealthCortex stores is in PostgreSQL. Uploaded account documents, import files and generated
reports are rows in the database, not files on disk; the application container has a read-only file system and
keeps no state. So: back up the database and keep the secrets, and you can rebuild everything else.

## 1. One server with Docker Compose

You need a Linux server with Docker Engine and Docker Compose 2.24 or later, a host name that points to it
(for the certificate), and ports 80 and 443 open to your users. `openssl` is needed once, to generate secrets.

### 1.1 Get the code and generate the secrets

```bash
git clone <your copy of the repository> wealthcortex && cd wealthcortex
./scripts/init-env.sh --domain wealth.example.com
```

This writes `.env.production` (ignored by git, readable by you only) with four freshly generated secrets. It
never overwrites an existing file and never prints a secret.

| Setting | What it is | If it is lost or changed |
|---|---|---|
| `WC_DB_OWNER_PASSWORD` | Password of the database owner role (schema, migrations, backups) | Can be reset in PostgreSQL |
| `WC_APP_DB_PASSWORD` | Password of the application's database role | Change it in the file and run the migrate step: it is set again |
| `JWT_SECRET` | Signs session tokens | Changing it signs everybody out; nothing is lost |
| `WC_DATA_KEY` | Encrypts tax ids, bank account numbers and two-step sign-in secrets inside the database | **Those fields can never be read again** |

**Do this now:** copy `WC_DATA_KEY` into a password manager or secrets store that is *not* where the database
backups go. A backup without the key cannot give those fields back, and a backup stored beside the key protects
nothing. Keep a second copy of the whole `.env.production` the same way.

To generate values by hand instead (for another secrets store):

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"   # JWT_SECRET
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"      # WC_DATA_KEY (exactly 32 bytes)
```

`scripts/production.env.example` lists every setting of the stack with an explanation.

### 1.2 Build, migrate, create the first administrator, start

`./scripts/compose.sh` is `docker compose --env-file .env.production -f docker-compose.prod.yml`.

```bash
./scripts/compose.sh build                      # build the image
./scripts/compose.sh up -d --wait db            # start the database
./scripts/compose.sh run --rm migrate           # apply migrations, create and grant the application role
./scripts/compose.sh run --rm app node src/cli/create-admin.js --login asha --name "Asha Rao"
./scripts/compose.sh --profile tls up -d --wait # start the application and the TLS proxy
```

Then open `https://wealth.example.com`, sign in as the administrator, and create a login for every other
person under Administration, Users. Do not share the administrator's login.

About each step:

- **`migrate`** is a one-shot step you run yourself, for the first install and for every release. It is not
  started by `up`. It signs in as the owner role, applies pending migrations, and then makes sure the
  application role exists and holds only what the running server needs (see 1.4). Running it again is harmless.
- **The application does not migrate.** In production it checks at start that the database matches its build
  and refuses to start, with a message naming the step to run, if migrations are pending. (`MIGRATE_ON_START=true`
  restores migrate-at-start; it needs the owner role and is meant for development.)
- **`create-admin`** asks for the password at a prompt (not shown, asked twice). It never accepts a password as
  a command-line argument. For automation pipe it (`... run --rm -T app node src/cli/create-admin.js --login asha
  --name "Asha Rao" < password-file`) or set `WC_ADMIN_PASSWORD`. The administrator password policy applies
  (14 characters or more, not the login, not a common password). Once an active administrator exists the command
  refuses unless you pass `--additional`: further users are created in the app. The demo seeder
  (`npm run db:seed`) is for your own machine and refuses to run in production.
- **`--profile tls`** adds Caddy, which obtains and renews a certificate for `WC_DOMAIN`, redirects HTTP to
  HTTPS and compresses responses. Leave the profile out if you already have a TLS proxy or load balancer: point
  it at `127.0.0.1:4000` (`WC_BIND` / `WC_PORT`), keep `TRUST_PROXY=1`, make it pass `X-Forwarded-For`, and do
  not let it log query strings. The application sends its own security headers, including the
  Content-Security-Policy of the web app and HSTS; the proxy does not need to add any.

### 1.3 Check it

```bash
./scripts/compose.sh ps                                   # app and db "healthy"
curl -fsS https://wealth.example.com/api/health           # {"ok":true}  the process is up
curl -fsS https://wealth.example.com/api/ready            # {"ok":true}  database reachable, migrations applied
./scripts/compose.sh logs -f app                          # one JSON line per request
```

`/api/ready` answers 503 with `reason` `database_unreachable`, `migrations_pending` or `shutting_down`; the
detail is in the application log, never in the response.

### 1.4 What the stack does for you

- **The database is not exposed.** It has no published port and sits on a network with no route in or out
  except to the application. For maintenance: `./scripts/compose.sh exec db psql -U wc_owner wealthcortex`.
- **Two database roles.** The owner role (`WC_DB_OWNER`) owns the schema and is used only by the migrate step
  and by backups. The application signs in as `WC_APP_DB_USER`, which can read and write rows and nothing
  else: it cannot create, alter or drop anything, cannot truncate, can only *add* to the audit trail
  (`audit_log`, `security_event`) and can only read the migration record. In this stack the owner is the
  PostgreSQL bootstrap role of the bundled database, which is a superuser; only the database container and the
  migrate step ever hold its password.
- **The application container** runs as the unprivileged `node` user with a read-only file system, no Linux
  capabilities and no privilege escalation. Its port is published on `127.0.0.1` only.
- **Stopping is clean.** On `docker stop` (SIGTERM) the application reports not-ready, finishes the requests in
  flight (up to `SHUTDOWN_TIMEOUT_MS`, 25 seconds), closes its database connections and exits.
- **Restarts.** `restart: unless-stopped` brings the database, application and proxy back after a crash or a
  reboot (enable the Docker service at boot).
- **Fail-fast configuration.** With a missing or weak setting the application exits at once and lists
  everything that is wrong, one line per problem.

## 2. Backups

```bash
./scripts/backup.sh --compose        # writes backups/wealthcortex-<database>-<UTC time>.dump (+ .sha256)
```

One `pg_dump` custom-format file per run. The script reads the dump back before it calls it a backup, writes
a checksum beside it, and removes this database's backups older than `BACKUP_KEEP_DAYS` (default 14), always
keeping the newest `BACKUP_KEEP_MIN` (default 3). It exits non-zero when no usable backup was written: alert on
that. Without `--compose` it backs up any PostgreSQL named by `PGHOST`, `PGUSER`, `PGDATABASE`, ...

Encrypt backups (they hold client data). Set one of these; the first that is set wins:

| Setting | Method | To restore you need |
|---|---|---|
| `BACKUP_AGE_RECIPIENT` (or `BACKUP_AGE_RECIPIENTS_FILE`) | [age](https://age-encryption.org) public key; the server never holds the private key | `BACKUP_AGE_IDENTITY_FILE` |
| `BACKUP_GPG_RECIPIENT` | GnuPG public key | the private key in your keyring |
| `BACKUP_PASSPHRASE_FILE` | passphrase in a file (GnuPG AES-256, or OpenSSL AES-256 where gpg is missing) | the same file |

A passphrase is read only from a file, never from the command line or the environment. Public-key encryption
(age or GnuPG) is the better choice for a server: what is stored on it cannot decrypt its own backups.

Schedule it, for example nightly at 01:30 from the crontab of the account that owns the checkout:

```
30 1 * * *  cd /srv/wealthcortex && BACKUP_AGE_RECIPIENT=age1... BACKUP_DIR=/srv/backups ./scripts/backup.sh --compose >> /var/log/wealthcortex-backup.log 2>&1
```

and copy the backup folder to another machine or to object storage every night as well: a backup on the
server that failed is not a backup. A nightly dump means up to a day of work can be lost; if that is too much,
use a managed PostgreSQL with point-in-time recovery (section 5) or set up WAL archiving.

What a backup does **not** contain: `.env.production` (`JWT_SECRET`, `WC_DATA_KEY`, the database passwords)
and the TLS certificates (Caddy obtains new ones). Keep the env file as described in 1.1.

### Restoring, and testing a restore

Test a restore regularly, into a scratch database, and compare it with the source:

```bash
./scripts/restore.sh --compose --file backups/wealthcortex-wealthcortex-20260101T013000Z.dump --target wc_restore_test
diff <(./scripts/rowcounts.sh --compose wealthcortex) <(./scripts/rowcounts.sh --compose wc_restore_test) && echo identical
./scripts/compose.sh exec db psql -U wc_owner -d postgres -c 'drop database wc_restore_test'
```

(Counts differ by whatever was written to the live database after the backup was taken.)

To restore the live database after a loss:

```bash
./scripts/compose.sh stop app
./scripts/restore.sh --compose --file <backup> --target wealthcortex --replace   # asks you to type the name
./scripts/compose.sh run --rm migrate      # migrations newer than the backup, and the application role's grants
./scripts/compose.sh up -d --wait app
```

`restore.sh` verifies the checksum, decrypts on the fly (nothing decrypted is written to disk), restores in one
transaction (all or nothing), and will not touch an existing database without `--replace` and a typed
confirmation. The application must run with the `WC_DATA_KEY` the backup was written under (or have it in
`WC_DATA_KEYS_OLD`).

## 3. Upgrading

Releases only add migrations; a migration is never edited after it is released.

```bash
./scripts/backup.sh --compose                    # 1. a backup you can go back to
git pull                                         # 2. the new code (or check out the release tag)
# set WC_IMAGE in .env.production to a new tag, for example wealthcortex:2026.12.1, so the old image is kept
./scripts/compose.sh build                       # 3. build the new image
./scripts/compose.sh run --rm migrate            # 4. apply its migrations
./scripts/compose.sh up -d --wait app            # 5. replace the application container
curl -fsS https://wealth.example.com/api/ready   # 6. check
```

Between steps 4 and 5 the old application keeps running against the migrated database for a moment; migrations
are written to add, not to remove, so that this is safe. With one application container there is a pause of a
few seconds at step 5 while the old one finishes its requests and the new one starts; the proxy answers 502/503
during it. Read the release notes before step 4: a release that needs more (for example
`./scripts/compose.sh run --rm app node src/cli/encrypt-data.js` after field encryption was introduced, see
security.md) says so.

### Rolling back

- **The new version misbehaves, the data is fine.** Set `WC_IMAGE` back to the previous tag and run
  `./scripts/compose.sh up -d --wait app`. The database stays migrated: migrations are additive, so the previous
  version normally runs against it, and it logs a warning at start that the database has migrations it does not
  know. There are no "down" migrations.
- **The previous version does not work with the migrated database, or the data was damaged.** Stop the
  application, restore the backup from step 1 (section 2), start the previous image. Everything entered after
  that backup is lost, which is why step 1 comes immediately before the upgrade and why upgrades belong outside
  working hours.

Keep the previous image until the new one has run for a few days (`docker image ls wealthcortex`).

### Rotating secrets

- `JWT_SECRET`: change it and restart the application. Everybody signs in again.
- `WC_APP_DB_PASSWORD`: change it, run the migrate step (it sets the role's password), restart the application.
- `WC_DATA_KEY`: put the new key in `WC_DATA_KEY` and the old one in `WC_DATA_KEYS_OLD`, restart, run
  `./scripts/compose.sh run --rm app node src/cli/encrypt-data.js`, then remove the old key and restart. Keep
  the old key for as long as any backup written under it may be restored. Details in security.md.

## 4. Running without Docker

The same steps with Node.js 20 or later and your own process manager (systemd, for example):

```bash
npm ci && npm run build -w web
# as the database OWNER role (PGUSER / PGPASSWORD), with WC_APP_DB_USER / WC_APP_DB_PASSWORD set:
npm run db:prepare -w server
# as the APPLICATION role, with NODE_ENV=production, JWT_SECRET, WC_DATA_KEY, TRUST_PROXY=1,
# HOST=127.0.0.1 and WEB_DIST=/absolute/path/to/web/dist:
npm run admin:create -w server -- --login asha --name "Asha Rao"
node server/src/server.js
```

The server does not read `.env` files by itself: export the settings, use your process manager's environment
file, or `node --env-file=...`. `.env.example` lists every setting. Put a TLS proxy in front. Without
`WEB_DIST` the server serves only `/api`, and the proxy must serve `web/dist` from the same origin with the
headers given in security.md.

## 5. A managed PostgreSQL

Remove the `db` service and the two `depends_on: db` entries from your copy of the compose file and point the application at the managed
database: `PGHOST`, `PGPORT`, `PGDATABASE` for the `app` and `migrate` services, plus `PGSSLMODE=verify-full`
(and `NODE_EXTRA_CA_CERTS` with the provider's certificate authority if it is not a public one). The `backend`
network is `internal` (no route out): remove that line so the application can reach a database outside Docker.

- PostgreSQL 14 or later; 16 is what the tests and the bundled stack use.
- Create the database and an owner role for it with the provider's tools. The owner needs to own the database
  and to be allowed to create roles; it does not need to be a superuser. Run the migrate step as that role. If
  the provider does not let it create roles, create the application role yourself and run the step without
  `WC_APP_DB_PASSWORD`: it then only grants.
- Use the provider's automated backups and point-in-time recovery, and still take `scripts/backup.sh` dumps
  (without `--compose`, with `PG*` set) before every upgrade: a dump can be restored anywhere.
- Turn on encryption at rest and require TLS for connections.
- If the provider logs statements, note that the migrate step sets the application role's password with an
  `ALTER ROLE` statement.

## 6. Several firms

One database holds one firm. The data model has a single firm record and nothing in it separates the clients,
users or ledgers of two firms, so **one database per firm is the only supported isolation**, and each firm gets
its own application instance:

- its own database (its own PostgreSQL, or its own database and its own pair of roles on a shared server),
- its own `JWT_SECRET` and its own `WC_DATA_KEY` (a session or a backup of one firm is then useless for another),
- its own host name, env file and backups.

With Docker Compose that is one checkout-independent project per firm from the same image:

```bash
WC_ENV_FILE=/srv/firms/alpha.env COMPOSE_PROJECT_NAME=wc-alpha ./scripts/compose.sh up -d
WC_ENV_FILE=/srv/firms/beta.env  COMPOSE_PROJECT_NAME=wc-beta  ./scripts/compose.sh up -d
```

with a different `WC_PORT` in each env file and one TLS proxy in front that routes by host name (the bundled
`tls` profile serves one firm; for several use one proxy of your own). Volumes, networks and containers are
named after the project, so the firms share nothing but the image. Upgrade firm by firm.

Within one firm, users can be limited to their own clients with access rules; that is access control inside a
firm, not separation between firms (security.md, "Per-client isolation").

## 7. Sizing

[performance.md](performance.md) has the measurements, how they were made and how to repeat them on your own
hardware. Measured on one 18-core machine with PostgreSQL 16 at its default settings on the same machine:

| Firm | Database | Busy screens, one user | Whole-firm screens | One business day of daily processing |
|---|---:|---:|---:|---:|
| 500 accounts, 3 years of history | 1.3 GB | under 60 ms | 0.1 to 0.5 s; returns of every account 1.4 s | 2.7 s |
| 2,000 accounts, 4 years | 7 GB | under 120 ms | 0.3 to 2 s; returns of every account 5.8 s | 12.4 s |
| 10,000 accounts, 5 years | 48 GB | under 250 ms | 2 to 7 s; returns of every account 31 s | 103 s |

Starting points (**extrapolated** from those figures, not measured on such servers): for up to 2,000 accounts an
application server with 2 vCPU and 4 GB and a database with 4 vCPU, 16 GB and 60 GB of SSD; for 10,000 accounts
4 vCPU and 6 GB for the application and 8 vCPU, 32 to 64 GB and 250 GB of SSD for the database. Plan about 1 MB of
database per account per year of history, three times that for the write-ahead log and a backup. The PostgreSQL
settings to start from are in performance.md, "Sizing".

Things that hold whatever the size:

- The application is one Node.js process and uses one CPU core for request handling; large reports and day-end
  processing run in the same process, so a firm-wide fee run or a whole-firm return calculation slows everybody
  else while it runs: schedule them out of hours. It holds at most `PG_POOL_MAX` database connections (default 20);
  pool size and timeouts are set in the environment (`.env.example`, "Database").
- Uploads, imports and generated reports are held in memory while they are processed and are stored in the
  database, so database storage grows with documents and stored reports as well as with transactions. PDF and
  spreadsheet reports are limited to 20,000 and 100,000 rows; larger ones are downloaded as CSV.
- Sign-in rate limits and the report scheduler live inside the process. Run **one application container per
  firm**; several behind a load balancer would each count rate limits separately and each run the schedules.
- Give the database fast storage and plan disk for the data, the write-ahead log and at least one backup.

## 8. Monitoring

| Watch | How | Act when |
|---|---|---|
| The service answers | `GET /api/ready` from outside, every minute | not 200 for more than two checks |
| The process is alive | `GET /api/health`, container health in `./scripts/compose.sh ps` | unhealthy or restarting |
| Errors | application log lines with `"level":"error"` | any; the `req_id` ties a line to a request |
| Slow requests | `ms` in the request lines | well above your normal |
| Sign-in attacks | `security_event` rows (`login_failed`, `login_locked`, `rate_limited`, `permission_denied`), shown under Administration | bursts |
| Backups | exit status of `scripts/backup.sh`, age of the newest file | failed, or older than a day |
| Disk | database volume and backup folder | above 80 % |
| Certificate | expiry of the TLS certificate (Caddy renews by itself) | under 14 days |
| Dependencies | `npm audit --omit=dev` (CI runs it on every change) | high or critical |

Every response carries `X-Request-Id`; the same id is on the request's log line (`req_id`) and on anything
logged while it was handled. Ask users to quote it when they report a problem. A proxy may send its own
`X-Request-Id` (8 to 64 letters, digits, `.`, `_`, `-`) and it is kept.

### Logs

In production the application writes one JSON object per line to standard output: `time`, `level`, `msg`, and
for requests `method`, `path`, `status`, `ms`, `bytes`, `ip`, `user_id`, `req_id`. Request bodies, headers and
query strings are never logged; passwords, tokens and keys are removed, and client identifiers masked, from
anything that is. Successful health and readiness probes are not logged.

Retention: the compose file keeps 200 MB of application log on the server (10 files of 20 MB) and rotates
them. That is a buffer, not an archive. Ship the logs to storage the application server cannot alter (a log
collector reading the Docker json-file logs, or a `logging:` driver of your choice) and keep them for as long
as your regulator and your own policy require; logs contain user ids and client addresses, so treat them as
personal data. The audit trail and the security events are in the database and are kept and backed up with it.

## 9. Continuous integration

`.github/workflows/ci.yml` runs on every push to `main` and every pull request: server tests against a
PostgreSQL 16 service container, web tests, the web build, `npm audit --omit=dev --audit-level=high`, and a
build of the Docker image (checked to run as an unprivileged user and to refuse an incomplete configuration).
It has read-only permissions, uses no secrets and publishes nothing.

## Settings added for deployment

| Setting | Default | Meaning |
|---|---|---|
| `WEB_DIST` | unset (set in the image) | Absolute path of the built web app; when set the API serves it on the same origin |
| `MIGRATE_ON_START` | `false` in production, `true` otherwise | Apply migrations when the server starts |
| `WC_APP_DB_USER`, `WC_APP_DB_PASSWORD` | unset | For `db:prepare` only: the application role to create and grant |
| `SHUTDOWN_TIMEOUT_MS` | `25000` | How long SIGTERM waits for requests in flight |
| `LOG_FORMAT`, `LOG_LEVEL`, `LOG_REQUESTS` | `json`, `info`, `true` in production | Logging |
| `WC_ADMIN_LOGIN`, `WC_ADMIN_NAME`, `WC_ADMIN_EMAIL`, `WC_ADMIN_PASSWORD` | unset | For `admin:create` only |
| `PGSSLMODE`, `NODE_EXTRA_CA_CERTS` | unset | TLS to the database |
