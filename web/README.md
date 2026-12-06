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
  lib/                   api.js, auth.jsx, coverage.jsx, format.js, permissions.js, access.js, passwordRule.js
  ui/                    the design system; import everything from 'ui/index.js'
  lib/theme.jsx          light / dark / system theme
  shell/                 sidebar, top bar, command menu, login, 404, style guide, module discovery, guarded routes
  crud/                  generic list and form screens for declared resources; sensitive.jsx
  modules/<name>/        one folder per module; overview/ is the worked example
  test/                  setup.js and helpers.jsx (mockFetch, Providers), sourceRules.test.js
public/theme.js          applies the saved theme before first paint (a file, not inline: see "Content-Security-Policy")
```

Stay inside your own `modules/<name>/` folder. If a shared component is missing
something, extend it in `ui/` rather than restyling it locally.

Restyling a screen? Go straight to "Restyling a module screen: patterns" below, and keep
`/styleguide` open in the app.

## Adding a module

Create `src/modules/<name>/index.jsx`. The shell finds it by itself; there is no list
to edit.

```jsx
import { FeeTemplates } from './FeeTemplates.jsx';
import { FeeTemplate } from './FeeTemplate.jsx';

export default {
  nav: [{ group: 'Operations', label: 'Fee templates', path: '/fees/templates', order: 6 }],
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

### Navigation

- `order` (optional) is the link's position within its group, lower first. Links without one
  keep the order they were declared in and come after the ordered ones; generated links for
  CRUD resources come last, alphabetically. Give the pages people open every day a low number
  (Home is 1 in Overview; Transactions runs New transaction, Transactions, Quick batch entry).
- Every link has an icon: add your page's path to `shell/navIcons.js` (a link without an
  entry gets its group's icon). `shell/nav.test.js` fails for a link without one, and for a
  `permission` that is not in `lib/permissions.js`: a module's rules go in that table, not in
  the module.
- Labels are sentence case, name the thing ("Fee invoices", not "Invoices") and are unique
  across the whole sidebar. `shell/nav.test.js` checks the groups, the case and the uniqueness of
  every module's links.
- The sidebar highlights one link only: the longest link path that is the current page or a
  parent of it (`activePath` in `shell/nav.js`), so `/transactions/new` lights "New
  transaction" and `/transactions/41` lights "Transactions".
- When a module has a purpose-built screen for a CRUD resource, the server marks the resource
  `hidden: true` so that the generic `/r/<resource>` link does not appear beside it. Hidden
  resources keep their generic list and form, reachable by URL; screens link to them for
  creating and editing (`/r/accounts/new?owner_id=4&return_to=/clients`).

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
      <PageHeader title="Holdings" description={`${coverage.scope_label}, valued at the latest price.`} actions={<Button icon={Download}>Export CSV</Button>} />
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
        empty={{ icon: ChartPie, title: 'No holdings on this date', description: 'Pick a later as-of date in the bar at the top.' }}
      />
    </>
  );
}
```

`src/modules/overview/Home.jsx` is the worked example of a dashboard page built only from
the shared components.

### Masters you do not need to build

Anything the server declares as a CRUD resource already has a list at `/r/<name>`, a
form at `/r/<name>/new` and `/r/<name>/<id>`, and a sidebar link in its `group`, including
maker-checker approval (a banner with Approve and Reject for eligible users). The form
groups its fields into titled sections: by the `section` a field names when the server
sends one, otherwise by what the fields are (identity; contact and address; dates; amounts;
settings; notes last; see `crud/fieldGroups.js`). Booleans are switches and a picked
reference has an Open link. On a phone the list is a stack of cards. The list shows as many
columns as fit the page (the record's name and codes first, then status, then the rest; a
field's `priority` in the resource definition overrides its place, see
`docs/architecture.md`), and its Columns menu shows, hides and reorders them, remembered per
resource and user in `localStorage` (`crud/columns.js`, `crud/ColumnsMenu.jsx`). Link to them (`<Link to="/r/brokers">`); only write a custom
screen when the generic one cannot do the job. `useResourceMeta('brokers')` from
`crud/useResourceMeta.js` gives you a resource definition if you need its fields.

**Prefilling and returning.** A new row can be prefilled from the query string, and
`return_to` sends the user back to your page after saving, cancelling or deleting instead of
to the resource's list:

```jsx
<LinkButton to={`/r/owners/new?family_group_id=${group.id}&return_to=/clients`}>Add an owner</LinkButton>
<Link to={`/r/accounts/${account.id}?return_to=${encodeURIComponent(`/clients/accounts/${account.id}`)}`}>Edit</Link>
```

Only writable fields of the resource are read from the query string (`ref` fields take an id,
booleans `true` or `1`); anything else is ignored. `return_to` must be a path inside the app.

**ChildTable** (`crud/ChildTable.jsx`) shows the rows of a child resource on its parent's
page, with add, edit and delete in a dialog. Fields, labels and options come from the
resource definition, and the write buttons follow the resource's `writeRoles`.

```jsx
<ChildTable
  resource="account-holders"
  parent={{ account_id: account.id }}       // fixed on every row; hidden from the table and the form
  rows={account.holders}                    // optional: omit to load them with the parent filter
  onChanged={() => refetchAccount()}        // after any write
  title="Joint holders" itemLabel="joint holder"
  fields={['seq', 'name', 'tax_id']}        // optional: which fields, in which order
  rowActions={(row) => <Button size="sm">Make default</Button>}
  empty={{ title: 'No joint holders', description: 'Add the second holder before activating a joint account.' }}
  readOnly={account.status === 'closed'}    // optional
  variant="card" description="Up to three per account."   // optional: the table in a Card with a described header
/>
```

**useApproval** (`crud/useApproval.jsx`) gives a purpose-built page about one row of a
maker-checker resource the same badge, Approve and Reject buttons, banners and reject dialog
as the generic form:

```jsx
const approval = useApproval({ resource: 'securities', row: security, label: 'Security', onDone: refetch });
<PageHeader title={security.name} status={approval.badge} actions={<>{approval.actions}{editButton}</>} />
{approval.notices}
...
{approval.dialog}
```

`approval.notices` is `null` when there is nothing to say. Pass `approveVariant="secondary"`
when the page already has a primary button.

Checkers and administrators decide, and never on their own change unless the firm's
`allow_self_approval` parameter is on (`useFirmContext().allow_self_approval`; the server
applies the same rule).

**Second approver** (`crud/secondApproval.jsx`) is for an action, not a record: something one
person asks for with a reason and a different checker or administrator approves (a fee credit
note, cancelling a posted fee run, superseding a NAV, deleting a posted import batch, paying a
fund distribution). The action's own route answers 202 with `pending_approval: true`.

```jsx
const second = useSecondApproval();                 // second.required: the firm setting (on unless an administrator switched it off)
const requests = usePendingRequests({ target_table: 'fee_run', target_id: run.id });
const request = requests.find('fee_run_cancel', run.id);

{request ? <PendingRequest request={request} onChanged={refetch} /> : null}   // "Waiting for approval": who asked, when, why
<Button onClick={ask} disabled={Boolean(request)}>{second.required ? 'Ask to cancel run' : 'Cancel run'}</Button>

