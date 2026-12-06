# transactions (web)

Screens: transaction search (`/transactions`), entry (`/transactions/new`, prefill with
`?account_id=&security_id=&type=`), detail with Reverse and Amend (`/transactions/:id`,
`/transactions/:id/amend`) and quick batch entry (`/transactions/batch`). The module also
registers a "Transactions" tab on the account page.

## Shared pieces

Import from `../transactions/index.jsx` (the portfolio and accounting modules do the same).

| Export | What it is |
|---|---|
| `AccountPicker` | Search-as-you-type account picker over `GET /api/clients/search` (only accounts the user may see). `value` is the account id; `onChange(id, { id, code, name })`. Optional `selected` saves the label lookup. |
| `SecurityPicker` | Security picker over `GET /api/securities/search`; each match shows code, name, ISIN and latest price. `onChange(id, { id, code, name, isin, family, price, price_date })`. `families={['debt', 'deposit']}` limits the matches. |
| `SearchPicker` | The combobox both are built on: pass `search(text, { signal })`, `resolve(id)`, `labelOf(option)`, `renderOption(option)`. |
| `DateRange` | One compact button that names the period and opens a popover with the presets and the from and to dates. `value` / `onChange` are `{ from, to }`. Presets: this month, last month, this quarter, financial year to date, last financial year. `allowAll` adds "All dates". `today` sets the date presets are worked out from. On a list page put `DateRangePanel` (from `DateRange.jsx`) inside a `FilterChip` instead, as the transaction list does. |
| `LedgerTable` | Renders the books shape `{ columns: [{ key, label, type? }], rows, totals, groups? }` in the same frame as `DataTable` (sticky header, totals pinned at the foot) with group headings, opening and subtotal lines, totals and extra lines. `frame={false}` and `density="compact"` are for a table inside a `Card flush`; `empty` takes `{ icon, title, description, action }`. See the comment above the component for `options`. |
| `ledgerCsv(data, options)` | The same book as CSV text. |
| `formatByType(value, type)` | Formats by the server's column type (`money`, `quantity`, `price`, `date`, `integer`, `percent`). |
| `TransactionList` | The search table; `accountId` fixes it to one account. |
| `ReverseDialog` | Reason, consequence and `POST /api/transactions/:id/reverse`. Props `txn`, `open`, `onClose`, `onDone`. |
| `financialYear`, `fyLabel`, `fyStartYear`, `presetRange`, `lookbackRange`, `addDays`, `addMonths`, `daysBetween`, `RANGE_PRESETS` | Date helpers on `'YYYY-MM-DD'` strings. The Indian financial year runs 1 April to 31 March. |
| `toCsv(columns, rows, extraLines?)`, `saveCsv(filename, text)` | Client-side CSV. Every cell is neutralised against spreadsheet formulas (`safeCell`). |
| `safeCell(value)`, `toTsv(lines)` | The neutralising itself, and tab-separated text for the clipboard built with it. |

Pickers work inside a `Field`, and inside a `FilterChip` on a list page (see the transaction
list); give them an `aria-label` when there is no `Field` label. `DateRange` goes straight into
a `FilterBar`.

## Notes

- `lib/decimal.js` does exact arithmetic on decimal strings (BigInt), for the few sums the
  screens work out themselves: gross = quantity x price, shares of a total, filtered totals.
  Everything else is the server's figure.
- `lib/txnTypes.js` groups the types from `GET /api/txn-types` into the entry families and
  decides which fields a type shows from its flags. Only `manual_entry` types are offered.
- The entry form sends `gross_amount` only when it is the amount itself (no quantity) or the
  user typed over quantity x price; otherwise the server works it out.
- "Save and add another" keeps the account, trade date, broker, family and type.
- The batch grid checks each row on its own with the preview route, so a sell that depends on
  a buy in the same batch shows as refused until the buy is saved.

- The entry form shows "of which transaction tax (STT) / stamp duty / GST" under Taxes on purchases and
  sales. Taxes may be left blank: the server adds the three up. The help under the transaction tax says
  how the chosen account books it.
- The settle date is never filled in silently. While it is empty the form shows the usual date for the
  instrument (`GET /transactions/settlement-date`) with a "Use usual date" button.
- A trade date inside a closed period is flagged on the field before anything is sent.
- `TransferPage` (`/transactions/transfer`) posts a transfer between two accounts; `UnsettledTrades`
  (`/transactions/unsettled`) lists trades waiting for their settlement date, for the current coverage.
