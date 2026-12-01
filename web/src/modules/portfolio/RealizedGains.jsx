import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatMoney, today } from '../../lib/format.js';
import { Button, PageHeader, Stat, StatRow, Toolbar, ToolbarSpacer } from '../../ui';
import { DateRange } from '../transactions/DateRange.jsx';
import { LedgerTable, ledgerCsv } from '../transactions/LedgerTable.jsx';
import { SecurityPicker } from '../transactions/SecurityPicker.jsx';
import { saveCsv } from '../transactions/lib/csv.js';
import { fyLabel, presetRange } from '../transactions/lib/dates.js';
import { sum } from '../transactions/lib/decimal.js';

const TERM = { short: 'Short term', long: 'Long term' };

/** Rows for one security (or all), with the totals worked out again for what is left. */
export function filterGains(data, securityId) {
  if (!data) return data;
  const rows = securityId ? data.rows.filter((row) => row.security_id === securityId) : data.rows;
  const of = (term) => rows.filter((row) => row.term === term);
  return {
    ...data,
    rows,
    totals: { cost: sum(rows, 'cost'), proceeds: sum(rows, 'proceeds'), gain: sum(rows, 'gain'), short_term_gain: sum(of('short'), 'gain'), long_term_gain: sum(of('long'), 'gain') },
  };
}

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
  const [securityId, setSecurityId] = useState(null);
  const scope = { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined };
  const ready = Boolean(range.from && range.to);

  const query = useQuery({
    queryKey: ['accounting', 'realized-gains', scope, range],
    queryFn: () => api.get('/accounting/realized-gains', { ...scope, ...range }),
    enabled: ready,
  });
  const data = useMemo(() => filterGains(query.data, securityId), [query.data, securityId]);
  const totals = data?.totals;

  return (
    <>
      <PageHeader title="Realized gains" description={`Gain or loss on every lot sold by ${coverage.scope_label} in the period. The default period is ${fyLabel(base)} to date.`} />
      <Toolbar aria-label="Realized gains filters">
        <DateRange label="Sale date" value={range} today={base} onChange={setRange} />
        <SecurityPicker aria-label="Filter by security" placeholder="Security: any" value={securityId} onChange={(id) => setSecurityId(id)} />
        <ToolbarSpacer />
        <Button disabled={!data?.rows?.length} onClick={() => saveCsv(`realized-gains-${range.from}-to-${range.to}.csv`, ledgerCsv(data, { ...OPTIONS, hide: [] }))}>
          Download CSV
        </Button>
      </Toolbar>
      <div className="stack">
        {totals && data.rows.length ? (
          <StatRow>
            <Stat label="Realized gain" value={formatMoney(totals.gain, { sign: true })} signValue={totals.gain} />
            <Stat label="Short term" value={formatMoney(totals.short_term_gain, { sign: true })} signValue={totals.short_term_gain} />
            <Stat label="Long term" value={formatMoney(totals.long_term_gain, { sign: true })} signValue={totals.long_term_gain} />
          </StatRow>
        ) : null}
        <LedgerTable
          caption="Realized gains"
          data={ready ? data : { columns: [], rows: [] }}
          options={OPTIONS}
          loading={ready && query.isFetching}
          error={query.error}
          onRetry={query.refetch}
          onRowClick={(row) => navigate(`/transactions/${row.close_txn_id}`)}
          empty={ready ? { title: 'Nothing was sold in this period', description: 'Widen the dates, clear the security filter, or change the coverage in the bar at the top.' } : { title: 'Choose a period', description: 'Give both a from and a to date.' }}
        />
      </div>
    </>
  );
}
