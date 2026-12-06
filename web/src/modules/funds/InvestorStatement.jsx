import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Download, FileSpreadsheet, FileText, Printer } from 'lucide-react';
import { api, download, errorMessage } from '../../lib/api.js';
import { formatDate, formatMoney, formatPct, signClass, today } from '../../lib/format.js';
import { Button, Card, CardBody, CardFooter, CardHeader, DataTable, DateInput, EmptyState, ErrorState, Field, KeyValue, Select, Skeleton, SkeletonTable, Toolbar, ToolbarSpacer, useToast } from '../../ui';
import { distributionKind, formatNav, formatUnits, investorOptions, KIND_LABELS } from './util.js';
import './funds.css';

const nav = { align: 'right', format: (v) => (v ? formatNav(v) : '') };
const table = { frame: false, density: 'compact', maxHeight: 'none' };

/** The capital account of one investor in one fund, laid out to be printed. */
export function StatementView({ fundId, accountId, from, to, controls }) {
  const toast = useToast();
  const statement = useQuery({
    queryKey: ['funds', String(fundId), 'statement', String(accountId), from, to],
    queryFn: () => api.get(`/funds/${fundId}/investors/${accountId}/statement`, { from, to }),
  });
  if (statement.isPending) {
    return (
      <div className="funds-stack">
        <Skeleton width="100%" height={96} radius="var(--radius-lg)" />
        <SkeletonTable rows={6} columns={3} label="Loading statement" />
      </div>
    );
  }
  if (statement.error) return <ErrorState error={statement.error} onRetry={statement.refetch} />;
  const s = statement.data;
  const units = { align: 'right', format: (v) => (v === null || v === undefined ? '' : formatUnits(v, s.fund.unit_precision)) };
  const get = (format) => download('/reports/fund-investor-statement/run', { fund_id: fundId, account_id: accountId, from: s.from, to: s.to, format }, { filename: `capital-account-statement.${format}` })
    .catch((error) => toast.error(errorMessage(error)));
  return (
    <article className="funds-statement" aria-label="Capital account statement">
      <Toolbar className="funds-statement__bar funds-noprint">
        {controls}
        <ToolbarSpacer />
        <Button icon={Printer} onClick={() => window.print()}>Print</Button>
        <Button icon={FileSpreadsheet} onClick={() => get('xlsx')}>Download Excel</Button>
        <Button variant="primary" icon={Download} onClick={() => get('pdf')}>Download PDF</Button>
      </Toolbar>
      <Card>
        <CardHeader
          divided
          icon={FileText}
          title="Capital account statement"
          description={`${s.fund.name} · ${formatDate(s.from)} to ${formatDate(s.to)}`}
        />
        <CardBody>
          <KeyValue columns={3} items={[
            { label: 'Investor', value: <><span className="mono">{s.account.code}</span> {s.account.name}</> },
            { label: 'Owner', value: s.account.owner_name },
            {
              label: 'Money-weighted return (XIRR) since the first transaction', span: 1,
              value: s.xirr_pct === null ? 'Not available for these cash flows' : <strong className={signClass(s.xirr_pct)}>{formatPct(s.xirr_pct)} a year</strong>,
            },
          ]} />
        </CardBody>
        <CardBody flush>
          <DataTable
            {...table} caption="Capital account" rowKey="item"
            columns={[{ key: 'item', label: 'Item' }, { key: 'units', label: 'Units', ...units }, { key: 'value', label: 'Value', format: 'money' }]}
            rows={[
              { item: `Opening balance, ${formatDate(s.opening.date)}`, units: s.opening.units, value: s.opening.value },
              { item: 'Subscribed', units: s.units.subscribed, value: s.totals.subscribed },
              { item: 'Redeemed', units: s.units.redeemed, value: s.totals.redeemed },
              { item: 'Transferred in', units: s.units.transferred_in },
              { item: 'Transferred out', units: s.units.transferred_out },
              { item: 'Distributions received, before tax', value: s.totals.distributions_gross },
            ]}
            totals={{ item: `Closing balance, ${formatDate(s.closing.date)}`, units: s.closing.units, value: s.closing.value }}
          />
        </CardBody>
        <CardFooter>Values are units multiplied by the latest NAV published on or before the date.</CardFooter>
      </Card>

      <Card title="Unit transactions" flush>
        <DataTable
          {...table} caption="Unit transactions"
          columns={[
            { key: 'date', label: 'NAV date', format: 'date' },
            { key: 'kind', label: 'Transaction', format: (v) => KIND_LABELS[v] ?? v },
            { key: 'amount', label: 'Amount', format: 'money' },
            { key: 'load', label: 'Load', format: 'money' },
            { key: 'nav_per_unit', label: 'NAV per unit', ...nav },
            { key: 'units', label: 'Units', ...units },
            { key: 'proceeds', label: 'Paid out', format: 'money' },
            { key: 'gain', label: 'Gain realised', format: 'money', signed: true },
            { key: 'balance_units', label: 'Unit balance', ...units },
          ]}
          rows={s.transactions}
          empty={<p className="funds-tablenote">No unit transactions in this period.</p>}
        />
      </Card>

      <Card title="Distributions" flush>
        <DataTable
          {...table} caption="Distributions"
          columns={[
            { key: 'payment_date', label: 'Paid on', format: 'date' },
            // The totals row puts its label in this column, so anything that is not a kind passes through.
            { key: 'kind', label: 'Kind', format: (v) => (v === 'Total' ? v : distributionKind(v)) },
            { key: 'units', label: 'Units', ...units },
            { key: 'amount_per_unit', label: 'Per unit', ...nav },
            { key: 'gross', label: 'Gross', format: 'money' },
            { key: 'tds', label: 'Tax deducted', format: 'money' },
            { key: 'net', label: 'Net paid', format: 'money' },
          ]}
          rows={s.distributions}
          totals={{ kind: 'Total', gross: s.totals.distributions_gross, tds: s.totals.distributions_tds, net: s.totals.distributions_net }}
          empty={<p className="funds-tablenote">No distributions were paid in this period.</p>}
        />
      </Card>

      {s.costs ? (
        <Card title="Cost and gain" description="Cost is the money paid in, at average cost after redemptions and transfers.">
          <CardBody>
            <KeyValue columns={3} items={[
              { label: `Cost of the units held on ${formatDate(s.closing.date)}`, value: formatMoney(s.costs.closing) },
              { label: 'Gain on the units held, not realised', value: s.costs.unrealised_gain === null ? 'Not valued' : <span className={signClass(s.costs.unrealised_gain)}>{formatMoney(s.costs.unrealised_gain)}</span> },
              { label: 'Gain realised on redemptions in the period', value: <span className={signClass(s.totals.realised_gain)}>{formatMoney(s.totals.realised_gain)}</span> },
            ]} />
          </CardBody>
        </Card>
      ) : null}

      {s.commitment ? (
        <Card title="Commitment" description={`As of ${formatDate(s.to)}.`}>
          <CardBody>
            <KeyValue columns={3} items={[
              { label: 'Committed', value: formatMoney(s.commitment.committed) },
              { label: 'Drawn (called)', value: formatMoney(s.commitment.called) },
              { label: 'Received', value: formatMoney(s.commitment.received) },
              { label: 'Undrawn commitment', value: <strong>{formatMoney(s.commitment.undrawn)}</strong> },
              { label: 'Called, not yet received', value: formatMoney(s.commitment.outstanding) },
              { label: 'Of which overdue', value: formatMoney(s.commitment.overdue) },
            ]} />
          </CardBody>
        </Card>
      ) : null}

      {s.fees.length ? (
        <Card title="Fees charged" flush>
          <DataTable
            {...table} caption="Fees charged"
            columns={[
              { key: 'date', label: 'Date', format: 'date' },
              { key: 'type_name', label: 'Charge' },
              { key: 'narration', label: 'Details', wrap: true },
              { key: 'amount', label: 'Amount', format: 'money' },
            ]}
            rows={s.fees}
            totals={{ type_name: 'Total', amount: s.totals.fees }}
          />
        </Card>
      ) : null}
    </article>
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
    <div className="funds-stack">
      <Card padded className="funds-noprint">
        <form onSubmit={show} noValidate className="funds-statementform">
          <Field label="Investor" error={error} className="funds-statementform__investor"><Select value={accountId} onChange={setAccountId} placeholder="Choose an investor" options={investorOptions(investors.data?.rows)} /></Field>
          <Field label="From"><DateInput value={from} onChange={setFrom} /></Field>
          <Field label="To"><DateInput value={to} onChange={setTo} /></Field>
          {/* One primary at a time: once a statement is shown, downloading it is the primary action. */}
          <Button type="submit" variant={shown ? 'secondary' : 'primary'} className="funds-statementform__submit">Show statement</Button>
        </form>
      </Card>
      {shown
        ? <StatementView fundId={fund.id} accountId={shown.accountId} from={shown.from} to={shown.to} />
        : <EmptyState icon={FileText} title="Pick an investor and a period" description="The statement shows opening and closing units and value, every unit transaction with its NAV, distributions and the investor's return." />}
    </div>
  );
}
