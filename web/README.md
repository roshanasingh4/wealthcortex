# WealthCortex web

The browser app: Vite, React, plain JavaScript and plain CSS. This guide is for people
adding modules. Read `docs/architecture.md` first; it is the contract with the server.

```
npm run dev -w web      # http://localhost:5173, proxies /api to http://localhost:4000
npm test -w web         # vitest + testing-library
npm run build -w web    # production build into web/dist
```

Set `WC_API_URL` to point the dev proxy at a server on another address.

## Where things are

```
src/
  main.jsx, App.jsx      providers and routes
  lib/                   api.js, auth.jsx, coverage.jsx, format.js
  ui/                    the design system; import everything from 'ui/index.js'
  shell/                 rail, context bar, login, 404, module discovery
  crud/                  generic list and form screens for declared resources
  modules/<name>/        one folder per module; overview/ is the worked example
  test/                  setup.js and helpers.jsx (mockFetch, Providers)
```

Stay inside your own `modules/<name>/` folder. If a shared component is missing
something, extend it in `ui/` rather than restyling it locally.

## Adding a module

Create `src/modules/<name>/index.jsx`. The shell finds it by itself; there is no list
to edit.

```jsx
import { FeeTemplates } from './FeeTemplates.jsx';
import { FeeTemplate } from './FeeTemplate.jsx';

export default {
  nav: [{ group: 'Operations', label: 'Fee templates', path: '/fees/templates' }],
  routes: [
    { path: '/fees/templates', element: <FeeTemplates /> },
    { path: '/fees/templates/:id', element: <FeeTemplate /> },
  ],
};
```

`group` must be one of: Overview, Clients, Securities, Transactions, Portfolio, Trading,
Operations, Reports, Compliance, Reference, Administration. Routes render inside the
shell, so a page only returns its own content, starting with a `PageHeader`.

Do not use paths under `/r/`; those belong to the generic CRUD screens.

A typical page:

```jsx
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { DataTable, PageHeader, Button } from '../../ui';

export function Holdings() {
  const coverage = useCoverage();
  const holdings = useQuery({
    queryKey: ['holdings', coverage.params],
    queryFn: () => api.get('/holdings', coverage.params),
  });
  return (
    <>
      <PageHeader title="Holdings" actions={<Button>Export CSV</Button>} />
      <DataTable
        columns={[
          { key: 'security_name', label: 'Security' },
          { key: 'quantity', label: 'Quantity', format: 'qty' },
          { key: 'market_value', label: 'Market value', format: 'money' },
          { key: 'unrealized_gain', label: 'Unrealized gain', format: 'money', signed: true },
        ]}
        rows={holdings.data?.rows}
        loading={holdings.isPending}
        error={holdings.error}
        onRetry={holdings.refetch}
        empty={{ title: 'No holdings on this date', description: 'Pick a later as-of date in the bar at the top.' }}
      />
    </>
  );
}
```

`src/modules/overview/Home.jsx` shows the same pattern with a 404-tolerant query.

### Masters you do not need to build

Anything the server declares as a CRUD resource already has a list at `/r/<name>`, a
form at `/r/<name>/new` and `/r/<name>/<id>`, and a rail link in its `group`, including
maker-checker approval. Link to them (`<Link to="/r/brokers">`); only write a custom
screen when the generic one cannot do the job. `useResourceMeta('brokers')` from
`crud/useResourceMeta.js` gives you a resource definition if you need its fields.

## Talking to the server: `lib/api.js`

All calls go through here. Paths are relative to `/api`.

```js
import { api, download, lookup, fieldErrors, errorMessage, ApiError } from '../../lib/api.js';

await api.get('/brokers', { q: 'north', page: 1, pageSize: 50, sort: 'name', dir: 'asc' });
await api.post('/brokers', { code: 'NB01', name: 'Northfield Broking' });
await api.put('/brokers/12', body);
await api.del('/brokers/12');
await lookup('brokers', 'north');                    // [{ id, label }]
await download('/reports/holdings/export', { format: 'xlsx', ...coverage.params });
```

