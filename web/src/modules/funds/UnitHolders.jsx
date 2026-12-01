import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, download, errorMessage } from '../../lib/api.js';
import { formatDate } from '../../lib/format.js';
import { Button, DataTable, DateInput, Field, Toolbar, ToolbarSpacer, useToast } from '../../ui';
import { formatNav, formatUnits } from './util.js';

export function UnitHolders({ fund }) {
  const toast = useToast();
  const [asOf, setAsOf] = useState('');
  const register = useQuery({ queryKey: ['funds', String(fund.id), 'register', asOf], queryFn: () => api.get(`/funds/${fund.id}/register`, { as_of: asOf }) });
  const r = register.data;
  const exportPdf = () => download('/reports/fund-unit-holder-register/run', { fund_id: fund.id, as_of: r?.as_of, format: 'pdf' }, { filename: 'unit-holder-register.pdf' })
    .catch((error) => toast.error(errorMessage(error)));
  return (
    <div className="stack">
      <Toolbar>
        <Field label="As of" help="Empty uses the processing date"><DateInput value={asOf} onChange={setAsOf} /></Field>
        <ToolbarSpacer />
        <Button onClick={exportPdf} disabled={!r?.rows.length}>Download PDF</Button>
      </Toolbar>
      {r ? (
        <p className="muted">
          Register as of {formatDate(r.as_of)}. {r.nav_date ? `Valued at the NAV published for ${formatDate(r.nav_date)}.` : 'No NAV is published on or before this date, so holdings are not valued.'}
        </p>
      ) : null}
      <DataTable
        caption="Unit holder register"
        rowKey={(row) => `${row.investor_account_id}:${row.fund_class_id ?? 0}`}
        columns={[
          { key: 'investor_code', label: 'Investor', render: (row) => <Link to={`/clients/accounts/${row.investor_account_id}?tab=units`}>{row.investor_code}</Link> },
          { key: 'investor_name', label: 'Name' },
          ...(fund.classes_enabled ? [{ key: 'class_code', label: 'Class' }] : []),
          { key: 'units', label: 'Units', align: 'right', format: (v) => formatUnits(v) },
          { key: 'cost', label: 'Cost', format: 'money' },
          { key: 'nav_per_unit', label: 'NAV per unit', align: 'right', format: (v) => formatNav(v) },
          { key: 'value', label: 'Value', format: 'money' },
          { key: 'gain', label: 'Gain', format: 'money', signed: true },
          { key: 'pct_of_fund', label: '% of fund', format: 'pct' },
        ]}
        rows={r?.rows}
        totals={r?.rows.length ? { investor_code: 'Total', units: r.totals.units, cost: r.totals.cost, value: r.totals.value, gain: r.totals.gain, pct_of_fund: r.totals.pct_of_fund } : undefined}
        loading={register.isPending}
        error={register.error}
        onRetry={register.refetch}
        empty={{ title: 'Nobody holds units on this date', description: 'Record a subscription, publish the NAV of its date and allot the pending units.' }}
      />
    </div>
  );
}
