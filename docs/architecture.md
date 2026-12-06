# Architecture and conventions

Everyone working on this codebase follows this document. If code and this document
disagree, fix one of them in the same change.

## Layout

```
server/                 Node (ESM, plain JavaScript), Express, PostgreSQL via `pg`
  migrations/           NNN_name.sql, applied in filename order, never edited once merged
  src/
    app.js              builds the Express app, auto-loads every module
    db.js               pool, query(), withTx()
    http.js             HttpError, asyncHandler, validate()
    auth.js             login, requireAuth, requireRole
    lib/                shared helpers (crud, coverage, money, dates, audit, approvals)
    modules/<name>/     one folder per module: index.js, service files, *.test.js
  test/helpers.js       test database setup, factories, authenticated client
web/                    Vite + React (plain JavaScript/JSX)
  src/
    ui/                 design system components and styles
    lib/                api client, auth, formatting, coverage context
    modules/<name>/     one folder per module: index.jsx plus pages
docs/                   spec, data model, this file
```

A module owns its own folder on both sides. Do not edit another module's files; if you
need something from it, import its exported service function.

## Server modules

`server/src/modules/<name>/index.js` default-exports:

```js
export default {
  name: 'fees',
  resources: [ /* optional crud resource definitions, see below */ ],
  register(router, ctx) { /* add routes to the Express router mounted at /api */ },
};
```

`app.js` discovers modules by reading the `modules` directory. No central list to edit.

### Database rules
- Use `query(sql, params)` or, for anything that writes more than one row,
  `withTx(async (tx) => { ... })` and pass `tx` down. Service functions take the
  client as their first argument so they compose inside one transaction.
- `numeric` columns come back as strings and `date` columns as `'YYYY-MM-DD'` strings.
  Do arithmetic with `decimal.js` through `lib/money.js`. Never use JS floats for money.
- Every table has `id bigint generated always as identity primary key`,
  `created_at`, `created_by`, `updated_at`, `updated_by`.
- New tables go in a new migration file. Number ranges: 001-009 foundation,
  010-019 corporate actions and processing, 020-029 fees, 030-039 imports and
  reconciliation, 040-049 models, orders and constraints, 050-059 alerts, dashboard and
  admin, 060-069 performance and reports, 070-079 fund features, 080-084 integration, 085-089 security,
  090 second approver, 092 field encryption, 093-094 sessions, two-step sign-in and single sign-on,
  095-096 feeds, 097-098 regulatory formats, 099 parallel run, 100 performance-fee mark per unit and
  holding-period classes, 101-102 performance indexes, 103-111 feature depth across modules
  (transactions, masters, corporate actions, fees and funds, composites, reconciliation, alerts and tasks,
  operations), 112 fund expenses and scheduled pack retries, 113 rebalance gain estimates, 114 parameter changes with a
  second approver. The file names in `server/migrations` are the record;
  take the next free number.
- Financial rows are never deleted. Reverse them with a linked row.

### HTTP conventions
- All routes are under `/api`. JSON in, JSON out. Bearer token auth
  (`Authorization: Bearer <token>`), obtained from `POST /api/auth/login`
  with `{ login, password }` → `{ token, user }`. `GET /api/auth/me` returns the user.
- Errors: `{ "error": { "code": "validation", "message": "...", "details": [{ "path": "name", "message": "Required" }] } }`
  with status 400 (bad input), 401, 403, 404, 409 (conflict), 422 (business rule).
  Throw `new HttpError(status, code, message, details)`.
- Lists: `GET /api/<resource>?q=&page=1&pageSize=50&sort=name&dir=asc&<field>=<value>`
  → `{ rows, total, page, pageSize }`. Add `lookup=1` to get `[{ id, label }]` for pickers.
  Anything a screen asks for must stay bounded at a 10,000-account firm: lists page, pickers search on the server,
  and work over many accounts reads them in batches, groups rows with a `Map` rather than filtering per account,
  and never reads a list page by page (docs/performance.md). `test/perf-guard.test.js` counts statements to keep
  it that way.