onSuccess: (data) => toast.success(isPendingApproval(data) ? ASKED : 'Fee run cancelled')
```

`PendingRequest` offers Withdraw to the person who asked and Approve and Reject to a checker
or administrator who did not; the server sends `can_decide` and `can_withdraw` on every request.
Word the button as asking ("Ask to…", "Send for approval") while `second.required`, hide it
while a request is waiting, and collect the reason before sending. The approvals inbox lists
every waiting request (`modules/admin/ActionRequests.jsx`) and links to `target_path`.

An approval can be refused with a list of what is in the way (the rows of an import batch that
cannot be undone). Pass `onRefused={({ message, details }) => ...}` to `PendingRequest` (or to
`useRequestDecision`) to keep that list on the page instead of a toast, and render it with
`<RefusalList details={details} />`; the import batch page and the approvals inbox both do.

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

- `api.upload(path, formData)` posts `multipart/form-data` (the browser sets the boundary;
  do not set a content type). Errors and the 401 handling are the same as for `api.post`:

  ```js
  const form = new FormData();
  form.append('file', file);            // a File from <input type="file">
  form.append('kind', 'kyc');           // any other fields
  await api.upload(`/accounts/${id}/documents`, form);
  ```
- Blank query values (`undefined`, `null`, `''`) are left out; arrays repeat the key.
- Failures throw `ApiError` with `status`, `code`, `message`, `details`. A network
  failure has `status` 0 and `code` `'network'`.
- `fieldErrors(error)` turns `details` into `{ field_name: message }` for forms.
  `errorMessage(error)` gives a sentence for a toast or `ErrorState`.
- A 401 clears the token and returns the user to `/login`. Do not handle it yourself.
- A 403 is not an error to toast: pass the query error to `ErrorState` (or a table's
  `error`), which draws the "You do not have access to this" state. See "What the user may
  do" below for disabling an action before it is refused.
- A 429 carries `error.retryAfter` (seconds, from `Retry-After`) when the server sends it.
- Server state lives in TanStack Query. Put every input of a request in its `queryKey`.
  After a write, invalidate: `queryClient.invalidateQueries({ queryKey: ['holdings'] })`.

### Where the session token lives

The token is a bearer token. `api.js` keeps it **in memory and in `sessionStorage`**
(`wc_token`), never in `localStorage`; `getToken`, `setToken` and `clearToken` are the only
way to it. It is cleared on sign-out and on any 401, and a token an older build left in
`localStorage` is removed on start-up.

What that buys, and what it costs:

| | `sessionStorage` + memory (now) | `localStorage` (before) |
|---|---|---|
| Reload of the tab | still signed in | still signed in |
| Closing the tab or the browser | signed out: nothing is left on disk for the next person at the machine | signed in until the token expires (8 hours) |
| A second tab | signs in on its own; each tab has its own session, and signing out of one leaves the others alone | shared the one token; signing out of one signed out all |
| A link opened in a new tab or window (`target="_blank"`, Cmd/Ctrl-click) | asks for the password once, then lands on the page it was opened for (`return_to`) | already signed in |
| A script injected into the page | can still read the token of the tab it runs in | could read it, and so could any later page load in any tab |

So this narrows how long a token lingers and where; it is not a defence against script
injection (only an `HttpOnly` cookie set by the server would be, which the API does not
offer: it accepts the token from the `Authorization` header only). That is what the
Content-Security-Policy below and the "no `dangerouslySetInnerHTML`" rule are for
(`src/test/sourceRules.test.js` fails the build on either).

Two things follow from how the server ends sessions:

- **Changing your password** ends every session of the user and answers `200 { token }`.
  `ChangePassword` stores the new token at once, so this tab carries on; other tabs and
  devices are signed out at their next request.
- **Signing out** ends this tab's session on the server (`POST /api/auth/logout`, sent by
  `endSessionOnServer()` in `api.js` without waiting for the answer) and forgets the token.
  The token is dead at once, wherever a copy of it may be. Other tabs and devices have
  sessions of their own and carry on; "Sign out everywhere" on the Security page
  (`POST /api/auth/logout-all`) ends them all.

Signing in can take two steps (`lib/auth.jsx`): `login()` resolves to the user, or to
`{ mfaRequired, challenge }` when the server wants a code, which `verifyCode(challenge, code)`
then trades for the session. A user whose role requires two-step sign-in and who has not set
it up arrives with `user.mfa_setup_required`; `App.jsx` shows the set-up screen
(`shell/MfaRequired.jsx`) in place of the application until `refresh()` says it is done.
Single sign-on leaves for the provider with `startSso()` and comes back to `/login` with a
one-time code in the URL fragment, which `Login` removes from the address and hands to
`completeSso()`. The key that makes that code usable is kept in `sessionStorage` for the
round trip only. The user's own settings are at `/account/security` (`shell/Security.jsx`):
password, two-step sign-in (`shell/MfaEnrol.jsx`; the QR code is drawn by `lib/qr.js`, no
library and no network) and signed-in devices.

### Content-Security-Policy

`npm run build` writes this policy into `dist/index.html` as a `<meta http-equiv>` tag (the
`wc-csp-meta` plugin in `vite.config.js`; the string is `CONTENT_SECURITY_POLICY` there):

```
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self';
object-src 'none'; base-uri 'none'; form-action 'self'
```

- **No inline scripts.** The script that applies the saved theme before first paint is a
  file, `public/theme.js`, loaded by a plain `<script src>` in `index.html`: there is no
  hash to keep in step, and `script-src` needs neither `'unsafe-inline'` nor `'unsafe-eval'`.
  Keep it that way: no inline `<script>`, no `eval`, no `new Function`.
- `style-src 'unsafe-inline'` is needed: React `style` props and the charts set inline styles.
- `data:` for images and fonts covers the favicon and the small assets Vite inlines.
- The dev server (`npm run dev`) runs **without** the tag: hot reload needs an inline
  preamble and a websocket. `npm run preview -w web` serves the built app with it.
- In production **also send the policy as a response header**, with `frame-ancestors 'none'`
  added (that directive is ignored in a `<meta>` tag), plus `X-Content-Type-Options: nosniff`
  and `Referrer-Policy: no-referrer` (the build adds `<meta name="referrer">` as a fallback):

  ```
  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
  ```

  The app must be served from the same origin as `/api`. If the API is on another origin,
  add that origin to `connect-src` in both places.

## Who is signed in: `lib/auth.jsx`

```js
const { user, logout } = useAuth();        // user: { id, login, name, roles: [...] }
if (hasRole(user, 'admin', 'operations')) { /* show the write action */ }
```

Hide actions the user's role cannot perform; the server still enforces them.

### What the user may do: `lib/permissions.js`

The roles on the server's routes are mirrored in one table, `ACTIONS` in
`lib/permissions.js` (print the server's with `node src/lib/routeTable.js` in `server/`).
Ask it rather than repeating role lists in a screen:

```jsx
const evaluate = usePermission('alerts.evaluate');     // { allowed, reason, why }
<Button onClick={run} disabledReason={evaluate.reason}>Check alerts now</Button>
```

- **A page action** the user may not take stays where it is, looks disabled, can still be
  focused, and says why in a tooltip: `disabledReason` on `Button` and `IconButton`. Row
  actions and menu items that are refused are simply not drawn.
- **A page** the user's role cannot open: give its nav link and its route a `permission`
  (`{ path, element, permission: 'reports.schedules', title: 'Report schedules' }`). The
  link is left out of the sidebar and the command menu, and the route shows the page title
  with `<NoAccess>` without mounting the page, so no request is sent only to be refused.
- **A 403 that arrives anyway** is drawn by `ErrorState` as `<NoAccess>`: a lock, "You do
  not have access to this", the server's reason, no retry. Never a red error.
- **Users limited to some clients** ("restricted": they have access rules) are refused
  firm-wide work: day-end processing, imports, reconciliation runs, regulatory filings, the
  audit log, jobs and security events. Actions marked `firmWide` in `ACTIONS` cover this.
  The API does not yet say whether a user is restricted, so `lib/access.js` learns it from
  the first firm-wide refusal (the 403 has one fixed message), remembers it for the tab's
  session, and from then on those buttons and pages explain themselves without asking the
  server again (every refusal is also written to the server's security events). When `GET /api/auth/me` starts sending
  `restricted: true`, `isRestricted` reads it and nothing needs to be learnt.

### Sensitive fields: `crud/sensitive.jsx`

Tax ids, bank account numbers, demat / custody client ids, KYC references and dates of
birth are marked `sensitive: true` in the resource definitions. Lists and lookups send
text masked to its last four characters (`••••••234F`) and dates as `null`; the record
route (`GET /api/<resource>/:id`) sends the full value only to users who may edit.

- **Never fill an edit form from a list row.** `ChildTable` fetches the record
  (`fetchFullRow`) before it opens its dialog; `ResourceForm` always loads the record.
- **Never send a masked value or a hidden date back.** Both forms pass the body through
  `withoutUnchangedSensitive(fields, body, original)`, which drops every sensitive field
  the user did not change (PUT is a partial update), and refuse a value that still holds
  mask characters (`maskedValueErrors`).
- **Showing one:** `<SensitiveValue resource id field value canReveal />` draws the mask in
  mono, with a small Reveal button only for users the record route answers in full. A full
  value the server already sent (the account page's bank and custody rows, for an editor)
  is masked on screen too until revealed. The generic list never sorts or filters on these
  columns.

### Passwords

The rule is the server's (`server/src/lib/password.js`): at least 10 characters, 14 for
administrators, not the login, not a common password. Forms check only that something was
typed, show `passwordHint(roles)` from `lib/passwordRule.js` as help, and put the server's
field error on the field.

## Coverage: `lib/coverage.jsx`

The coverage and as-of pills in the top bar state which accounts and which date the page
is about. They are the only place the user chooses them. Pages read; they never show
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

## The firm: `lib/firm.jsx`

```js
const firm = useFirmContext();
firm.name                  // 'Example Wealth Advisors Private Limited', or null
firm.short_name            // 'Example Wealth', or null
firm.display_name          // short name, else name, else null (the sidebar shows it)
firm.base_currency         // 'INR'
firm.processing_date       // 'YYYY-MM-DD': the date the books are processed up to, or null
firm.allow_self_approval   // true when a checker may approve their own change (default false)
firm.isLoading
```

It reads `GET /api/meta/context` once after sign-in and shares the answer between callers.
Use `processing_date` as "today" for default periods (`coverage.as_of || firm.processing_date`)
rather than the calendar date. After something moves the processing date, invalidate
`['meta', 'context']`.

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
| `signClass(v)` | `'-3.2'` | `'num-neg'` (`'num-pos'`, or `''` for zero): the classes that colour a figure |
| `humanize(v)` | `'awaiting_approval'` | `Awaiting approval` |
| `relativeTime(v)` | ISO timestamp | `Just now`, `12 min ago`, `3 h ago`, `Yesterday`, `In 2 days`; a date beyond `maxDays` (30) |
| `relativeDay(v)` | `'2026-03-10'` | `Today`, `Yesterday`, `5 days ago`, `In 3 days`; a date beyond `maxDays` (14) |
| `exactTime(v)` | ISO timestamp | `12 Mar 2026, 14:05` for a `title`; `undefined` when blank |
| `today()` | | `'2026-03-12'` |

- Decimals arrive as strings and stay strings. Do not `Number()` or `parseFloat()`
  money; the formatters work on the digits and keep full precision. Do arithmetic on
  the server.
- Null, undefined and `''` render as a dash. Zero renders as `0.00`.
- Indian digit grouping everywhere. Money has 2 decimals unless you pass `decimals`.
- Every figure is right-aligned with tabular numerals: use `format` on a table column,
  `<Money>` / `<Num>`, or the `num` class.
- Green and red (`--positive`, `--negative`) are for the sign of gains, losses and flows
  (`signed`). Balances and quantities stay the text colour.
- Headline metric cards show whole rupees (`decimals: 0`) with the exact figure in a
  `title`; tables always show two decimals.

## Design rules

The reference is `docs/design.md`. The living version is the page at **`/styleguide`**
(user menu, administrators): every component in every state, in both themes, with its
import line and a snippet. Open it beside your editor.

- **Tokens only.** Colours, sizes and spacing come from `ui/tokens.css`. Module CSS never
  contains a hex, `rgb()`, a named colour, or a font size that is not a `--fs-*` token.
- **Light and dark are equals.** Every screen is checked in both. See "Dark theme rules".
- **Colour means something.** The accent is for focus, links and selection. Green
  (`--positive`) is for gains and success, red (`--negative`) for losses, errors and
  destructive actions, amber (`--warning`) for pending and needs-attention, blue (`--info`)
  for things in motion. Everything else is neutral grey.
- **One typeface** (Geist) and Geist Mono for codes, ids, ISINs and key hints. Sentence
  case for every label, heading and button. No all-caps.
- **Containers show structure.** Related content sits in a `Card`, a table frame or a
  `FormSection`: 1px border, 8px radius, no shadow. Shadows are only for things that float.
- **Icons** come from `lucide-react`, 16px (14px in small controls), stroke 1.75, always
  `aria-hidden` beside a text label. An icon-only control is an `IconButton` with a `label`.
- **One primary button per view**, and it goes last (rightmost). Buttons say what they do:
  "Save fee template", "Run report", "Approve". The toast repeats the verb: "Fee template
  saved".
- Empty states say what to do next. Errors say what went wrong and how to fix it.
  Loading shows skeletons shaped like the content, not a spinner in the middle of a page.
- Animate only in response to an action. Keyboard focus must stay visible.
- Module CSS goes in a `.css` file beside the component, with class names prefixed by
  the module name (`.fees-schedule`). The `wc-` prefix belongs to `ui/` and `shell/`: do
  not write `wc-` class names in module JSX or style them from module CSS. If a shared
  component is missing something, add a prop to it in `ui/`.

### Which token for what

| Need | Token |
|---|---|
| Page background | `--bg` |
| Sidebar, table header, hover fill, quiet strip | `--bg-subtle` |
| Pressed, selected row, skeleton, neutral badge | `--bg-muted` |
| Card, input, table body | `--surface` |
| Menu, popover, dialog | `--surface-raised` |
| Hairline between rows and around cards | `--border` |
| Input border, hovered border | `--border-strong` |
| Text | `--text` |
| Labels, descriptions, table headers | `--text-secondary` |
| Placeholders, meta, quiet icons, axis ticks (the quietest text; still AA on every surface) | `--text-tertiary` |
| Table header, group and total rows | `--table-head` |
| The inset of a card or form section | `--card-pad` (16px) |
| Links, focus ring, selected marker | `--accent`, tinted background `--accent-subtle` |
| Gain / success | `--positive`, `--positive-subtle` |
| Loss / error / destructive | `--negative`, `--negative-subtle` |
| Pending / needs attention | `--warning`, `--warning-subtle` |
| Informational / running | `--info`, `--info-subtle` |
| Data series in a chart or bar | `seriesColor(i)` / `--chart-1` … `--chart-7` |
| Font sizes | `--fs-11`, `--fs-12`, `--fs-13` (base), `--fs-14`, `--fs-16`, `--fs-20`, `--fs-28` |
| Spacing | `--space-1` (4px) … `--space-12` (48px) |
| Radius | `--radius-sm` 4, `--radius-md` 6, `--radius-lg` 8, `--radius-xl` 12 |
| Control and row heights | `--control-h` 32, `--control-h-sm` 28, `--row-h` 36, `--row-h-compact` 30 |
| Form and reading width | `--content-max` (960px) |
| Motion | `transition: … var(--ease)` (120ms), `var(--ease-float)` (160ms) for menus and dialogs |

### Legacy names (remove as you restyle)

The first version used `--wc-*` tokens and a cream and green palette. Those names still
resolve (they are aliases at the foot of `ui/tokens.css`), which is why screens that have
not been restyled yet still render in both themes. **Do not use them in new code**, and
replace them in your module's CSS when you restyle it:

| Old | New |
|---|---|
| `--wc-paper`, `--wc-hover` | `--bg-subtle` |
| `--wc-surface` | `--surface` |
| `--wc-ink` | `--text` (as a rule colour use `--border` or `--border-strong`: ink rules are gone) |
| `--wc-green`, `--wc-green-strong`, `--wc-green-tint` | `--accent`, `--accent-hover`, `--accent-subtle`; for gains use `--positive` |
| `--wc-ochre`, `--wc-ochre-tint` | `--warning`, `--warning-subtle` |
| `--wc-brick`, `--wc-brick-strong`, `--wc-brick-tint` | `--negative`, `--negative`, `--negative-subtle` |
| `--wc-rule`, `--wc-rule-strong` | `--border`, `--border-strong` |
| `--wc-muted` | `--text-secondary` |
| `--wc-on-ink`, `--wc-on-ink-muted`, `--wc-ink-raised` | no replacement: there are no ink bars. Use a `Card` or `Banner` |
| `--wc-text-xs` / `-sm` / `-md` / `-lg` / `-xl` / `-2xl` | `--fs-12` / `--fs-13` / `--fs-13` / `--fs-14` / `--fs-20` / `--fs-20` (note md, lg and 2xl got smaller) |
| `--wc-1` … `--wc-10` | `--space-1` … `--space-10` |
| `--wc-radius` | `--radius-md` (controls), `--radius-lg` (boxes) |
| `--wc-control-h`, `--wc-control-h-sm`, `--wc-row-h` | `--control-h`, `--control-h-sm`, `--row-h` |
| `--wc-gutter`, `--wc-rail-w`, `--wc-bar-h` | `--page-pad`, `--sidebar-w`, `--topbar-h` |
| `--wc-focus`, `--wc-ease`, `--wc-font`, `--wc-leading` | `--focus`, `--ease`, `--font-sans`, `--leading` |
| `--wc-title-stretch` | delete the declaration |

Legacy class names that still work but should disappear from modules:

| Old | Use instead |
|---|---|
| `.panel` | `<Card padded>` or `<Card title=…>` |
| `.wc-table-wrap` + `.wc-table` written by hand (LedgerTable, batch entry) | fine inside those shared components; elsewhere use `DataTable` |
| `.wc-input`, `.wc-select`, `.wc-input--num`, `.wc-input--date` on raw elements | `TextInput`, `Select`, `NumberInput`, `DateInput` |
| `.wc-ref*` (SearchPicker) | keep until SearchPicker is restyled; new pickers use `RefPicker` |
| `.wc-field`, `.wc-btn`, `.wc-toolbar` selectors in module CSS | give the component a `className` and style your own class |
| `.wc-crud__notice` | `<Banner>` |
| `.wc-stat`, `.wc-statrow`, `.wc-status` (and `--pending` / `--good` / `--bad`) | emitted by `MetricCard`, `MetricRow`, `StatusBadge` for old tests; do not target them |
| `<Stat>`, `<StatRow>` | `<MetricCard>`, `<MetricRow>` (same props) |
| `variant="quiet"` | `variant="ghost"` |
| `tone="pending" \| "good" \| "bad"` on `StatusBadge` | `tone="warning" \| "positive" \| "negative"`, or better, no tone at all |
| `PageHeader back={…}` | still fine for a form page; elsewhere the top bar's breadcrumbs do the job |

## Restyling a module screen: patterns

Every recipe below is a real composition you can copy. Before and after show the usual
change; the after is what a finished screen looks like.

### 1. List page

`PageHeader` + `FilterBar` + framed `DataTable` with the `Pagination` in its footer.
`crud/ResourceList.jsx` is the worked example.

Before:

```jsx
<PageHeader title="Fee templates" actions={<LinkButton to="new" variant="primary">New fee template</LinkButton>} />
<Toolbar>
  <TextInput type="search" placeholder="Search" value={q} onChange={setQ} />
  <Select placeholder="Status: any" value={status} onChange={setStatus} options={statuses} />
