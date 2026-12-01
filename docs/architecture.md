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
  admin, 060-069 performance and reports, 070-079 fund features, 080-084 integration, 085-089 security.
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
(false hides it from the list view), `help`.

`GET /api/meta/resources` returns every resource definition so the frontend can render
list and form screens for them without per-resource code.

### Maker-checker
Resources with `approval: true` carry `approval_status` (`pending`, `approved`,
`rejected`), `approved_by`, `approved_at`, `rejection_reason`. New and edited rows are
`pending`. `POST /api/<resource>/:id/approve` and `/reject` (`{ reason }`) are allowed
for roles `checker` and `admin`, and never for the user who made the change.
Processing code must filter on `approval_status = 'approved'`.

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