- Blank query values (`undefined`, `null`, `''`) are left out; arrays repeat the key.
- Failures throw `ApiError` with `status`, `code`, `message`, `details`. A network
  failure has `status` 0 and `code` `'network'`.
- `fieldErrors(error)` turns `details` into `{ field_name: message }` for forms.
  `errorMessage(error)` gives a sentence for a toast or `ErrorState`.
- A 401 clears the token and returns the user to `/login`. Do not handle it yourself.
- Server state lives in TanStack Query. Put every input of a request in its `queryKey`.
  After a write, invalidate: `queryClient.invalidateQueries({ queryKey: ['holdings'] })`.

## Who is signed in: `lib/auth.jsx`

```js
const { user, logout } = useAuth();        // user: { id, login, name, roles: [...] }
if (hasRole(user, 'admin', 'operations')) { /* show the write action */ }
```

Hide actions the user's role cannot perform; the server still enforces them.

## Coverage: `lib/coverage.jsx`

The dark bar at the top of every page states which accounts and which date the page
is about. It is the only place the user chooses them. Pages read; they never show
their own account or date pickers for the same purpose.

```js
const coverage = useCoverage();
coverage.scope_kind    // 'firm' | 'account' | 'owner' | 'family_group' | 'list' | 'advisor'
                       // | 'relationship_manager' | 'strategy' | 'fund_manager' | 'pool'
coverage.scope_id      // null for 'firm'
coverage.scope_label   // 'All clients', or the chosen record's label
coverage.as_of         // 'YYYY-MM-DD', or null for the latest processed date
coverage.params        // { scope_kind, scope_id?, as_of? }: spread into the query
coverage.setScope('account', 42, 'Sample account');   coverage.setScope('firm');
coverage.setAsOf('2026-03-31');                       coverage.setAsOf(null);
```

Rules:

- Spread `coverage.params` into the request and put it in the `queryKey`, so the page
  refetches when the user changes coverage.
- When `as_of` is null it is not sent, and the server uses its processing date. If the
  response says which date it used, show that date on the page.