</Toolbar>
<DataTable columns={columns} rows={rows} loading={isFetching} />
<Pagination page={page} total={total} onPageChange={setPage} />
```

After:

```jsx
<PageHeader
  title="Fee templates"
  description="Rules used to bill each account."
  actions={<LinkButton to="/fees/templates/new" variant="primary" icon={Plus}>New fee template</LinkButton>}
/>
<FilterBar aria-label="Filters" onClear={status ? () => setStatus('') : undefined}
           actions={<Button icon={Download} onClick={exportCsv}>Export</Button>}>
  <SearchInput value={q} onChange={setQ} placeholder="Search fee templates" aria-label="Search fee templates" />
  <FilterChip label="Status" value={status} onChange={setStatus} options={statuses} />
  <FilterChip label="Basis" value={basis} onChange={setBasis} options={bases} />
</FilterBar>
<DataTable
  caption="Fee templates"
  columns={[
    { key: 'code', label: 'Code', mono: true, sortable: true, width: 120 },
    { key: 'name', label: 'Name', sortable: true },
    { key: 'rate', label: 'Rate', format: 'pct' },
    { key: 'status', label: 'Status', format: 'status' },
  ]}
  rows={data?.rows} loading={isFetching} error={error} onRetry={refetch}
  sort={sort} onSort={(key, dir) => setSort({ key, dir })}
  onRowClick={(row) => navigate(`/fees/templates/${row.id}`)}
  rowActions={(row) => (
    <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label={`Actions for ${row.name}`} size="sm" tooltip={false} />}>
      <MenuItem icon={Pencil} to={`/fees/templates/${row.id}`}>Edit</MenuItem>
      <MenuItem icon={Copy} onSelect={() => duplicate(row)}>Duplicate</MenuItem>
      <MenuSeparator />
      <MenuItem icon={Trash2} danger onSelect={() => setDeleting(row)}>Delete</MenuItem>
    </DropdownMenu>
  )}
  empty={filtered
    ? { icon: SearchX, title: 'No fee templates match these filters', description: 'Clear the search box or remove a filter.' }
    : { icon: FileStack, title: 'No fee templates yet', description: 'Create one, then assign it to accounts.', action: newButton }}
  footer={<Pagination page={page} pageSize={pageSize} total={data?.total} onPageChange={setPage} onPageSizeChange={setPageSize} />}
