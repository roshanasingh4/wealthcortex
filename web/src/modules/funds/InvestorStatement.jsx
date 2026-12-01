import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, download, errorMessage } from '../../lib/api.js';
import { formatDate, formatMoney, formatPct, signClass, today } from '../../lib/format.js';
import { Button, DateInput, EmptyState, ErrorState, Field, Select, Spinner, Toolbar, ToolbarSpacer, useToast } from '../../ui';
import { formatNav, formatUnits, investorOptions, KIND_LABELS } from './util.js';
import './funds.css';

const money = (v) => (v === null || v === undefined ? '' : formatMoney(v));

/** The capital account of one investor in one fund, laid out to be printed. */
export function StatementView({ fundId, accountId, from, to }) {
  const toast = useToast();
  const statement = useQuery({
    queryKey: ['funds', String(fundId), 'statement', String(accountId), from, to],
    queryFn: () => api.get(`/funds/${fundId}/investors/${accountId}/statement`, { from, to }),
  });
  if (statement.isPending) return <Spinner label="Loading statement" />;
  if (statement.error) return <ErrorState error={statement.error} onRetry={statement.refetch} />;
  const s = statement.data;
  const get = (format) => download('/reports/fund-investor-statement/run', { fund_id: fundId, account_id: accountId, from: s.from, to: s.to, format }, { filename: `capital-account-statement.${format}` })
    .catch((error) => toast.error(errorMessage(error)));
  return (
    <div className="stack">
      <Toolbar className="funds-noprint">
        <ToolbarSpacer />
        <Button onClick={() => window.print()}>Print</Button>
        <Button onClick={() => get('xlsx')}>Download Excel</Button>
        <Button variant="primary" onClick={() => get('pdf')}>Download PDF</Button>
      </Toolbar>
      <article className="funds-statement" aria-label="Capital account statement">
        <header className="funds-statement__head">
          <div>
            <h2>Capital account statement</h2>
            <p>{s.fund.name}</p>
            <p className="muted">{formatDate(s.from)} to {formatDate(s.to)}</p>
          </div>
          <div>
            <p><strong>{s.account.code} {s.account.name}</strong></p>
            <p className="muted">{s.account.owner_name}</p>
          </div>
        </header>

        <table>
          <caption className="visually-hidden">Capital account</caption>
          <thead><tr><th scope="col">Item</th><th scope="col" className="is-right">Units</th><th scope="col" className="is-right">Value</th></tr></thead>
          <tbody>
            <tr><td>Opening balance, {formatDate(s.opening.date)}</td><td className="is-right">{formatUnits(s.opening.units)}</td><td className="is-right">{money(s.opening.value)}</td></tr>
            <tr><td>Subscribed</td><td className="is-right">{formatUnits(s.units.subscribed)}</td><td className="is-right">{money(s.totals.subscribed)}</td></tr>
            <tr><td>Redeemed</td><td className="is-right">{formatUnits(s.units.redeemed)}</td><td className="is-right">{money(s.totals.redeemed)}</td></tr>
            <tr><td>Transferred in</td><td className="is-right">{formatUnits(s.units.transferred_in)}</td><td /></tr>
            <tr><td>Transferred out</td><td className="is-right">{formatUnits(s.units.transferred_out)}</td><td /></tr>
            <tr><td>Distributions received, before tax</td><td /><td className="is-right">{money(s.totals.distributions_gross)}</td></tr>
            <tr className="is-balance"><td>Closing balance, {formatDate(s.closing.date)}</td><td className="is-right">{formatUnits(s.closing.units)}</td><td className="is-right">{money(s.closing.value)}</td></tr>
          </tbody>
        </table>
        <p>
          Money-weighted return (XIRR) since the first transaction:{' '}
          {s.xirr_pct === null ? 'not available for these cash flows' : <strong className={signClass(s.xirr_pct)}>{formatPct(s.xirr_pct)} a year</strong>}
        </p>

        <h3>Unit transactions</h3>
        {s.transactions.length ? (
          <table>
            <caption className="visually-hidden">Unit transactions</caption>
            <thead>
              <tr>
                <th scope="col">NAV date</th><th scope="col">Transaction</th><th scope="col" className="is-right">Amount</th><th scope="col" className="is-right">Load</th>
                <th scope="col" className="is-right">NAV per unit</th><th scope="col" className="is-right">Units</th><th scope="col" className="is-right">Paid out</th><th scope="col" className="is-right">Unit balance</th>
              </tr>
            </thead>
            <tbody>
              {s.transactions.map((t) => (
                <tr key={t.id}>
                  <td>{formatDate(t.date)}</td><td>{KIND_LABELS[t.kind] ?? t.kind}</td><td className="is-right">{money(t.amount)}</td><td className="is-right">{money(t.load)}</td>
                  <td className="is-right">{t.nav_per_unit ? formatNav(t.nav_per_unit) : ''}</td><td className="is-right">{formatUnits(t.units)}</td><td className="is-right">{money(t.proceeds)}</td>
                  <td className="is-right">{formatUnits(t.balance_units)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <p className="muted">No unit transactions in this period.</p>}

        <h3>Distributions</h3>
        {s.distributions.length ? (
          <table>
            <caption className="visually-hidden">Distributions</caption>
            <thead><tr><th scope="col">Paid on</th><th scope="col">Kind</th><th scope="col" className="is-right">Units</th><th scope="col" className="is-right">Per unit</th><th scope="col" className="is-right">Gross</th><th scope="col" className="is-right">Tax deducted</th><th scope="col" className="is-right">Net paid</th></tr></thead>
            <tbody>
              {s.distributions.map((d) => (
                <tr key={d.id}>
                  <td>{formatDate(d.payment_date)}</td><td>{d.kind === 'capital' ? 'Return of capital' : 'Income'}</td><td className="is-right">{formatUnits(d.units)}</td>
                  <td className="is-right">{formatNav(d.amount_per_unit)}</td><td className="is-right">{money(d.gross)}</td><td className="is-right">{money(d.tds)}</td><td className="is-right">{money(d.net)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot><tr><td colSpan={4}>Total</td><td className="is-right">{money(s.totals.distributions_gross)}</td><td className="is-right">{money(s.totals.distributions_tds)}</td><td className="is-right">{money(s.totals.distributions_net)}</td></tr></tfoot>
          </table>
        ) : <p className="muted">No distributions were paid in this period.</p>}

        {s.fees.length ? (
          <>
            <h3>Fees charged</h3>
            <table>
              <caption className="visually-hidden">Fees charged</caption>
              <thead><tr><th scope="col">Date</th><th scope="col">Charge</th><th scope="col">Details</th><th scope="col" className="is-right">Amount</th></tr></thead>
              <tbody>{s.fees.map((f) => <tr key={f.id}><td>{formatDate(f.date)}</td><td>{f.type_name}</td><td>{f.narration}</td><td className="is-right">{money(f.amount)}</td></tr>)}</tbody>
              <tfoot><tr><td colSpan={3}>Total</td><td className="is-right">{money(s.totals.fees)}</td></tr></tfoot>
            </table>
          </>
        ) : null}
        <p className="muted">Values are units multiplied by the latest NAV published on or before the date.</p>
      </article>
    </div>
  );
}

export function InvestorStatement({ fund }) {
  const [accountId, setAccountId] = useState('');
  const [from, setFrom] = useState(fund.launch_date || '');
  const [to, setTo] = useState(today());
  const [shown, setShown] = useState(null);
  const [error, setError] = useState('');
  const investors = useQuery({ queryKey: ['funds', String(fund.id), 'investors'], queryFn: () => api.get(`/funds/${fund.id}/investors`) });
  const show = (e) => {
    e.preventDefault();
    if (!accountId) { setError('Choose an investor.'); return; }
    if (from && to && from > to) { setError('The period cannot end before it starts.'); return; }
    setError('');
    setShown({ accountId, from, to });
  };
  return (
    <div className="stack-lg">
      <form onSubmit={show} noValidate className="funds-noprint">
        <Toolbar>
          <Field label="Investor" error={error}><Select value={accountId} onChange={setAccountId} placeholder="Choose an investor" options={investorOptions(investors.data?.rows)} /></Field>
          <Field label="From"><DateInput value={from} onChange={setFrom} /></Field>
          <Field label="To"><DateInput value={to} onChange={setTo} /></Field>
          <Button type="submit" variant="primary">Show statement</Button>
          <ToolbarSpacer />
        </Toolbar>
      </form>
      {shown
        ? <StatementView fundId={fund.id} accountId={shown.accountId} from={shown.from} to={shown.to} />
        : <EmptyState title="Pick an investor and a period" description="The statement shows opening and closing units and value, every unit transaction with its NAV, distributions and the investor's return." />}
    </div>
  );
}
