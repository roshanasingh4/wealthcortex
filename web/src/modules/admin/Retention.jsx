// Data retention: what each retention setting would cover today. A report; nothing is deleted from here.
import { useQuery } from '@tanstack/react-query';
import { Archive } from 'lucide-react';
import { api } from '../../lib/api.js';
import { formatDate } from '../../lib/format.js';
import { Badge, Banner, DataTable, LinkButton, PageHeader } from '../../ui';
import './admin.css';
import './reviews.css';

const count = (n) => Number(n || 0).toLocaleString('en-IN');

export function Retention() {
  const report = useQuery({ queryKey: ['admin', 'retention'], queryFn: () => api.get('/admin/retention') });
  return (
    <>
      <PageHeader title="Data retention" description="How long each kind of record is to be kept, and how much is older than that today."
        actions={<LinkButton to="/admin/parameters">Change the periods</LinkButton>} />
      <Banner tone="info" className="admin-retention__note" title="This is a report.">
        WealthCortex does not delete any of these records. The periods are parameters in the area "Data retention"; use this page to see what an archive or purge run by your database administrator would cover.
      </Banner>
      <DataTable
        caption="Data retention"
        columns={[
          { key: 'label', label: 'Records', render: (row) => <span className="admin-paramkey"><span>{row.label}</span><span className="admin-quiet mono">{row.key}</span></span> },
          { key: 'days', label: 'Keep for', width: 150, render: (row) => (row.keep_forever ? <Badge>For good</Badge> : `${count(row.days)} days`) },
          { key: 'cutoff', label: 'Older than', width: 140, render: (row) => (row.cutoff ? formatDate(row.cutoff) : '—') },
          { key: 'total', label: 'Held now', align: 'right', width: 120, render: (row) => <span className="num">{count(row.total)}</span> },
          { key: 'older', label: 'Past the period', align: 'right', width: 140, render: (row) => (row.older ? <Badge tone="warning">{count(row.older)}</Badge> : <span className="num">0</span>) },
          { key: 'oldest', label: 'Oldest', width: 140, render: (row) => (row.oldest ? formatDate(String(row.oldest).slice(0, 10)) : '—') },
        ]}
        rows={report.data?.rows}
        rowKey="key"
        loading={report.isPending}
        error={report.error}
        onRetry={report.refetch}
        empty={{ icon: Archive, title: 'Nothing to report' }}
      />
    </>
  );
}
