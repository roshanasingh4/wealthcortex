import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CalendarDays, Download, Users } from 'lucide-react';
import { api, download, errorMessage } from '../../lib/api.js';
import { formatDate } from '../../lib/format.js';
import { Button, DataTable, DateInput, Field, FilterBar, FilterChip, useToast } from '../../ui';
import { Investor } from './parts.jsx';
import { formatNav, formatUnits } from './util.js';

export function UnitHolders({ fund }) {
  const toast = useToast();
  const [asOf, setAsOf] = useState('');
  const register = useQuery({ queryKey: ['funds', String(fund.id), 'register', asOf], queryFn: () => api.get(`/funds/${fund.id}/register`, { as_of: asOf }) });
  const r = register.data;
  const exportPdf = () => download('/reports/fund-unit-holder-register/run', { fund_id: fund.id, as_of: r?.as_of, format: 'pdf' }, { filename: 'unit-holder-register.pdf' })
    .catch((error) => toast.error(errorMessage(error)));
  return (
    <div className="funds-stack">
      <FilterBar
        aria-label="Register filters" onClear={asOf ? () => setAsOf('') : undefined}
        actions={<Button icon={Download} onClick={exportPdf} disabled={!r?.rows.length}>Download PDF</Button>}
      >
        <FilterChip label="As of" icon={CalendarDays} valueLabel={asOf ? formatDate(asOf) : undefined} onClear={() => setAsOf('')} width={240}>
          <Field label="As of" help="Empty uses the processing date"><DateInput value={asOf} onChange={setAsOf} /></Field>
        </FilterChip>
      </FilterBar>
      <DataTable
        caption="Unit holder register"
        rowKey={(row) => `${row.investor_account_id}:${row.fund_class_id ?? 0}`}
        columns={[
          { key: 'investor_code', label: 'Investor', render: (row) => <Investor code={row.investor_code} to={`/clients/accounts/${row.investor_account_id}?tab=units`} /> },
          { key: 'investor_name', label: 'Name' },
          ...(fund.classes_enabled ? [{ key: 'class_code', label: 'Class', mono: true }] : []),
          { key: 'units', label: 'Units', align: 'right', format: (v) => formatUnits(v, fund.unit_precision) },
          { key: 'cost', label: 'Cost', format: 'money' },
          { key: 'nav_per_unit', label: 'NAV per unit', align: 'right', format: (v) => formatNav(v) },
          { key: 'value', label: 'Value', format: 'money' },
          { key: 'gain', label: 'Gain', format: 'money', signed: true },
          { key: 'pct_of_fund', label: '% of fund', format: 'pct' },
          // Commitment columns only for a fund that calls money against commitments.
          ...(r?.has_commitments ? [
            { key: 'committed', label: 'Committed', format: 'money' },
            { key: 'called', label: 'Drawn (called)', format: 'money' },
            { key: 'undrawn', label: 'Undrawn', format: 'money' },
          ] : []),
        ]}
        rows={r?.rows}
        totals={r?.rows.length ? { investor_code: 'Total', units: r.totals.units, cost: r.totals.cost, value: r.totals.value, gain: r.totals.gain, pct_of_fund: r.totals.pct_of_fund, ...(r.commitment_totals ?? {}) } : undefined}
        loading={register.isPending}
        error={register.error}
        onRetry={register.refetch}
        empty={{ icon: Users, title: 'Nobody holds units on this date', description: 'Record a subscription, publish the NAV of its date and allot the pending units.' }}
        footer={r ? (
          <p className="funds-tablenote">
            Register as of {formatDate(r.as_of)}. {r.nav_date ? `Valued at the NAV published for ${formatDate(r.nav_date)}.` : 'No NAV is published on or before this date, so holdings are not valued.'}
          </p>
        ) : undefined}
      />
    </div>
  );
}
