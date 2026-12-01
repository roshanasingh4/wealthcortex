import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { Notes, PeriodTable, methodLabel } from './PeriodTable.jsx';
import './performance.css';

/** The period table for one account, shown as a tab on the account page. */
export function AccountPerformance({ accountId }) {
  const coverage = useCoverage();
  const params = { scope_kind: 'account', scope_id: accountId, as_of: coverage.as_of || undefined };
  const summary = useQuery({ queryKey: ['performance', 'summary', params], queryFn: () => api.get('/performance/summary', params) });
  const data = summary.data;
  return (
    <>
      <PeriodTable data={data} loading={summary.isPending} error={summary.error} onRetry={summary.refetch} />
      {data ? <Notes asOf={data.as_of} notes={[`${methodLabel(data.methods, data.method)}, after expenses.`, ...data.notes]} /> : null}
      <p className="performance-note">
        For the chart, contribution, risk and the daily audit, set the coverage to this account and open <Link to="/performance">Performance</Link>.
      </p>
    </>
  );
}