- Single: `GET /api/<resource>/:id`. Create: `POST` → 201 with the row. Update: `PUT /:id`.
  Delete: `DELETE /:id` → 204.
- Dates are `'YYYY-MM-DD'`. Decimals are strings. Field names are `snake_case` everywhere,
  the same in the database, the API and the frontend.
- Coverage: anything that works on a set of accounts takes `scope_kind` and `scope_id`
  (and reports also take `consolidate_by` and `as_of`). Resolve them with
  `resolveAccounts(db, user, scope_kind, scope_id)` from `lib/coverage.js`.
  Scope kinds: `account`, `owner`, `family_group`, `list`, `advisor`,
  `relationship_manager`, `strategy`, `fund_manager`, `pool`, `firm`.

### CRUD resources
Simple masters are declared, not hand-written. A resource definition:

```js
{
  name: 'brokers',            // URL segment: /api/brokers
  table: 'broker',
  label: 'Broker', labelPlural: 'Brokers',
  group: 'Reference',         // navigation group in the UI
  labelField: 'name',         // used for lookups
  searchFields: ['code', 'name'],
  approval: false,            // true = maker-checker
  writeRoles: ['admin', 'operations'],
  fields: [
    { name: 'code', label: 'Code', type: 'text', required: true, unique: true },
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'active', label: 'Active', type: 'boolean', default: true },
    { name: 'exchange_id', label: 'Exchange', type: 'ref', resource: 'exchanges' },
    { name: 'kind', label: 'Kind', type: 'select', options: [{ value: 'a', label: 'A' }] },
  ],
}
```

Field types: `text`, `textarea`, `integer`, `decimal`, `date`, `boolean`, `select`,
`ref`, `json`. Optional keys: `required`, `unique`, `default`, `readOnly`, `list`
(false hides it from the list view), `help`, `priority`, `sensitive`.

`sensitive: true` marks an identifier (a tax id, a bank account number): it is masked in
lists and for users who cannot edit, and a sensitive `text` field is stored encrypted, with
a `<column>_bidx` blind-index column beside it for exact-match search. Adding one takes
three steps: the column in `ENCRYPTED_COLUMNS` (`lib/sensitive.js`), a migration for the
`_bidx` column, and `npm run db:encrypt -w server` for rows that already exist. `insert()`
and `update()` in `db.js` encrypt on the way in; SQL you write by hand that selects such a
column passes the row through `revealRow(table, row)`, and matches on it with
`searchKeys(table, column, value)` against the `_bidx` column. See "Encryption of sensitive
fields" in `docs/security.md`.

`priority` (a number, lower first) says where a field stands when the generic list has more
columns than fit the page: columns are kept in priority order until the page is full, and
the rest are one click away in the list's Columns menu. Without it the web app ranks a
field itself: the resource's `labelField` 10, `code`, `name` and similar identifiers 20, a
status (`status`, `*_status`, `active`) and the approval status 30, other required fields
40, then by type (`ref` 50, `date` 55, `decimal` 57, `select` 60, `integer` 65, `text` 70,
`boolean` 80) and sensitive fields 90. Fields at 20 or under lead the row. Set `priority`
only where that default is wrong for a resource, for example `priority: 35` on an amount
that matters more than the fields before it. It never hides a field for good (`list: false`
does that) and has no effect on forms.

`GET /api/meta/resources` returns every resource definition so the frontend can render
list and form screens for them without per-resource code.

### Maker-checker
Resources with `approval: true` carry `approval_status` (`pending`, `approved`,
`rejected`), `approved_by`, `approved_at`, `rejection_reason`. New and edited rows are
`pending`. `POST /api/<resource>/:id/approve` and `/reject` (`{ reason }`) are allowed
for roles `checker` and `admin`, and never for the user who made the change.
Processing code must filter on `approval_status = 'approved'`.