- Add your own parameters next to it: `{ ...coverage.params, consolidate_by: 'owner' }`.
- A page about one specific record (an account's detail page) uses its route id, not
  the coverage.

## Formatting: `lib/format.js`

Numbers and dates never reach the screen unformatted.

| Function | In | Out |
|---|---|---|
| `formatMoney(v)` | `'1234567.5'` | `12,34,567.50` |
| `formatMoney(v, { currency: 'INR' })` | `'-1500'` | `-₹1,500.00` |
| `formatMoney(v, { sign: true })` | `'1500'` | `+1,500.00` |
| `formatQty(v)` | `'1500.2500'` | `1,500.25` (up to 4 places) |
| `formatPct(v)` | `'12.5'` | `12.50%` (value is already in percent) |
| `formatPct(v, { fraction: true })` | `'0.125'` | `12.50%` |
| `formatDate(v)` | `'2026-03-12'` | `12 Mar 2026` |
| `formatDateTime(v)` | ISO timestamp | `12 Mar 2026, 14:05` |
| `signClass(v)` | `'-3.2'` | `'num-neg'` (`'num-pos'`, or `''` for zero) |
| `humanize(v)` | `'awaiting_approval'` | `Awaiting approval` |
| `today()` | | `'2026-03-12'` |

- Decimals arrive as strings and stay strings. Do not `Number()` or `parseFloat()`
  money; the formatters work on the digits and keep full precision. Do arithmetic on
  the server.
- Null, undefined and `''` render as a dash. Zero renders as `0.00`.
- Indian digit grouping everywhere. Money has 2 decimals unless you pass `decimals`.
- Every figure is right-aligned with tabular numerals: use `format` on a table column,
  `<Money>` / `<Num>`, or the `num` class.
- Green and brick are for the sign of gains, losses and flows (`signed`). Balances and
  quantities stay ink.

## Design rules

- Colours, sizes and spacing come from `ui/tokens.css` (`var(--wc-green)`,
  `var(--wc-4)`, ...). Do not write hex values or new font sizes in module CSS.
- Ochre means pending or awaiting approval and nothing else. Brick means negative,
  error or destructive. Green means primary action, active, or positive.
- One typeface (Archivo). Sentence case for every label, heading and button. No
  all-caps, no monospace, no icons or arrows appended to button text.
- Pages are left-aligned: `PageHeader`, optional `Toolbar` or `Tabs`, then content.
  Tables and panels are square with a 1px rule; only controls have the 4px radius.
  No cards, shadows or gradients. Use the `panel` class for a ruled box and the
  `stack` / `stack-lg` classes for vertical spacing between blocks.
- One primary button per view. Buttons say what they do: "Save fee template",
  "Run report", "Approve". The toast repeats the verb: "Fee template saved".
- Empty states say what to do next. Errors say what went wrong and how to fix it.
- Animate only in response to an action. Keyboard focus must stay visible.
- Module CSS goes in a `.css` file beside the component, with class names prefixed by
  the module name (`.fees-schedule`). The `wc-` prefix belongs to `ui/` and `shell/`.

## Components: `ui/`

```js
import { Button, DataTable, Field, PageHeader, TextInput, useToast } from '../../ui';
```

All form controls are controlled and call `onChange` with the **value**, not the event.

### Page structure

**PageHeader** is the title row; it also sets the browser tab title.

```jsx
<PageHeader
  title="Fee templates"
  description="Rules used to bill each account."
  back={{ to: '/fees', label: 'fees' }}                 // renders "Back to fees"
  status={<StatusBadge status="pending" />}
  actions={<Button variant="primary">New fee template</Button>}
/>
```

**Toolbar**, **ToolbarSpacer**: a row of filters and actions above a table.

```jsx
<Toolbar>
  <TextInput type="search" aria-label="Search trades" placeholder="Search trades" value={q} onChange={setQ} />
  <Select aria-label="Filter by status" placeholder="Status: any" value={status} onChange={setStatus} options={statuses} />
  <ToolbarSpacer />
  <Button onClick={exportCsv}>Export CSV</Button>
</Toolbar>
```

**Tabs**: you render the panel for the selected id.

```jsx
<Tabs value={tab} onChange={setTab} tabs={[{ id: 'lots', label: 'Tax lots' }, { id: 'income', label: 'Income', count: 4 }]} />
{tab === 'lots' ? <Lots /> : <Income />}
```

**KeyValue**: label and value pairs for a detail view.

```jsx
<KeyValue columns={3} items={[
  { label: 'Account code', value: account.code },
  { label: 'Opened', value: formatDate(account.opened_on) },
  { label: 'Closed', value: formatDate(account.closed_on), hidden: !account.closed_on },
]} />
```

**Stat**, **StatRow**: summary figures as plain label and figure pairs.

```jsx
<StatRow>
  <Stat label="Market value" value={formatMoney(s.market_value)} />
  <Stat label="Unrealized gain" value={formatMoney(s.gain, { sign: true })} signValue={s.gain} hint="Since inception" />
</StatRow>
```

### Tables

**DataTable**: every list uses it.

```jsx
<DataTable
  columns={[
    { key: 'trade_date', label: 'Trade date', format: 'date', sortable: true, width: 120 },
    { key: 'security_name', label: 'Security', sortable: true },
    { key: 'quantity', label: 'Quantity', format: 'qty' },
    { key: 'amount', label: 'Amount', format: 'money' },
    { key: 'gain', label: 'Gain', format: 'money', signed: true },
    { key: 'status', label: 'Status', format: 'status' },
    { key: 'actions', label: '', align: 'right', render: (row) => <Button size="sm" onClick={() => reverse(row)}>Reverse</Button> },
  ]}
  rows={data?.rows}
  rowKey="id"
  loading={isFetching} error={error} onRetry={refetch}
  sort={{ key: 'trade_date', dir: 'desc' }}
  onSort={(key, dir) => setSort({ key, dir })}
  onRowClick={(row) => navigate(`/transactions/${row.id}`)}
  totals={{ security_name: 'Total', amount: data?.total_amount }}
  selectable selected={selected} onSelectedChange={setSelected}
  empty={{ title: 'No trades in this period', description: 'Widen the dates or change the coverage.' }}
/>
```

- Column keys: `key`, `label`, `align`, `width`, `format`, `render`, `sortable`, `signed`.
- `format`: `'money'`, `'qty'`, `'pct'`, `'date'`, `'datetime'`, `'boolean'`, `'status'`,
  or `(value, row) => node`. The numeric ones right-align by themselves. `render(row)`
  replaces the cell entirely.
- Sorting is the server's job: `onSort` hands you the next `(key, dir)`; send them as
  `sort` and `dir`. Only columns marked `sortable` get a sort button.
- `totals` is keyed by column key and goes through that column's format.
- `selected` is an array of row keys.
- The table scrolls inside its own frame so the header stays in view. `maxHeight`
  changes the cap (`maxHeight="none"` lets a short table grow with the page).
- Links and buttons inside a row do not trigger `onRowClick`.

**Pagination**

```jsx
<Pagination page={page} pageSize={pageSize} total={data?.total} onPageChange={setPage} onPageSizeChange={setPageSize} />
```

### Forms

**Field** wraps one control with its label, help text and error. The control inside
picks up the id and the error state by itself.

```jsx
<FormGrid columns={2}>
  <Field label="Code" required error={errors.code}>
    <TextInput value={v.code} onChange={(code) => setV({ ...v, code })} />
  </Field>
  <Field label="Rate" help="Percent per year" error={errors.rate}>
    <NumberInput value={v.rate} onChange={(rate) => setV({ ...v, rate })} />
  </Field>
  <Field label="Start date"><DateInput value={v.start_date} onChange={...} /></Field>
  <Field label="Frequency">
    <Select value={v.frequency} onChange={...} placeholder="Choose one"
            options={[{ value: 'monthly', label: 'Monthly' }, { value: 'quarterly', label: 'Quarterly' }]} />
  </Field>
  <Field label="Broker"><RefPicker resource="brokers" value={v.broker_id} onChange={(id) => ...} /></Field>
  <Field><Checkbox checked={v.active} onChange={...} label="Active" /></Field>
  <Field label="Notes" span="full"><Textarea value={v.notes} onChange={...} rows={4} /></Field>
</FormGrid>
```

| Component | Value | Notes |
|---|---|---|
| `TextInput` | string | `type` passes through (`search`, `password`, `email`) |
| `NumberInput` | decimal **string** | `integer` for whole numbers, `allowNegative={false}`; strips pasted commas |
| `DateInput` | `'YYYY-MM-DD'` or `''` | `min`, `max` pass through |
| `Select` | the option's `value` | `placeholder` adds an empty first option that yields `''` |
| `Checkbox` | boolean | `label` renders beside the box |
| `Textarea` | string | `rows` |
| `RefPicker` | id or `null` | see below |
| `FormGrid` | | `columns` 2 or 3; `span="full"` or `span={2}` on a `Field` |

**RefPicker** searches `GET /api/<resource>?lookup=1&q=` as the user types.

```jsx
<RefPicker
  resource="accounts"
  value={accountId}                              // id or null
  onChange={(id, option) => setAccountId(id)}    // option is { id, label } or null
  label={row.account_label}                      // optional: skips a fetch for the label
  params={{ active: true }}                      // optional: extra lookup filters
  clearable={false}                              // optional: for required fields
/>
```

Up/Down move, Enter chooses, Escape closes. If you do not pass `label`, the picker
fetches `GET /api/<resource>/<id>` and shows `labelField` (default `name`).
`useLookup(resource, q)` is the same search as a hook, for custom pickers.

Saving, with server validation shown against the fields:

```jsx
const toast = useToast();
const save = useMutation({
  mutationFn: (body) => api.post('/fee-templates', body),
  onSuccess: () => { toast.success('Fee template saved'); navigate('/fees/templates'); },
  onError: (error) => { setErrors(fieldErrors(error)); toast.error(errorMessage(error)); },
});
<Button type="submit" variant="primary" busy={save.isPending}>Save fee template</Button>
```

### Actions

**Button**, **LinkButton**

```jsx
<Button variant="primary" onClick={run} busy={running}>Run report</Button>
<Button onClick={cancel}>Cancel</Button>                      // secondary is the default
<Button variant="quiet" size="sm">Clear filters</Button>
<Button variant="danger" onClick={ask}>Delete template</Button>
<LinkButton to="/fees/templates/new" variant="primary">New fee template</LinkButton>
```

`type` defaults to `"button"`; pass `type="submit"` in a form.

**Dialog**: a modal on the native `<dialog>`. Escape and a click outside close it.

```jsx
<Dialog open={open} onClose={() => setOpen(false)} title="Post accruals" size="md"
        footer={<><Button onClick={close}>Cancel</Button><Button variant="primary" onClick={post}>Post accruals</Button></>}>
  <Field label="Posting date"><DateInput value={date} onChange={setDate} /></Field>
</Dialog>
```

**ConfirmDialog**: before anything hard to undo. Children appear under the message.

```jsx
<ConfirmDialog
  open={asking}
  title="Reverse this transaction?"
  message="A linked reversing entry is posted. The original stays in the ledger."
  confirmLabel="Reverse transaction" cancelLabel="Keep transaction" destructive
  busy={reversing} onConfirm={reverse} onCancel={() => setAsking(false)}
/>
```

**useToast**: `toast.success(text)`, `toast.error(text)`, `toast.info(text)`. Errors
stay until dismissed. `ToastProvider` is already mounted in `App.jsx`.

### Status and feedback

```jsx
<StatusBadge status={row.approval_status} />     // pending (ochre), approved, rejected ...
<StatusBadge status="queued" tone="pending" label="Queued for tonight" />
<Spinner label="Loading holdings" />
<EmptyState title="No fee templates yet" description="Create one, then link it to accounts."
            action={<LinkButton to="/fees/templates/new" variant="primary">New fee template</LinkButton>} />
<ErrorState error={query.error} onRetry={query.refetch} />
```

`StatusBadge` knows: pending, awaiting_approval, submitted (ochre); approved, active,
posted, completed, settled, matched, open (green); rejected, error, failed, unmatched
(brick); closed, reversed, inactive, suspended, cancelled, draft (grey). Anything else
is grey unless you pass `tone` (`'pending' | 'good' | 'bad' | 'neutral'`).

### Numbers

```jsx
<Money value={row.market_value} />
<Money value={row.gain} signed showPlus />
<Money value={total} currency="INR" />
<Num value={row.quantity} />                       // quantity
<Num value={row.return_pct} format="pct" signed />
```

## Tests

Tests sit beside the code as `*.test.js` / `*.test.jsx`. `src/test/helpers.jsx` has what
a page test needs:

```jsx
import { render, screen } from '@testing-library/react';
import { Providers, mockFetch } from '../../test/helpers.jsx';

it('lists fee templates', async () => {
  mockFetch({
    'GET /api/fee-templates': { rows: [{ id: 1, name: 'Standard' }], total: 1, page: 1, pageSize: 50 },
    'POST /api/fee-templates': [400, { error: { code: 'validation', message: 'Check the fields', details: [] } }],
  });
  render(<Providers route="/fees/templates"><FeeTemplates /></Providers>);
  expect(await screen.findByText('Standard')).toBeInTheDocument();
});
```

`Providers` supplies the query client, router, toasts, coverage (whole firm, latest
date) and a signed-in user (pass
`user={{ id: 2, login: 'chk', name: 'Test checker', roles: ['checker'] }}` to change it).
Requests without a mock return 404.