/>
```

- Search goes first, then chips, then right-aligned actions. No labels above filters.
- Selects that were filters become `FilterChip`s. A filter that is not a list (a record
  picker, a date range) is a `FilterChip` with children; see its doc comment.
- Row actions are icon buttons or a `…` menu in `rowActions`, not a column of text buttons.
- Codes, ids and ISINs: `mono: true`. Money and quantities: `format`, never hand-aligned.
- Bulk actions: `selectable` + `bulkActions`; the bar appears while rows are selected.

### 2. Detail page

`PageHeader` with a status badge and actions, a `MetricRow`, `Tabs`, then cards.

```jsx
<PageHeader
  title={account.name}
  description={`${account.code} · ${account.strategy_name}`}
  status={<StatusBadge status={account.status} />}
  actions={<>
    <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label="More actions" variant="secondary" />}>
      <MenuItem icon={FileText} onSelect={statement}>Download statement</MenuItem>
      <MenuItem icon={Lock} danger onSelect={askClose}>Close account</MenuItem>
    </DropdownMenu>
    <LinkButton to={`/r/accounts/${account.id}?return_to=…`} icon={Pencil}>Edit</LinkButton>
    <LinkButton to={`/transactions/new?account_id=${account.id}`} variant="primary" icon={Plus}>New transaction</LinkButton>
  </>}
/>
<MetricRow>
  <MetricCard label="Net value" icon={Wallet} value={formatMoney(s.net_value, { currency, decimals: 0 })} delta={<Delta value={s.change_pct} />} hint={`since ${formatDate(s.previous_month_end)}`} />
  <MetricCard label="Unrealized gain" value={formatMoney(s.gain, { sign: true, decimals: 0 })} signValue={s.gain} delta={<Delta value={s.gain_pct} />} hint="on cost" />
  <MetricCard label="Cash" value={formatMoney(s.cash, { decimals: 0 })} hint={`${formatPct(s.cash_pct)} of net value`} />
  <MetricCard label="XIRR since inception" value={formatPct(s.xirr, { sign: true })} signValue={s.xirr} />
</MetricRow>
<Tabs value={tab} onChange={setTab} tabs={[{ id: 'overview', label: 'Overview' }, { id: 'holdings', label: 'Holdings', count: 42 }, { id: 'documents', label: 'Documents', count: 3 }]} />
{tab === 'overview' ? (
  <div className="clients-detailgrid">      {/* your own 2-column grid, gap var(--space-4) */}
    <KeyValue card title="Account" columns={2} items={[…]} />
    <Card title="Bank details" actions={<Button size="sm" icon={Pencil}>Edit</Button>}>…</Card>
    <Card title="Recent transactions" flush footer={<Link to="…">All transactions</Link>}>
      <DataTable frame={false} density="compact" maxHeight="none" columns={…} rows={…} />
    </Card>
  </div>
) : null}
```

- The page says where it is through the top bar's breadcrumbs (group › nav link › the
  `PageHeader` title). Do not add "Back to …" links on detail pages.
- Metric cards show whole rupees with the rupee sign; the table below shows two decimals.
- A table inside a card: `<Card flush>` + `<DataTable frame={false} density="compact">`.
- Old `StatRow`/`Stat` render as metric cards already; rename them when you touch the file.

### 3. Form page

`FormSection` cards, then `FormActions`. `crud/ResourceForm.jsx` is the worked example.

Before: one `FormGrid` in a `.panel`, with Save, a Cancel link and Delete in a row under it.

After:

```jsx
<PageHeader title={isNew ? 'New fee template' : template.name} back={{ to: '/fees/templates', label: 'fee templates' }}
            status={approval.badge} />
{approval.notices}
{error ? <Banner tone="error" title="The fee template was not saved.">{error}</Banner> : null}
<form id="fee-template" onSubmit={submit} noValidate>
  <FormSection title="Identity" description="How the template appears in pickers and on invoices.">
    <Field label="Code" required error={errors.code}><TextInput value={v.code} onChange={set('code')} /></Field>
    <Field label="Name" required error={errors.name}><TextInput value={v.name} onChange={set('name')} /></Field>
  </FormSection>
  <FormSection title="Charge" description="What is billed and how often." columns={3}>
    <Field label="Basis"><Select value={v.basis} onChange={set('basis')} options={bases} /></Field>
    <Field label="Rate" help="Percent per year"><NumberInput value={v.rate} onChange={set('rate')} /></Field>
    <Field label="Frequency"><SegmentedControl value={v.frequency} onChange={set('frequency')} options={frequencies} /></Field>
    <Field label="Notes" span="full" optional><Textarea value={v.notes} onChange={set('notes')} /></Field>
  </FormSection>
  {!isNew ? (
    <FormSection tone="danger" title="Delete this fee template" description="Removes it for everyone. This cannot be undone."
                 actions={<Button variant="danger" onClick={ask}>Delete fee template</Button>} />
  ) : null}
</form>
<FormActions>
  <LinkButton to="/fees/templates" variant="ghost">Cancel</LinkButton>
  <Button type="submit" form="fee-template" variant="primary" busy={save.isPending}>Save fee template</Button>
</FormActions>
```

- Sections are capped at `--content-max` (960px) and stack with 16px between them.
- `FormActions` sticks to the bottom of the page; Cancel is a ghost button, Save is primary
  and last. Put a short status ("Unsaved changes") in its `start` slot if you track one.
- Destructive actions live in a danger section at the foot, or in a `…` menu in the header.
- Server validation: `setErrors(fieldErrors(error))` on the fields, plus one `Banner`.
- Two to five exclusive choices: `SegmentedControl`, not a `Select`. A boolean that is saved
  with the form: `Checkbox`. A setting that applies at once: `Switch`.

### 4. Dashboard-style page

`MetricRow` on top, then a grid of cards holding charts, compact tables and lists.
`modules/overview/Home.jsx` and `home.css` are the worked example.

```jsx
<PageHeader title="Performance" description={`${coverage.scope_label} as of ${formatDate(asOf)}`} />
<MetricRow>…</MetricRow>
<div className="performance-grid">
  <Card title="Value over time" description="Net value at month end"
        actions={<SegmentedControl size="sm" aria-label="Range" value={range} onChange={setRange} options={ranges} />}>
    <ChartFrame height={248} label="…">…</ChartFrame>
  </Card>
  <Card title="Allocation" description="Share of net value by asset class">
    <StackedBar label="Allocation" legend segments={rows.map((r) => ({ key: r.code, label: r.label, value: r.weight_pct }))} />
  </Card>
  <Card title="Top holdings" flush actions={<LinkButton to="/portfolio/holdings" size="sm" variant="ghost" iconRight={ChevronRight}>All holdings</LinkButton>}>
    <DataTable frame={false} density="compact" maxHeight="none" … />
  </Card>
</div>
```

```css
.performance-grid { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: var(--space-4); }
.performance-grid > * { grid-column: span 12; }
@media (min-width: 1100px) {
  .performance-chart { grid-column: span 8; }
  .performance-allocation { grid-column: span 4; }
}
```

- 12 columns from 1100px, one column below. Cards in a row stretch to the same height.
- Card titles are 14/600 with an optional one-line description; a card's one action is a
  small ghost button or a segmented control in the header.

### 5. Wizard or step flow

`Stepper` on top, one `FormSection` (or a card) per step, `FormActions` with Back and Next.

```jsx
<PageHeader title="Import data" description="Custodian holdings, bank balances and transactions." />
<Stepper current={step} onStepClick={setStep} steps={[
  { id: 'upload', label: 'Upload file' },
  { id: 'map', label: 'Map columns', description: `${matched} of ${columns.length} matched` },
  { id: 'review', label: 'Review', error: rowErrors > 0 },
  { id: 'post', label: 'Post' },
]} />
{step === 'upload' ? <FormSection title="Choose a file" …>…</FormSection> : null}
…
<FormActions start={`Step ${index + 1} of 4`}>
  <Button variant="ghost" onClick={back} disabled={index === 0}>Back</Button>
  <Button variant="primary" onClick={next} busy={busy}>{isLast ? 'Post batch' : 'Continue'}</Button>
</FormActions>
```

- Completed steps show a tick and can be revisited; later steps cannot be jumped to.
- The primary button names the last step's action ("Post batch"), not "Finish".

### 6. Dialogs

```jsx
<Dialog open={open} onClose={close} title="Post accruals" description="Interest and fees up to the posting date." size="md"
        footer={<><Button variant="ghost" onClick={close}>Cancel</Button><Button type="submit" form="accruals" variant="primary" busy={busy}>Post accruals</Button></>}>
  <form id="accruals" onSubmit={submit} className="stack">
    {error ? <Banner tone="error">{error}</Banner> : null}
    <Field label="Posting date" required><DateInput value={date} onChange={setDate} /></Field>
  </form>
</Dialog>

<ConfirmDialog open={asking} title="Reverse this transaction?" destructive
  message="A linked reversing entry is posted. The original stays in the ledger."
  confirmLabel="Reverse transaction" cancelLabel="Keep transaction" busy={busy} onConfirm={reverse} onCancel={close} />
```

- Sizes: `sm` 400, `md` 480, `lg` 640, `xl` 880 (only for a table or a two-pane picker).
  Note `lg` used to be 820px: a dialog that holds a wide table now wants `xl`.
- Footer: Cancel is `ghost`, the action is `primary` and last. A destructive confirm states
  the consequence in `message` and gets the solid red button from `ConfirmDialog`.
- A few controls anchored to a button are a `Popover`, not a dialog. A list of actions is a
  `DropdownMenu`.

### 7. Charts

All charts are recharts, themed by `chartTheme()` and wrapped in `ChartFrame` inside a `Card`.

```jsx
import { Area, AreaChart, CartesianGrid, Line, Tooltip, XAxis, YAxis } from 'recharts';
import { Card, ChartFrame, ChartTooltip, chartTheme, compactNumber } from '../../ui';

