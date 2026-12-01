import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { CalendarClock, Download, Hourglass, Receipt, TrendingUp } from 'lucide-react';
import { useFirmContext } from '../../lib/firm.jsx';
import { formatMoney, formatQty, today } from '../../lib/format.js';
import { Button, FilterBar, FilterChip, MetricCard, MetricRow, PageHeader } from '../../ui';
import { DateRange } from '../transactions/DateRange.jsx';
import { LedgerTable, ledgerCsv } from '../transactions/LedgerTable.jsx';
import { SecurityPicker } from '../transactions/SecurityPicker.jsx';
import { saveCsv } from '../transactions/lib/csv.js';
import { fyLabel, presetRange } from '../transactions/lib/dates.js';
import './portfolio.css';

const TERM = { short: 'Short term', long: 'Long term' };

const OPTIONS = {
  hide: ['term'],
  signed: ['gain'],
  group: { by: 'term', label: (g) => TERM[g.key] || g.label },
  format: { gain: (v) => formatMoney(v, { sign: true }) },
  totals: { label: 'Total realized', values: (t) => ({ cost: t.cost, proceeds: t.proceeds, gain: t.gain }) },
};

/** Realized gains per sale, with short and long term subtotals. */
export function RealizedGains() {
  const coverage = useCoverage();
  const navigate = useNavigate();
  const base = coverage.as_of || today();
  const [range, setRange] = useState(() => presetRange('fytd', base));
  const firm = useFirmContext();
  const [securityId, setSecurityId] = useState(null);
  const [security, setSecurity] = useState(null);
  const scope = { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined };
  const ready = Boolean(range.from && range.to);

  const query = useQuery({
    // The server filters by security and totals what is left.
    queryKey: ['accounting', 'realized-gains', scope, range, securityId],
    queryFn: () => api.get('/accounting/realized-gains', { ...scope, ...range, security_id: securityId ?? undefined }),
    enabled: ready,
  });
  const data = query.data;
  const totals = data?.totals;

  const currency = firm.base_currency || undefined;
  const gain = (v) => <span title={formatMoney(v, { sign: true })}>{formatMoney(v, { sign: true, currency, decimals: 0 })}</span>;
  const loading = ready && query.isPending;
  const sales = data?.rows?.length || 0;

  return (
    <>
      <PageHeader title="Realized gains" description={`Gain or loss on every lot sold by ${coverage.scope_label}. Opens on ${fyLabel(base)} to date.`} />
      {loading || (totals && sales) ? (
        <MetricRow columns={4} className="portfolio-metrics">
          <MetricCard label="Realized gain" icon={TrendingUp} loading={loading} value={gain(totals?.gain)} signValue={totals?.gain} hint="In this period" />
          <MetricCard label="Short term" icon={Hourglass} loading={loading} value={gain(totals?.short_term_gain)} signValue={totals?.short_term_gain} />
          <MetricCard label="Long term" icon={CalendarClock} loading={loading} value={gain(totals?.long_term_gain)} signValue={totals?.long_term_gain} />
          <MetricCard label="Lots sold" icon={Receipt} loading={loading} value={formatQty(sales)} hint={securityId ? 'Of the chosen security' : 'All securities'} />
        </MetricRow>
      ) : null}
      <FilterBar
        aria-label="Realized gains filters"
        actions={
          <Button icon={Download} disabled={!sales} onClick={() => saveCsv(`realized-gains-${range.from}-to-${range.to}.csv`, ledgerCsv(data, { ...OPTIONS, hide: [] }))}>
            Export CSV
          </Button>
        }
      >
        <DateRange label="Sale date" value={range} today={base} onChange={setRange} />
        <FilterChip
          label="Security"
          valueLabel={securityId ? security?.code || `#${securityId}` : null}
          onClear={() => {
            setSecurityId(null);
            setSecurity(null);
          }}
          width={340}
        >
          {({ close }) => (
            <SecurityPicker
              inline
              aria-label="Filter by security"
              autoFocus
              value={securityId}
              selected={security || undefined}
              onChange={(id, option) => {
                setSecurityId(id);
                setSecurity(option);
                if (id) close();
              }}
            />
          )}
        </FilterChip>
      </FilterBar>
      <LedgerTable
        caption="Realized gains"
        data={ready ? data : { columns: [], rows: [] }}
        options={OPTIONS}
        loading={ready && query.isFetching}
        error={query.error}
        onRetry={query.refetch}
        onRowClick={(row) => navigate(`/transactions/${row.close_txn_id}`)}
        empty={
          ready
            ? { icon: TrendingUp, title: 'Nothing was sold in this period', description: 'Widen the dates, clear the security filter, or change the coverage in the bar at the top.' }
            : { icon: CalendarClock, title: 'Choose a period', description: 'Give both a from and a to date.' }
        }
      />
    </>
  );
}
