import { useQuery } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { api } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { Card, LinkButton } from '../../ui';
import { Notes, PeriodTable, methodLabel } from './PeriodTable.jsx';
import './performance.css';

/** The period table for one account, shown as a tab on the account page. */
export function AccountPerformance({ accountId }) {
  const coverage = useCoverage();
  const params = { scope_kind: 'account', scope_id: accountId, as_of: coverage.as_of || undefined };
  const summary = useQuery({ queryKey: ['performance', 'summary', params], queryFn: () => api.get('/performance/summary', params) });
  const data = summary.data;
  return (
    <Card
      title="Returns by period"
      description={data?.benchmark?.name ? `Against ${data.benchmark.name}` : 'Portfolio, benchmark and excess'}
      flush
      actions={
        <LinkButton to="/performance" size="sm" variant="ghost" iconRight={ChevronRight}>
          Open performance
        </LinkButton>
      }
      footer={
        <div>
          {data ? <Notes asOf={data.as_of} notes={[`${methodLabel(data.methods, data.method)}, after expenses.`, ...data.notes]} /> : null}
          <p className="performance-note">For the chart, contribution, risk and the daily audit, set the coverage to this account and open Performance.</p>
        </div>
      }
    >
      <PeriodTable data={data} loading={summary.isPending} error={summary.error} onRetry={summary.refetch} frame={false} />
    </Card>
  );
}