const t = chartTheme();
<Card title="Portfolio against benchmark">
  <ChartFrame height={260} label={`Portfolio against ${benchmark.name}, ${formatDate(from)} to ${formatDate(to)}`}
              loading={query.isPending} empty={!rows.length && 'No returns on these dates.'}
              legend={[{ label: 'Portfolio', color: t.series(0) }, { label: benchmark.name, color: t.neutral, dashed: true }]}>
    <AreaChart data={rows} margin={t.margin}>
      <CartesianGrid {...t.grid} />
      <XAxis dataKey="date" {...t.xAxis} tickFormatter={monthLabel} />
      <YAxis {...t.yAxis} tickFormatter={compactNumber} domain={['auto', 'auto']} />
      <Tooltip {...t.tooltip} content={<ChartTooltip labelFormatter={formatDate} valueFormatter={(v, key, item) => formatMoney(item.payload[`${key}_exact`])} />} />
      <Area dataKey="portfolio" name="Portfolio" {...t.area(0)} />
      <Line dataKey="benchmark" name={benchmark.name} {...t.benchmark} />
    </AreaChart>
  </ChartFrame>
</Card>
```

- Never pass a hex or a `var(--wc-…)` to a chart: use `t.series(i)`, `t.positive`,
  `t.negative`, `t.neutral`. They are CSS variables, so the chart follows the theme by itself.
- The benchmark is always the grey dashed line (`t.benchmark`). Series order is the token order.
- Bars: `<Tooltip {...t.barTooltip} />` and `<Bar {...t.bar(i)} />`.
- Plot from `Number()` for geometry only; show the exact decimal string in the tooltip.
- recharts also exports a `Tooltip`. If a file needs both, import one under another name.

### 8. Numbers and money

| Where | How |
|---|---|
| Table cell | column `format: 'money' \| 'qty' \| 'pct'` (right-aligned, tabular); `signed: true` for gains and flows |
| Inline figure | `<Money value />`, `<Num value format="pct" />`; add `signed`, `showPlus`, `arrow` |
| Headline metric | `formatMoney(v, { currency: firm.base_currency, decimals: 0 })` in a `MetricCard`; exact figure in a `title` |
| A change | `<Delta value="2.39" />` (chip), or `delta` on a `MetricCard` |
| A share of a whole | `StackedBar`, or `ProgressBar` for one part |

Indian digit grouping everywhere; two decimals in tables; the rupee sign on headline
figures only; never `Number()` money for display. Colour by sign only where the sign is
the message (gains, losses, net flows): balances and quantities stay `--text`.

### 9. Badges

`<StatusBadge status={row.status} />` and nothing more: the status picks the tone.

| Tone | Statuses |
|---|---|
| positive | active, approved, posted, done, published, completed, settled, matched, applied, paid, filled, resolved, open |
| warning | pending, draft, awaiting, awaiting_approval, pending_approval, submitted, part_filled, partial, paused, due |
| negative | rejected, failed, error, overdue, unmatched, breached, locked |
| neutral | closed, cancelled, reversed, superseded, skipped, inactive, suspended, archived, and anything unknown |
| info | running, sent, verified, queued, processing, in_progress, validated, acknowledged |

A status your module needs that is missing: add it to `TONES` in `ui/feedback.jsx`, do not
pass `tone` at every call site, except where one word means two things (`open` is good
for an account and a warning for an alert: `<StatusBadge status="open" tone="warning" />`).
`label` changes the text ("Pending approval"). For a label
that is not a record's status (Beta, Read only, a count) use `<Badge tone>`.

### 10. Empty, loading and error states

| State | A table | A card or a page |
|---|---|---|
| Loading | `DataTable loading` draws skeleton rows | `Skeleton`, `SkeletonText`, `SkeletonTable`, `MetricCard loading`, `ChartFrame loading` |
| Empty | `empty={{ icon, title, description, action }}` | `<EmptyState icon title description action />` (`compact` inside a card) |
| Error | `error={query.error} onRetry={query.refetch}` | `<ErrorState error onRetry />`; a failed save is a `<Banner tone="error">` plus field errors |

A page never shows a lone spinner while it loads. `Spinner` is for a button (`busy`), a
search box, or the half second before the shell knows who is signed in.

### 11. Dark theme rules

1. Never hard-code a colour: no hex, `rgb()`, `white`, `black` in module CSS or JSX
   (including inline styles and chart props). Use the tokens in the table above.
2. Do not build your own tints with opacity on black or white. For a tint use the
   `-subtle` token of the meaning, or `color-mix(in srgb, var(--accent) 12%, var(--surface))`.
3. No `box-shadow` on resting surfaces. Floating things use `--shadow-menu` /
   `--shadow-dialog` (the shared components already do).
4. Borders are `--border`; a strong 1px ink rule does not exist any more. Totals rows get
   weight 600 on `--bg-subtle`, not a double rule.
5. Images and SVG you draw yourself take `currentColor` or a token for stroke and fill.
6. Check the screen with the theme switch in the top bar (or `useTheme().setTheme`), and at
   a phone width. `data-theme="dark"` on any wrapper renders that subtree dark, which is
   how the style guide shows both at once.

### 12. A screen is done when…

- [ ] It starts with a `PageHeader` (title, one-line description, at most one primary action, placed last).
- [ ] Its content sits in the shared containers: `DataTable` frame, `Card`, `FormSection`. No `.panel`, no hand-drawn boxes.
- [ ] Filters are a `FilterBar` with `SearchInput` and `FilterChip`s; row actions are in `rowActions`.
- [ ] The module CSS has no `--wc-` token, no hex or rgb, no font size outside `--fs-*`, and no `.wc-` selector.
      (`grep -nE "wc-|#[0-9a-fA-F]{3,6}\b|rgb\(" src/modules/<name>` comes back empty, tests aside.)
- [ ] No `Stat`, `StatRow`, `variant="quiet"`, or old `tone` names are left.
- [ ] Loading shows skeletons, empty shows an icon, a sentence and one action, errors offer a retry.
- [ ] Numbers are formatted by the shared formatters, right-aligned, with sign colour only where the sign is the message.
- [ ] Every icon-only control is an `IconButton` with a `label`; everything is reachable by keyboard and focus is visible.
- [ ] It looks right in light and dark, at 1440px and at 375px, with no horizontal page scroll.
- [ ] The module's tests pass without having been weakened, and `npm run build -w web` passes.
- [ ] It follows the conventions below.

### 13. Conventions every screen shares

These were settled when the modules, restyled by different people, were brought into line.
New screens follow them; a screen that does not is a bug.

| | Convention |
|---|---|
| Page header | `PageHeader` first: title, one-line description, actions at the right. Tabs go inside it. A detail page has `back`; a page a role cannot open is a route with a `permission` |
| Primary button | One per page, last in the header. An empty state on a page whose header already has it repeats the action as a **secondary** button; only a page with no header action gives its empty state the primary |
| Creating a record | From a list page the button is **"New <thing>"** with a `Plus` icon, the page or dialog it opens is titled "New <thing>", and it is saved with **"Save <thing>"**. **"Add <thing>"** is for adding a row to the record you are on (a holder to an account, a line to a model, a member to a list, a task in a quick-add row). Not "Create", except where something is generated ("Create due orders", "Create block") |
| Filters | A `FilterBar` between the header and the table: `SearchInput`, then `FilterChip`s, then view options and export at the right |
| Spacing | Header, filter bar, table, each keeping its own distance (`PageHeader` and `FilterBar` do it by themselves); do not add margins |
| Tables | `DataTable` (or `LedgerTable` for a book). 36px rows on a page; `density="compact"` only inside a card or a dialog. Codes in mono. Text columns are cut with an ellipsis and a tooltip before the table scrolls sideways; a second fact about the row goes under the first as a quieter line (code under name) rather than in a column of its own |
| Row actions | In `rowActions`, shown on hover. An inbox (approvals, breaches), where acting on the row is the point of the page, keeps them on show (`actionsAlwaysVisible`), as secondary buttons |
| Status badges | `StatusBadge status={…}` and nothing else: the tone comes from `STATUS_TONES`, so the same status is the same colour everywhere. `tone` only where one word means two things ("open" account, "open" breach) |
| Empty states | `EmptyState`: icon, a title that says what is missing, one sentence on what to do, at most one button. In a table or a card it has no frame; on a page it is dashed |
| Loading | Skeletons shaped like the content. A `Spinner` only beside a control that is checking something as the user types |
| No access | `NoAccess` (drawn by `ErrorState` for a 403, and by a guarded route): never a red error, never a toast |
| Dates | `formatDate`: "12 Mar 2026". With time, `formatDateTime`. Relative time ("3 h ago", `relativeTime`) only for recent activity (last sign-in, a job, a file just generated), with the exact time as the tooltip |
| Money | `formatMoney`: Indian grouping, two decimals in tables, no symbol. The rupee sign only on headline figures (`MetricCard`, a sentence), in whole rupees with the exact figure as the tooltip. A zero in a column that does not apply to the row (the payment of a receipt) is left blank |
| Percentages | `formatPct`: two decimals, in tables and in ranges ("1.00% to 2.00%"). Rule sentences in prose keep the number as it was entered |
| Capitalisation | Sentence case for every title, label, button, tab and column heading. No all-caps |
| Icons | lucide, 16px (14 in small buttons), 1.75 stroke. `Plus` creates, `Pencil` edits, `Trash2` deletes, `Download` exports, `RotateCw` refreshes, `Play` runs, `Check` approves, `MoreHorizontal` opens a row menu |
| Help | What everyone must read goes under the control (`help`). An explanation some will want is a `helpTip` on the `Field`: a "?" beside the label |
| Validation | Shown after the user has typed in the form or tried to save, not on a form that has just opened |

## Components: `ui/`

```js
import { Button, DataTable, Field, PageHeader, TextInput, useToast } from '../../ui';
```

Each component has a doc comment above it in `ui/*.jsx` with every prop; `/styleguide`
shows it live. All form controls are controlled and call `onChange` with the **value**,
not the event.

| Group | Components |
|---|---|
| Actions | `Button`, `LinkButton`, `IconButton`, `DropdownMenu` + `MenuItem` / `Submenu` / `MenuSeparator` / `MenuLabel`, `CopyButton` |
| Forms | `Field`, `TextInput`, `NumberInput`, `DateInput`, `DateRangeField`, `Select`, `Textarea`, `Checkbox`, `Switch`, `SearchInput`, `SegmentedControl`, `RefPicker`, `DropZone`, `FormGrid`, `FormRow`, `FormSection`, `FormActions` |
| Tables | `DataTable`, `RowCard`, `Pagination`, `CellInput`, `CellSelect`, `BulkBar` |
| Page structure | `PageHeader`, `FilterBar`, `FilterChip`, `Toolbar`, `ToolbarSpacer`, `Tabs`, `MetricRow`, `MetricCard`, `Card`, `CardHeader`, `CardBody`, `CardFooter`, `Section`, `SplitPane`, `Collapsible`, `Accordion`, `KeyValue`, `DescriptionList`, `Timeline`, `Stepper` |
| Things that float | `Dialog`, `ConfirmDialog`, `Popover`, `Tooltip`, `useToast`, `useFloating` |
| Status and feedback | `StatusBadge`, `Badge`, `Banner`, `BannerStack`, `EmptyState`, `ErrorState`, `Spinner`, `Skeleton`, `SkeletonText`, `SkeletonTable`, `Avatar`, `Kbd`, `ProgressBar`, `StackedBar`, `Swatch`, `RelativeTime` |
| Numbers | `Money`, `Num`, `Delta` |
| Charts | `ChartFrame`, `ChartTooltip`, `chartTheme()`, `compactNumber()`, `seriesColor()` |
| Helpers | `cx()`, `statusTone()`, `useFieldProps()`, `useFieldLabelId()`, `useLookup()`, `Highlight`, `useBreadcrumb()`, `useMediaQuery()`, `useMenu()`, `relativeTime()` / `relativeDay()` / `exactTime()` (from `lib/format.js`) |

### Replacing a legacy pattern

Whatever a screen used to build by hand has a component now. Look here before writing CSS.

| The screen has | Use |
|---|---|
| A `.panel` box | `<Card padded>`, `<Card title>`, `<FormSection>` |
| `className="num"` cells, hand-aligned figures | a column `format`, or `<Money>` / `<Num>` |
| Inputs inside a table (`.wc-input` in a `td`) | `<CellInput>`, `<CellSelect>` in a column's `render` |
| A label/value list down a detail page | `<DescriptionList>` (rows) or `<KeyValue>` (grid) |
| A history or audit list | `<Timeline>` |
| "3 hours ago" | `<RelativeTime value>`; plain strings: `relativeTime()` in `lib/format.js` |
| A file input | `<DropZone>` |
| "N selected" above a custom grid | `<BulkBar>` (a `DataTable` has `bulkActions`) |
| A main column and a side column | `<SplitPane aside>` |
| A section that opens and closes | `<Collapsible>`, `<Accordion>` |
| A code with a copy button | `<CopyButton value>{code}</CopyButton>` |
| From and to dates | `<DateRangeField>` |
| A button beside labelled fields (a `margin-top: 26px`) | `<FormRow actions>` |
| Several banners | `<BannerStack>` |
| A wide table on a phone | `mobileCard` + `<RowCard>`, or column `hideBelow` / `pin` |
| A row that opens to show more | `renderExpanded` on `DataTable` |
| A long cell that widens the table | column `truncate` |
| Your own floating list or panel | `useFloating(open, anchorRef, floatRef, { matchWidth: true })` |

### Page structure

**PageHeader** is the title row; it also sets the browser tab title and the last breadcrumb.

```jsx
<PageHeader
  title="Fee templates"
  description="Rules used to bill each account."
  icon={FileStack}                                      // optional: a small tile before the title (or avatar={<Avatar … />})
  status={<StatusBadge status="pending" />}
  actions={<Button variant="primary" icon={Plus}>New fee template</Button>}
  back={{ to: '/fees', label: 'fees' }}                 // optional: renders "Back to fees"
  meta={<span>Updated 12 Mar 2026</span>}               // optional quiet line
>
  <Tabs … />                                            {/* optional: tabs attached to the header */}