### Second approver
Some actions are not about a record being new or edited but about doing something that moves or undoes money
(a fee credit note, cancelling a posted fee run, superseding a NAV, deleting a posted import batch, paying a fund
distribution). They use `lib/secondApproval.js`: the module registers the action with `registerActionKind`
(`target`, `check`, `execute(tx, request, user)`), its route calls `submitAction` and answers `202
{ pending_approval: true, action_request }`, and a different checker or administrator decides under
`/api/action-requests` (`GET` list and one, `POST /:id/approve|reject|withdraw`, `GET /settings`). The action runs
inside the approval's transaction. Add a new one the same way rather than writing another approval flow; the
comment at the top of the file is the guide. Its table is in migration 090.

### Roles
`admin`, `operations`, `checker`, `fund_manager`, `dealer`, `relationship_manager`,
`compliance`, `viewer`. A user has one or more. Reads need any authenticated user;
writes need the roles named on the route.

### Tests
- Vitest + Supertest, files next to the code as `*.test.js`.
- Tests run against a real PostgreSQL database named by `WC_TEST_DB`
  (default `wealthcortex_test`), created and migrated automatically.
  When several people run tests at once, each sets a different `WC_TEST_DB`.
- `test/helpers.js` gives `resetDb()`, `api()` (a Supertest agent already logged in as
  admin), `loginAs(role)`, and factories such as `makeAccount()` and `makeSecurity()`.
- Calculation code (lots, returns, fees, accruals) needs unit tests with hand-checked
  numbers, not only route tests.

## Web modules

`web/src/modules/<name>/index.jsx` default-exports:

```jsx
export default {
  nav: [{ group: 'Operations', label: 'Fee templates', path: '/fees/templates' }],
  routes: [{ path: '/fees/templates', element: <FeeTemplates /> }],
};
```

The shell discovers modules with `import.meta.glob`. No central list to edit.
Navigation groups, in order: Overview, Clients, Securities, Transactions, Portfolio,
Trading, Operations, Reports, Compliance, Reference, Administration.

Use the components in `web/src/ui` and the helpers in `web/src/lib`; do not add a second
styling approach or another component library. All server calls go through
`lib/api.js`. Server state uses TanStack Query.

## General rules
- No new dependencies without a reason written in the change description.
- Sample and seed data is invented. Never copy names, identifiers or figures from a real
  firm or client into this repository.
- Money is shown with the firm's base currency and Indian digit grouping by default.

## Deployment and operations

[deploy.md](deploy.md) is the operator's guide. What matters when writing code:

- **Migrations are a step, not a side effect.** In development `server.js` still migrates at start. In
  production it does not: `npm run db:prepare -w server` (`src/cli/db-prepare.js`) migrates as the owner role and
  grants the application role row access only, and the server refuses to start while migrations are pending.
  So the running server cannot change the schema, truncate a table, or update or delete `audit_log` /
  `security_event`: do not write code that needs to. Write migrations that add, so that the previous release
  keeps working against the migrated database during an upgrade or after a rollback.
- **Nothing is written to disk.** The production container has a read-only file system; uploads and generated
  files live in the database.
- **`GET /api/health`** is liveness, **`GET /api/ready`** readiness (`lib/health.js`). Both are public.
- **Logging** goes through `lib/logger.js` (`log.info('message', { fields })`): JSON lines in production, with
  the request id, scrubbed of secrets and client identifiers. `console.*` is captured too, but never log request
  bodies, headers, query strings or secrets. Every response carries `X-Request-Id`.
- **Shutdown** (`lib/lifecycle.js`): SIGTERM stops new requests, lets the ones in flight finish, closes the pool.
- **The web build** is served by the API when `WEB_DIST` is set (`lib/webapp.js`); `/api` never falls through
  to it. Its Content-Security-Policy must match the one in `web/vite.config.js` (a test compares them).
- **`npm run admin:create -w server`** (`src/cli/create-admin.js`) creates the first administrator.
