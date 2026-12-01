import { formatDate, formatMoney, formatQty, signClass } from '../../lib/format.js';
import { Spinner } from '../../ui';
import { add, sub, sum } from './lib/decimal.js';
import { plainError } from './lib/payload.js';

const TERM = { short: 'Short term', long: 'Long term' };

/** Lots a transaction opens: used by the entry preview and the detail page. */
export function LotsOpened({ lots }) {
  return (
    <table className="transactions-mini">
      <thead>
        <tr>
          <th scope="col">Acquired</th>
          <th scope="col" className="num">Quantity</th>
          <th scope="col" className="num">Cost per unit</th>
          <th scope="col" className="num">Cost</th>
        </tr>
      </thead>
      <tbody>
        {lots.map((lot, index) => (
          <tr key={lot.id ?? index}>
            <td>
              {formatDate(lot.acquired_date)}
              {lot.side === 'short' ? <span className="muted"> short</span> : null}
            </td>
            <td className="num">{formatQty(lot.quantity_open)}</td>
            <td className="num">{formatQty(lot.cost_per_unit, { minDecimals: 2 })}</td>
            <td className="num">{formatMoney(lot.cost_total)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Lots a transaction closes, with the gain or loss and holding period of each. */
export function LotsClosed({ closures }) {
  const many = closures.length > 1;
  return (
    <table className="transactions-mini">
      <thead>
        <tr>
          <th scope="col">Acquired</th>
          <th scope="col" className="num">Quantity</th>
          <th scope="col" className="num">Cost</th>
          <th scope="col" className="num">Proceeds</th>
          <th scope="col" className="num">Gain or loss</th>
          <th scope="col">Term</th>
        </tr>
      </thead>
      <tbody>
        {closures.map((c, index) => (
          <tr key={c.id ?? index}>
            <td>{formatDate(c.acquired_date)}</td>
            <td className="num">{formatQty(c.quantity)}</td>
            <td className="num">{formatMoney(c.cost)}</td>
            <td className="num">{formatMoney(c.proceeds)}</td>
            <td className={`num ${signClass(c.gain)}`}>{formatMoney(c.gain, { sign: true })}</td>
            <td>
              {TERM[c.term] || c.term}
              <span className="muted"> {formatQty(c.holding_days)} days</span>
            </td>
          </tr>
        ))}
      </tbody>
      {many ? (
        <tfoot>
          <tr>
            <td>Total</td>
            <td className="num">{formatQty(sum(closures, 'quantity'))}</td>
            <td className="num">{formatMoney(sum(closures, 'cost'))}</td>
            <td className="num">{formatMoney(sum(closures, 'proceeds'))}</td>
            <td className={`num ${signClass(sum(closures, 'gain'))}`}>{formatMoney(sum(closures, 'gain'), { sign: true })}</td>
            <td />
          </tr>
        </tfoot>
      ) : null}
    </table>
  );
}

/** Debit and credit entries with totals that visibly agree. */
export function LedgerEntries({ entries }) {
  const debit = sum(entries, 'debit');
  const credit = sum(entries, 'credit');
  const zero = (v) => /^-?0*\.?0*$/.test(String(v));
  return (
    <table className="transactions-mini">
      <thead>
        <tr>
          <th scope="col">Ledger account</th>
          <th scope="col" className="num">Debit</th>
          <th scope="col" className="num">Credit</th>
        </tr>
      </thead>
      <tbody>
        {entries.map((e, index) => (
          <tr key={e.id ?? index}>
            <td>{e.ledger_account_name || e.ledger_account}</td>
            <td className="num">{zero(e.debit) ? '' : formatMoney(e.debit)}</td>
            <td className="num">{zero(e.credit) ? '' : formatMoney(e.credit)}</td>
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr>
          <td>{formatMoney(debit) === formatMoney(credit) ? 'Total, debits equal credits' : 'Total, out of balance'}</td>
          <td className="num">{formatMoney(debit)}</td>
          <td className="num">{formatMoney(credit)}</td>
        </tr>
      </tfoot>
    </table>
  );
}

/**
 * The live summary beside the entry form.
 *   missing    labels of fields still needed before a preview can run
 *   loading    a preview request is in flight
 *   error      the server's refusal (business rule or validation)
 *   result     { txn, lots, closures, ledger } from POST /api/transactions/preview
 *   cash       the account's cash balance before this entry (decimal string) or null
 *   cashBase   in amend mode, the original's net amount, taken out before adding the new one
 */
export function PreviewPanel({ missing = [], loading, error, result, cash, cashBase, amending = false }) {
  const problem = plainError(error);
  let content;
  if (missing.length) {
    content = <p className="muted">Fill in {missing.join(', ').toLowerCase()} to see what this entry will do.</p>;
  } else if (problem && amending) {
    // The preview route only knows how to add an entry, so it judges an amendment as if the original still stood.
    content = (
      <>
        <p>No preview for this amendment. The check treats it as an extra entry beside the original and says:</p>
        <p className="muted">{[problem.title, ...problem.lines].join('. ')}</p>
        <p>Saving checks holdings on the final state, with the original taken out, and tells you if it cannot be done.</p>
      </>
    );
  } else if (problem) {
    content = (
      <div className="transactions-preview__error" role="alert">
        <p className="transactions-preview__errortitle">{problem.title}</p>
        {problem.lines.map((text) => (
          <p key={text}>{text}</p>
        ))}
      </div>
    );
  } else if (!result) {
    content = <Spinner label="Working out the effect" />;
  } else {
    const { txn, lots = [], closures = [], ledger = [] } = result;
    const before = cash === null || cash === undefined ? null : cashBase ? sub(cash, cashBase) : cash;
    const after = before === null ? null : add(before, txn.net_amount);
    const capital = txn.capital_treatment === 'capital' && txn.native_treatment === 'cash';
    content = (
      <>
        <dl className="transactions-preview__figures">
          <div>
            <dt>Net cash effect</dt>
            <dd className={`transactions-preview__net ${signClass(txn.net_amount)}`}>{formatMoney(txn.net_amount, { sign: true })}</dd>
          </div>
          <div>
            <dt>Gross amount</dt>
            <dd className="num">{formatMoney(txn.gross_amount)}</dd>
          </div>
          {after !== null ? (
            <div>
              <dt>Cash balance after</dt>
              <dd className={`num ${signClass(after) === 'num-neg' ? 'num-neg' : ''}`}>{formatMoney(after)}</dd>
            </div>
          ) : null}
        </dl>
        {capital ? <p className="muted">Paid or received by the investor directly: no bank movement, the amount is recorded as capital.</p> : null}
        {after !== null && signClass(after) === 'num-neg' ? <p className="transactions-preview__warn">This takes the account's cash below zero.</p> : null}
        {lots.length ? (
          <section>
            <h3>{lots.length === 1 ? 'Lot that will be opened' : 'Lots that will be opened'}</h3>
            <LotsOpened lots={lots} />
          </section>
        ) : null}
        {closures.length ? (
          <section>
            <h3>{closures.length === 1 ? 'Lot that will be closed' : 'Lots that will be closed'}</h3>
            <LotsClosed closures={closures} />
          </section>
        ) : null}
        {ledger.length ? (
          <section>
            <h3>Ledger entries</h3>
            <LedgerEntries entries={ledger} />
          </section>
        ) : null}
        {amending ? <p className="muted">Worked out as a new entry beside the original. Holdings are checked on the final state when you save.</p> : null}
      </>
    );
  }
  return (
    <aside className={['transactions-preview', loading && result ? 'is-refreshing' : ''].filter(Boolean).join(' ')} aria-label="What this entry will do" aria-live="polite">
      <h2>What this entry will do</h2>
      {content}
    </aside>
  );
}