</PageHeader>
```

The last breadcrumb in the top bar is the header's title, so a detail page shows the
record's name there. A page that has no header yet, or wants a shorter crumb, calls
`useBreadcrumb(account?.name)`; the crumb and the tab title are cleared on navigation.

**FilterBar**, **FilterChip**: see recipe 1. A chip has three more shapes: with children
it opens a popover for any control (`padded={false}` for edge-to-edge content); with
neither options nor children it only shows what is set (`valueLabel`, `onClear`); with
`pressed` / `onToggle` it is an on/off switch (`count` adds a number). **Toolbar** / **ToolbarSpacer** remain for a
row of controls that are not filters (a layout switch, a "combine" checkbox).

**Tabs**: you render the panel for the selected id.

```jsx
<Tabs value={tab} onChange={setTab} tabs={[{ id: 'lots', label: 'Tax lots' }, { id: 'income', label: 'Income', count: 4, icon: Coins }]} />
{tab === 'lots' ? <Lots /> : <Income />}
```

Tabs that do not fit move into a "More" menu at the end of the strip; the selected tab
always stays visible. Left/Right walk through every tab, Home/End jump. `overflow="scroll"`
gives a strip that scrolls sideways instead.

**MetricRow**, **MetricCard**: headline figures (`Stat` / `StatRow` are the old names).

```jsx
<MetricRow>
  <MetricCard label="Market value" icon={Wallet} value={formatMoney(s.market_value, { decimals: 0 })} delta="+1.45%" hint="since 31 Oct 2026" />
  <MetricCard label="Unrealized gain" value={formatMoney(s.gain, { sign: true })} signValue={s.gain} hint="Since inception" />
  <MetricCard label="Open breaks" value="6" delta="-2" deltaTone="positive" to="/reconciliation" />
</MetricRow>
```

`delta` is a short figure ("+1.45%") drawn as a chip with an arrow, or a node (`<Delta />`);
`deltaTone` overrides the tone the sign implies; `signValue` colours the value itself by
its sign (gains and losses); `tone` (`positive`, `negative`, `warning`, `info`, `muted`)
colours it as a state (`tone={breaches ? 'negative' : undefined}`);
`to` makes the card a link; `onClick` makes it a button and `selected` marks the one in
force; children sit under the value (a `ProgressBar`, a sparkline); `loading` shows a
skeleton of the same height (`loadingFoot` when the hint line is not known yet); `size="lg"`
is the 28px headline. `MetricRow columns={n}` is the most columns there will be: fewer
under 1100px and 900px, always two on a phone. The row keeps 16px under it.

**Card**, **Section**

```jsx
<Card title="Bank details" description="Used for redemptions" actions={<Button size="sm">Edit</Button>}>…</Card>
<Card title="Top holdings" flush footer="Showing 10 of 62"><DataTable frame={false} density="compact" … /></Card>
<Card padded>A plain padded box.</Card>
<Card><CardHeader title="…" divided /><CardBody>…</CardBody><CardFooter>…</CardFooter></Card>
<Section title="Joint holders" actions={<Button size="sm" icon={Plus}>Add holder</Button>}><DataTable … /></Section>
```

**KeyValue**: label and value pairs for a detail view.

```jsx
<KeyValue columns={3} items={[
  { label: 'Account code', value: account.code, mono: true },
  { label: 'Opened', value: formatDate(account.opened_on) },
  { label: 'Closed', value: formatDate(account.closed_on), hidden: !account.closed_on },
]} />
<KeyValue card title="Record history" layout="rows" items={…} />     // label left, value right, in a card
```

**Stepper**: see recipe 5. `complete` ticks every step once the flow has finished.

**DescriptionList**, **Timeline**, **SplitPane**, **Collapsible**, **Accordion**

```jsx
<DescriptionList items={[
  { label: 'ISIN', value: s.isin, mono: true, copy: true },         // copy: a copy button
  { label: 'Face value', value: formatMoney(s.face_value), help: 'Per unit' },
  { label: 'Registrar', value: s.registrar_name, action: <Link to="…">Change</Link> },
]} />                                                               // variant: 'divided' | 'plain' | 'striped'; dense; labelWidth
<Timeline items={[
  { id: 2, title: 'Approved', actor: 'Asha Menon', time: row.approved_at, tone: 'positive', icon: Check },
  { id: 1, title: 'Created', description: 'From an import', actor: 'Test operator', time: row.created_at },
]} />                                                               // time: a timestamp (shown relative) or a node
<SplitPane aside={<Card title="Record history">…</Card>} asideWidth={300}>…main column…</SplitPane>
<Collapsible title="Advanced settings" description="Rarely changed" defaultOpen={false}>…</Collapsible>
<Accordion defaultOpen={['fees']} items={[{ id: 'fees', title: 'Fees', count: 3, content: <Fees /> }, …]} />
```

`SplitPane` is one column under 1100px; its aside is sticky unless `sticky={false}`.

### Tables

**DataTable**: every list uses it.

```jsx
<DataTable
  columns={[
    { key: 'trade_date', label: 'Trade date', format: 'date', sortable: true, width: 120 },
    { key: 'security_name', label: 'Security', sortable: true },
    { key: 'isin', label: 'ISIN', mono: true },
    { key: 'quantity', label: 'Quantity', format: 'qty' },
    { key: 'amount', label: 'Amount', format: 'money' },
    { key: 'gain', label: 'Gain', format: 'money', signed: true },
    { key: 'status', label: 'Status', format: 'status' },
  ]}
  rows={data?.rows}
  rowKey="id"
  loading={isFetching} error={error} onRetry={refetch}
  sort={{ key: 'trade_date', dir: 'desc' }}
  onSort={(key, dir) => setSort({ key, dir })}
  onRowClick={(row) => navigate(`/transactions/${row.id}`)}
  rowActions={(row) => <IconButton icon={Undo2} label="Reverse" size="sm" onClick={() => reverse(row)} />}
  totals={{ security_name: 'Total', amount: data?.total_amount }}
  selectable selected={selected} onSelectedChange={setSelected}
  bulkActions={(keys) => <Button size="sm" onClick={() => exportRows(keys)}>Export selected</Button>}
  groupBy="asset_class"
  footer={<Pagination page={page} pageSize={pageSize} total={data?.total} onPageChange={setPage} onPageSizeChange={setPageSize} />}
  empty={{ icon: ArrowLeftRight, title: 'No trades in this period', description: 'Widen the dates or change the coverage.' }}
