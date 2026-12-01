import { CheckCircle2, CircleAlert, Eye } from 'lucide-react';
import { formatDate, formatMoney, formatQty, signClass } from '../../lib/format.js';
import { Badge, Banner, Card, CardBody, CardHeader, EmptyState, Skeleton, SkeletonText, Spinner, cx } from '../../ui';
import { add, sub, sum } from './lib/decimal.js';
import { plainError } from './lib/payload.js';

const TERM = { short: 'Short term', long: 'Long term' };

/** The holding period of a closed lot as a pill: long term is the favourable one, so it carries the tone. */
export function TermBadge({ term }) {
  if (!term) return null;
  return <Badge tone={term === 'long' ? 'info' : 'neutral'}>{TERM[term] || term}</Badge>;
}

/** Lots a transaction opens: used by the entry preview and the detail page. */
export function LotsOpened({ lots }) {
  return (
    <div className="transactions-mini">
      <table>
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
                {lot.side === 'short' ? <Badge className="transactions-mini__tag">Short</Badge> : null}
              </td>
              <td className="num">{formatQty(lot.quantity_open)}</td>
              <td className="num">{formatQty(lot.cost_per_unit, { minDecimals: 2 })}</td>
              <td className="num">{formatMoney(lot.cost_total)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Lots a transaction closes, with the gain or loss and holding period of each.
 * `compact` (the entry preview) puts the term under the date and leaves out proceeds (cost plus
 * gain), so the table fits a side panel.
 */
export function LotsClosed({ closures, compact = false }) {
  const many = closures.length > 1;
  const days = (c) => `${formatQty(c.holding_days)} days`;
  return (
    <div className={cx('transactions-mini', compact && 'transactions-mini--stacked')}>
      <table>
        <thead>
          <tr>
            <th scope="col">Acquired</th>
            <th scope="col" className="num">Quantity</th>
            <th scope="col" className="num">Cost</th>
            {compact ? null : <th scope="col" className="num">Proceeds</th>}
            <th scope="col" className="num">Gain or loss</th>
            {compact ? null : <th scope="col">Term</th>}
          </tr>
        </thead>
        <tbody>
          {closures.map((c, index) => (
            <tr key={c.id ?? index}>
              <td>
                {formatDate(c.acquired_date)}
                {compact ? (
                  <span className="transactions-mini__term">
                    <TermBadge term={c.term} />
                    <span className="subtle">{days(c)}</span>
                  </span>
                ) : null}
              </td>
              <td className="num">{formatQty(c.quantity)}</td>
              <td className="num">{formatMoney(c.cost)}</td>
              {compact ? null : <td className="num">{formatMoney(c.proceeds)}</td>}
              <td className={`num ${signClass(c.gain)}`}>{formatMoney(c.gain, { sign: true })}</td>
              {compact ? null : (
                <td>
                  <span className="transactions-mini__term">
                    <TermBadge term={c.term} />
                    <span className="subtle">{days(c)}</span>
                  </span>
                </td>
              )}
            </tr>
          ))}
        </tbody>
        {many ? (
          <tfoot>
            <tr>
              <td>Total</td>
              <td className="num">{formatQty(sum(closures, 'quantity'))}</td>
              <td className="num">{formatMoney(sum(closures, 'cost'))}</td>
              {compact ? null : <td className="num">{formatMoney(sum(closures, 'proceeds'))}</td>}
              <td className={`num ${signClass(sum(closures, 'gain'))}`}>{formatMoney(sum(closures, 'gain'), { sign: true })}</td>
              {compact ? null : <td />}
            </tr>
          </tfoot>
        ) : null}
      </table>
    </div>
  );
}

/** Debit and credit entries with totals that visibly agree. */
export function LedgerEntries({ entries }) {
  const debit = sum(entries, 'debit');
  const credit = sum(entries, 'credit');
  const zero = (v) => /^-?0*\.?0*$/.test(String(v));
  const balanced = formatMoney(debit) === formatMoney(credit);
  return (
    <div className="transactions-mini">
      <table>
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
            <td>
              <span className="transactions-mini__balance">
                Total
                {balanced ? (
                  <Badge tone="positive" icon={CheckCircle2}>
                    Debits equal credits
                  </Badge>
                ) : (
                  <Badge tone="negative" icon={CircleAlert}>
                    Out of balance
                  </Badge>
                )}
              </span>
            </td>
            <td className="num">{formatMoney(debit)}</td>
            <td className="num">{formatMoney(credit)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

/**
 * The live summary beside the entry form.
 *   missing    labels of fields still needed before a preview can run
 *   loading    a preview request is in flight
 *   error      the server's refusal (business rule or validation)
 *   result     { txn, lots, closures, ledger } from POST /api/transactions/preview (sent with
 *              amends_txn_id in amend mode, so it is already worked out without the original)
 *   cash       the account's cash balance before this entry (decimal string) or null
 *   cashBase   in amend mode, the original's net amount, taken out before adding the new one
 */
export function PreviewPanel({ missing = [], loading, error, result, cash, cashBase, amending = false }) {
  const problem = plainError(error);
  let content;
  if (missing.length) {
    content = (
      <CardBody>
        <EmptyState compact icon={Eye} title="Nothing to preview yet" description={`Fill in ${missing.join(', ').toLowerCase()} to see what this entry will do.`} />
      </CardBody>
    );
  } else if (problem) {
    content = (
      <CardBody>
        <Banner tone="error" title={problem.title}>
          {problem.lines.map((text) => (
            <p key={text}>{text}</p>
          ))}
        </Banner>
      </CardBody>
    );
  } else if (!result) {
    content = (
      <CardBody>
        <span className="visually-hidden" role="status">
          Working out the effect
        </span>
        <div className="stack" aria-hidden="true">
          <Skeleton width={120} height={12} />
          <Skeleton width={180} height={26} />
          <SkeletonText lines={4} />
        </div>
      </CardBody>
    );
  } else {
    const { txn, lots = [], closures = [], ledger = [] } = result;
    const before = cash === null || cash === undefined ? null : cashBase ? sub(cash, cashBase) : cash;
    const after = before === null ? null : add(before, txn.net_amount);
    const capital = txn.capital_treatment === 'capital' && txn.native_treatment === 'cash';
    const overdrawn = after !== null && signClass(after) === 'num-neg';
    content = (
      <>
        <CardBody className="transactions-preview__summary">
          <dl className="transactions-preview__figures">
            <div className="transactions-preview__hero">
              <dt>Net cash effect</dt>
              <dd className={cx('transactions-preview__net', signClass(txn.net_amount))}>{formatMoney(txn.net_amount, { sign: true })}</dd>
            </div>
            <div>
              <dt>Gross amount</dt>
              <dd className="num">{formatMoney(txn.gross_amount)}</dd>
            </div>
            {before !== null ? (
              <div>
                <dt>Cash balance now</dt>
                <dd className="num">{formatMoney(before)}</dd>
              </div>
            ) : null}
            {after !== null ? (
              <div>
                <dt>Cash balance after</dt>
                <dd className={cx('num', overdrawn && 'num-neg')}>{formatMoney(after)}</dd>
              </div>
            ) : null}
          </dl>
          {overdrawn ? <Banner tone="warning">This takes the account's cash below zero.</Banner> : null}
          {capital ? <p className="transactions-preview__note">Paid or received by the investor directly: no bank movement, the amount is recorded as capital.</p> : null}
        </CardBody>
        {lots.length ? (
          <section className="transactions-preview__block">
            <h3>{lots.length === 1 ? 'Lot that will be opened' : 'Lots that will be opened'}</h3>
            <LotsOpened lots={lots} />
          </section>
        ) : null}
        {closures.length ? (
          <section className="transactions-preview__block">
            <h3>{closures.length === 1 ? 'Lot that will be closed' : 'Lots that will be closed'}</h3>
            <LotsClosed closures={closures} compact />
          </section>
        ) : null}
        {ledger.length ? (
          <section className="transactions-preview__block">
            <h3>Ledger entries</h3>
            <LedgerEntries entries={ledger} />
          </section>
        ) : null}
        {amending ? <p className="transactions-preview__note transactions-preview__note--foot">Worked out with the original taken out, exactly as saving the amendment will do.</p> : null}
      </>
    );
  }
  const refreshing = Boolean(loading && result && !missing.length);
  return (
    <Card as="aside" className={cx('transactions-preview', refreshing && 'is-refreshing')} aria-label="What this entry will do" aria-live="polite">
      <CardHeader title="Preview" description="What this entry will do" divided actions={refreshing ? <Spinner label="Updating" size="sm" /> : null} />
      {content}
    </Card>
  );
}