/>
```

- Column keys: `key`, `label`, `align`, `width`, `format`, `render`, `sortable`, `signed`,
  `mono`, `wrap`, `className`, `cellClassName(row)`, `truncate` (true or a width in px:
  an ellipsis and the whole text as a tooltip; a plain text column, one with no `format`,
  `render`, `width`, `mono` or `wrap`, is cut at 320px without being asked, and
  `truncate: false` turns that off), `hideBelow` (a width in px under which the
  column is left out; rounded up to 480, 640, 900, 1100 or 1340), `pin: 'left'` (stays in
  view while the table scrolls sideways; give pinned columns a numeric `width`).
- `format`: `'money'`, `'qty'`, `'pct'`, `'date'`, `'datetime'`, `'boolean'`, `'status'`,
  or `(value, row) => node`. The numeric ones right-align by themselves. `render(row)`
  replaces the cell entirely.
- Sorting is the server's job: `onSort` hands you the next `(key, dir)`; send them as
  `sort` and `dir`. Only columns marked `sortable` get a sort button.
- `rowActions(row)` renders at the right edge, visible on hover and keyboard focus;
  `actionsAlwaysVisible` keeps them on show. `rowClassName(row)` adds a class to a row.
- `renderExpanded(row)` gives each row a chevron that opens a full-width panel under it
  (`expanded` / `onExpandedChange` to control it, `canExpand(row)` to limit it).
- `scrollHint` is for a table the user may make wider than its frame (a column chooser):
  a pinned column's divider shows only once the table is scrolled sideways, with a soft
  shadow, and the edge that has more to show carries a shadow too.
- **Phones.** Under 640px a table scrolls sideways in its frame, with a fade at the edge
  that has more to show, and the row actions become an ordinary last column. Better: pass
  `mobileCard={(row, { cell }) => <RowCard title={row.name} subtitle={row.code} status={cell('status')} fields={[{ label: 'Amount', value: cell('amount') }]} />}`
  and the rows become a list of cards there (selection, actions, groups, totals, footer and
  the loading, empty and error states carry over). `cell(key)` is that column's formatted value.
- `totals` is keyed by column key and goes through that column's format; a word such as
  'Total' is shown as written whatever the column's format (it used to become a dash in a
  date or number column).
- `selected` is an array of row keys; `bulkActions` shows in a bar while any are selected.
- `groupBy` (a key or a function) adds group heading rows; `groupLabel(key, rows)` customises them.
- `footer` sits inside the frame (pagination, a note). `density="compact"` gives 30px rows;
  `frame={false}` drops the border for a table inside a `Card flush`.
- The table scrolls inside its own frame so the header stays in view. `maxHeight`
  changes the cap (`maxHeight="none"` lets a short table grow with the page).
- Links and buttons inside a row do not trigger `onRowClick`.

**Editable grids**: `<CellInput>` and `<CellSelect>` in a column's `render` (frameless until
hovered or focused; Up/Down move along the column, Enter moves down; give each an
`aria-label`). **BulkBar** is the selection bar for a grid that is not a `DataTable`:
`<BulkBar count={n} noun="order" onClear={…}>…buttons…</BulkBar>`.

**Pagination**: pass it as the table's `footer` (or place it straight after the table; it
joins the frame either way).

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
  <Field label="Notes" span="full" optional><Textarea value={v.notes} onChange={...} rows={4} /></Field>
</FormGrid>
```

| Component | Value | Notes |
|---|---|---|
| `TextInput` | string | `type` passes through (`password`, `email`) |
| `NumberInput` | decimal **string** | `integer` for whole numbers, `allowNegative={false}`; strips pasted commas |
| `DateInput` | `'YYYY-MM-DD'` or `''` | `min`, `max` pass through; `inline` makes it only as wide as a date; `size="sm"` |
| `DateRangeField` | `{ from, to }` | two dates in one frame; `presets={[{ label, from, to }]}`, `min`, `max` |
| `DropZone` | `onFiles(File[])` | `accept`, `multiple`, `files` + `onRemove` to list them, `title`, `hint`, `busy`, `error`, `compact` |
| `Select` | the option's `value` | `placeholder` adds an empty first option that yields `''` |
| `Checkbox` | boolean | `label` beside the box, optional `description` under it |
| `Switch` | boolean | for a setting that applies at once; `label`, `description` |
| `Textarea` | string | `rows` |
| `SearchInput` | string | leading icon, clear button, Escape clears; `className` sets the width; `shortcut` shows a key hint |
| `SegmentedControl` | the option's `value` | 2 to 5 options `{ value, label, icon? }`; `size="sm"`; as wide as its options (`block` to stretch); named by its `Field` |
| `RefPicker` | id or `null` | see below |
| `FormGrid` | | `columns` 1 to 4; `span="full"` or `span={2}` on a `Field` |
| `FormRow` | | labelled fields and `actions` (buttons) on one line, the buttons level with the inputs |
| `FormSection` | | a card of fields: `title`, `description`, `columns`, `actions`, `tone="danger"` |
| `FormActions` | | the form's buttons: children right-aligned, `start` at the left. It sticks to the bottom of the window on a tall form and rests under the last section on a short one; `sticky={false}` inside a dialog or card |

A required field shows a red asterisk; screen readers hear "(required)". `optional` adds a
quiet "Optional". `helpTip="…"` puts a small "?" right beside the label that shows the text
on hover and keyboard focus (and describes the control for a screen reader): for the
explanation some users will want, where `help` under the control would be too much.

**RefPicker** searches `GET /api/<resource>?lookup=1&q=` as the user types. The list is a
popover and the typed letters are highlighted in each match.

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

Up/Down move, Enter chooses, Escape closes. The list is in the top layer: a scrolling
dialog body or table frame never clips it, and it opens upwards when there is no room
below. If you do not pass `label`, the picker
fetches `GET /api/<resource>/<id>` and shows `labelField` (default `name`).
`useLookup(resource, q)` is the same search as a hook, for custom pickers.

Saving, with server validation shown against the fields:

```jsx
const toast = useToast();
const save = useMutation({
  mutationFn: (body) => api.post('/fee-templates', body),
  onSuccess: () => { toast.success('Fee template saved'); navigate('/fees/templates'); },
  onError: (error) => { setErrors(fieldErrors(error)); setFormError(errorMessage(error)); },
});
<Button type="submit" variant="primary" busy={save.isPending}>Save fee template</Button>
```

### Actions

**Button**, **LinkButton**, **IconButton**

```jsx
<Button variant="primary" onClick={run} busy={running}>Run report</Button>
<Button onClick={cancel}>Cancel</Button>                      // secondary is the default
<Button variant="ghost" size="sm">Clear filters</Button>
<Button variant="danger" icon={Trash2} onClick={ask}>Delete template</Button>
<Button onClick={run} disabledReason={permission.reason}>Run day</Button>   // not allowed for this user: inert, focusable, says why
<LinkButton to="/fees/templates/new" variant="primary" icon={Plus}>New fee template</LinkButton>
<IconButton icon={Pencil} label="Edit template" onClick={edit} />        // label = name and tooltip
<IconButton icon={Bell} label="Alerts" to="/alerts" />                   // a link
```

Variants: `primary` (near-black; near-white in dark), `secondary`, `ghost`, `danger`.
Sizes: `md` (32px), `sm` (28px). `icon` / `iconRight` take a lucide icon component.
`type` defaults to `"button"`; pass `type="submit"` in a form.

**DropdownMenu**

```jsx
<DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label="More actions" />}>
  <MenuLabel>Fee run 11</MenuLabel>
  <MenuItem icon={Pencil} onSelect={edit} shortcut="E">Edit</MenuItem>
  <MenuItem icon={FileText} to="/fees/runs/11/invoices">Open invoices</MenuItem>
  <MenuItem icon={Sun} checked={theme === 'light'} onSelect={() => setTheme('light')} keepOpen>Light</MenuItem>
  <MenuSeparator />
  <MenuItem icon={Trash2} danger onSelect={ask}>Delete</MenuItem>
</DropdownMenu>
```

`<Submenu label="Move to" icon={FolderInput}>…MenuItems…</Submenu>` inside a menu opens a
second menu beside its item (Right opens, Left or Escape closes). Menus and popovers flip
and shift to stay on screen and scroll inside when they are too tall.

**CopyButton**: `<CopyButton value={s.isin} label="Copy ISIN">{s.isin}</CopyButton>` (the code,
then the icon), or without children for the icon alone.

**Dialog**, **ConfirmDialog**: see recipe 6. **Popover**:

```jsx
<Popover trigger={<Button icon={Columns3}>Columns</Button>} label="Choose columns" align="end" width={260}>
  {({ close }) => <ColumnChooser onDone={close} />}
</Popover>
```

**Tooltip**: `<Tooltip content="Recalculate" shortcut="R"><Button …/></Tooltip>`. It describes;
it is never the only name of a control.

**useToast**: `toast.success(text)`, `toast.error(text)`, `toast.info(text)`, each with
optional `{ description, action: { label, onClick } }`. Errors stay until dismissed.
`ToastProvider` is already mounted in `App.jsx`. A toast raised while a dialog is open
shows above the dialog and can be clicked (see "Layers" in `docs/design.md`).

**useFloating** positions your own floating element the way the built-in ones are:
`useFloating(open, anchorRef, floatRef, { side: 'bottom', align: 'start', matchWidth: true })`
on an element with `position: fixed` (top layer, flip, shift, max-height, follows scrolling).

### Status and feedback

```jsx
<StatusBadge status={row.approval_status} />                 // pill with a dot; tone from the status
<StatusBadge status="queued" label="Queued for tonight" />
<Badge tone="info">Beta</Badge>   <Badge tone="positive" dot>Live</Badge>   <Badge icon={Lock}>Read only</Badge>
<Banner tone="warning" title="Waiting for your decision" actions={<Button size="sm" variant="primary">Approve</Button>}>…</Banner>
<EmptyState icon={FileStack} title="No fee templates yet" description="Create one, then link it to accounts."
            action={<LinkButton to="/fees/templates/new" variant="primary">New fee template</LinkButton>} />
<ErrorState error={query.error} onRetry={query.refetch} />
<Skeleton width={160} height={20} />   <SkeletonText lines={3} />   <SkeletonTable rows={6} columns={4} />
<Spinner label="Checking your session" />
<Avatar name="Asha Menon" size={24} />   <Avatar name={firm.name} square />
<Kbd>⌘K</Kbd>
<ProgressBar value={7} max={12} label="Steps complete" showValue />
<StackedBar label="Allocation" legend segments={[{ key: 'EQ', label: 'Equity', value: '62.5' }, …]} />
```

`Banner` tones: `info`, `warning`, `error`, `success`, `neutral`; `onDismiss` adds a close
button; errors are announced; `wide` lifts the 960px cap. Several banners go in a
`<BannerStack>`. `Badge` and `StatusBadge` take a `tooltip`. `ProgressBar hideLabel` is the
bare bar for a table cell; a bar with no label to show takes an `aria-label`.
`<NoAccess reason={permission.reason} />` is the answer to a 403 (a lock, "You do not have
access to this", why): `ErrorState` draws it by itself for a 403, and leaves out the retry
for a 404. `STATUS_TONES` is the status-to-tone table behind `StatusBadge`;
`ui/feedback.test.jsx` lists every status the server can send and fails when one is missing. `<RelativeTime value={row.updated_at} />` is "3 h ago" with the
exact time as its tooltip.

### Numbers

```jsx
<Money value={row.market_value} />
<Money value={row.gain} signed showPlus />
<Money value={row.gain} signed showPlus arrow />   // leading arrow by sign
<Money value={total} currency="INR" />
<Num value={row.quantity} />                       // quantity
<Num value={row.return_pct} format="pct" signed showPlus />
<Delta value={row.change_pct} />                   // chip: arrow + figure, coloured by sign
<Delta value="-2" format="qty" invert label="breaks" />
```

### Charts

`chartTheme()`, `ChartFrame`, `ChartTooltip`, `compactNumber`: see recipe 7.

## The shell: `shell/`

Routes render inside `AppShell`: the sidebar, the 48px top bar, and the page in `<main>`,
which is the scrolling element (so `position: sticky; bottom: 0` works for `FormActions`).

- **Sidebar** (`Sidebar.jsx`): the firm, a Search button, the nav groups with an icon per
  link, and the user menu (Change password, Theme, Style guide for administrators, Sign
  out). Groups collapse and remember it; Reference and Administration start collapsed. `[`
  collapses the sidebar to a 52px icon rail. Under 900px it is a drawer.
- **Icons** (`navIcons.js`): one lucide icon per link path, with the group's icon as the
  fallback. **When you add a page, add its path there.**
- **Top bar** (`TopBar.jsx`): breadcrumbs (group › link › the `PageHeader` title), the
  coverage and as-of pills, approvals and alerts with their counts, the theme switch.
- **Command menu** (`CommandMenu.jsx`): Cmd/Ctrl+K or `/`. Pages (every nav link),
  actions, clients and securities. New nav links appear in it by themselves; a page that is
  not a nav link (Account security, `/account/security`) is listed as an action.
- **Theme** (`lib/theme.jsx`): `const { theme, resolved, setTheme, toggle } = useTheme()`.
  `theme` is `'system' | 'light' | 'dark'`; `resolved` is what is on screen. Components
  rarely need it: write CSS with tokens and the theme takes care of itself.
- **Keyboard** (`Shortcuts.jsx`): `?` opens the list of shortcuts (also in the user menu);
  `g` then `h` / `t` / `p` / `r` goes to Home, Transactions, Portfolio holdings, Reports.
  In the command menu a leading `>` shows actions only.
- **Progress** (`TopProgress.jsx`): a slim bar under the top bar while any query or
  mutation is running. A query that polls in the background sets `meta: { background: true }`
  to stay out of it. Pages show skeletons, never a full-page spinner.
- **Errors**: unknown addresses render `NotFound` inside the frame; a page that throws
  while rendering is caught by an `ErrorBoundary` around the page (the frame stays, with a
  Reload), and one around the whole app covers the rest.
- **Session**: a 401 ends the session; a toast says so and the sign-in page returns the
  user to where they were (`/login?return_to=…`, checked by `lib/returnTo.js`: paths inside
  the app only). Use `safeReturnPath(value, fallback)` for any `return_to` you read yourself.
- **Loading**: the sign-in page ships without the application; everything behind it
  (`shell/AuthedApp.jsx`: the frame, every module, the CRUD screens) is one chunk fetched
  on demand, the style guide another, and the libraries are separate cached chunks (see
  `vite.config.js`).
- `Rail` and `ContextBar` are the old names of `Sidebar` and `TopBar` and still export.

## Pieces shared by modules

### Account page tabs: `modules/clients/accountTabs.js`

The account page (`/clients/accounts/:id`) is extended without editing the clients module.
Call `registerAccountTab` at import time from your module's `index.jsx`:

```jsx
import { registerAccountTab } from '../clients/accountTabs.js';

registerAccountTab({
  key: 'fees',                               // unique; also the ?tab= value in the URL
  label: 'Fees',
  order: 16,                                 // optional; see the order below. Default 100
  count: (account) => undefined,             // optional badge beside the label
  render: ({ account, refetch }) => <AccountFees accountId={account.id} />,
});
```

`account` is the object from `GET /api/accounts/:id/full`; `refetch()` reloads it. Link
straight to a tab with `/clients/accounts/12?tab=fees`.

Order: Overview is 10; the working tabs take 11 to 19 (Holdings 11, Transactions 12,
Performance 13, Model and drift 14, Units 15, Fees 16, Notes and tasks 17); the account's
set-up tabs are 20 to 70 (holders, bank and custody, benchmarks, commitments, documents,
history). The strip shows what fits and puts the rest under "More" (`Tabs`), so the tabs
people open every day must come first.

### Pickers, date ranges and book tables: `modules/transactions/index.jsx`

The transactions module exports the pieces other modules reuse (the portfolio, accounting,
orders and fees screens do). Import them from `../transactions/index.jsx`.

```jsx
import { AccountPicker, DateRange, LedgerTable, SecurityPicker, ledgerCsv, saveCsv } from '../transactions/index.jsx';

<AccountPicker value={accountId} onChange={(id, account) => setAccountId(id)} />
<SecurityPicker value={securityId} onChange={(id, security) => setSecurityId(id)} families={['debt', 'deposit']} />
<DateRange label="Trade date" value={range} onChange={setRange} today={coverage.as_of || firm.processing_date} allowAll />
<LedgerTable caption="Bank book" data={book.data} loading={book.isFetching} options={{ signed: ['gain'], group: { by: 'account_id' } }} />
<Button onClick={() => saveCsv('bank-book.csv', ledgerCsv(book.data))}>Export CSV</Button>
```

| Export | What it is |
|---|---|
| `AccountPicker` | Search-as-you-type account picker over `GET /api/clients/search`; only accounts the user may see. `onChange(id, { id, code, name, status })`; accounts that are not active say so in the list. `selected` saves the label lookup |
| `SecurityPicker` | Security picker over `GET /api/securities/search`; each match shows ISIN and latest price. `onChange(id, { id, code, name, isin, family, price, price_date })`. `families` limits the matches |
| `SearchPicker` | The combobox both are built on: pass `search(text, { signal })`, `resolve(id)`, `labelOf(option)`, `renderOption(option)` |
| `DateRange` | Preset, from and to in one control. `value` / `onChange` are `{ from, to }`. Presets: this month, last month, this quarter, financial year to date, last financial year, custom; `allowAll` adds "All dates"; `today` sets the date the presets are worked out from |
| `LedgerTable` | Renders the shape every book and valuation route returns, `{ columns: [{ key, label, type? }], rows, totals, groups? }`, with group headings, opening and subtotal lines and totals, formatting each column by its `type`. `options`: `columns` (a column may carry `title`, the full name of a shortened heading), `hide`, `signed`, `format`, `group`, `totals` (see the comment above the component); `className` on the frame |
| `ledgerCsv(data, options)`, `toCsv(columns, rows)`, `saveCsv(filename, text)` | The same book, or any rows, as a CSV download |
| `safeCell(value)`, `toTsv(lines)` | Every CSV or tab-separated text built in the browser goes through `safeCell`: a cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return and is not a plain number gets a leading apostrophe, so a spreadsheet does not run it as a formula. `toCsv` does it for you; use `toTsv` for text meant for the clipboard. Do not build CSV by hand elsewhere |
| `formatByType(value, type)` | Formats by the server's column type (`money`, `quantity`, `price`, `date`, `integer`, `percent`) |
| `ReverseDialog`, `TransactionList` | The reversal dialog and the transaction search table (`accountId` fixes it to one account) |
| `presetRange`, `financialYear`, `fyLabel`, `addDays`, `addMonths`, `daysBetween` | Date helpers on `'YYYY-MM-DD'` strings; the financial year runs 1 April to 31 March |

Pickers and `DateRange` work inside a `Field` and in a `Toolbar`; give them an `aria-label`
when there is no `Field` label. `modules/transactions/README.md` has the full list.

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
