import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Download, GitCompareArrows, SearchX } from 'lucide-react';
import { api, download, errorMessage } from '../../lib/api.js';
import { formatDate, formatPct, signClass } from '../../lib/format.js';
import {
  Badge, Button, Card, DataTable, EmptyState, FilterBar, FilterChip, MetricCard, MetricRow, Pagination, ProgressBar, SearchInput, TextInput, cx, useToast,
} from '../../ui';
import { DrillDown } from './DrillDown.jsx';
import { RESULT_STATUSES, formatFigure, keys, plural, resultLabel, resultTone } from './util.js';

/** Where the rows of the files went, and the rows that were rejected or loaded with a warning. */
function LoadIssues({ run, datasets }) {
  const loaded = run.summary?.loaded || {};
  const issues = run.issues || [];
  const rejected = issues.filter((i) => i.severity === 'rejected').length;
  const datasetLabel = (code) => (datasets || []).find((d) => d.code === code)?.label || code;
  const counts = [
    ['accounts', 'account'], ['securities', 'security', 'securities'], ['transactions', 'transaction'], ['prices', 'price'], ['accrual_rows', 'accrual row'],
  ].filter(([key]) => loaded[key] !== undefined && loaded[key] !== null).map(([key, one, many]) => plural(loaded[key], one, many));
  return (
    <Card
      title="What was loaded"
      description={[
        counts.length ? `Loaded into the workspace: ${counts.join(', ')}.` : null,
        run.summary?.first_date && run.summary?.last_date ? `The book runs from ${formatDate(run.summary.first_date)} to ${formatDate(run.summary.last_date)}.` : null,
      ].filter(Boolean).join(' ') || undefined}
      flush
      actions={issues.length ? <Badge tone={rejected ? 'negative' : 'warning'}>{rejected ? `${plural(rejected, 'row')} rejected` : plural(issues.length, 'warning')}</Badge> : <Badge tone="positive">No rows rejected</Badge>}
    >
      {issues.length ? (
        <DataTable
          caption="Rows that were rejected or loaded with a warning"
          frame={false}
          density="compact"
          maxHeight={260}
          rowKey={(row) => issues.indexOf(row)}
          rows={issues}
          columns={[
            { key: 'severity', label: 'Outcome', width: 110, render: (i) => <Badge tone={i.severity === 'rejected' ? 'negative' : 'warning'}>{i.severity === 'rejected' ? 'Rejected' : 'Warning'}</Badge> },
            { key: 'dataset', label: 'File', width: 160, render: (i) => datasetLabel(i.dataset) },
            { key: 'row_no', label: 'Row', width: 70, align: 'right', render: (i) => <span className="num">{i.row_no ?? '—'}</span> },
            { key: 'account', label: 'Account', width: 130 },
            { key: 'security', label: 'Security', truncate: 180 },
            { key: 'message', label: 'What to do', wrap: true },
          ]}
        />
      ) : (
        <p className="parallel-run-cardnote">Every row of every file was loaded.</p>
      )}
    </Card>
  );
}

/** The Results step: headline figures, where the differences are, and every compared figure. */
export function ResultsTab({ run, meta }) {
  const toast = useToast();
  const [status, setStatus] = useState('breaks');
  const [metric, setMetric] = useState('');
  const [cause, setCause] = useState('');
  const [account, setAccount] = useState('');
  const [accountDraft, setAccountDraft] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [open, setOpen] = useState(null);
  const [exporting, setExporting] = useState('');

  const summary = run.summary;
  const filters = { status, metric, cause, account, q, page, pageSize };
  const results = useQuery({
    queryKey: keys.results(run.id, { ...filters, at: run.compared_at }),
    queryFn: () => api.get(`/parallel-runs/${run.id}/results`, filters),
    enabled: Boolean(summary),
    placeholderData: keepPreviousData,
  });

  if (!summary) {
    return (
      <EmptyState
        icon={GitCompareArrows}
        title="No comparison yet"
        description="Load the book and at least one of the other system's reports under Files, then choose Run comparison at the top of the page."
      />
    );
  }

  const change = (setter) => (value) => {
    setter(value);
    setPage(1);
  };
  const metrics = meta.data?.metrics || [];
  const causes = meta.data?.causes || {};
  const metricLabel = (code) => metrics.find((m) => m.code === code)?.label || run.effective_tolerances?.[code]?.label || code;
  const causeLabel = (code) => causes[code] || code;
  const byMetric = Object.entries(summary.by_metric || {});
  const byCause = Object.entries(summary.by_cause || {}).sort((a, b) => b[1] - a[1]);
  const filtered = status !== 'breaks' || metric || cause || account || q;

  const save = (format) => {
    setExporting(format);
    download(`/parallel-runs/${run.id}/export`, { format }, { filename: `parallel-run-${run.id}.${format}` })
      .catch((error) => toast.error(errorMessage(error)))
      .finally(() => setExporting(''));
  };

  return (
    <div className="stack">
      <MetricRow columns={3}>
        <MetricCard label="Figures compared" value={String(summary.total)} hint={summary.accounts ? `across ${plural(summary.accounts, 'account')}` : undefined} />
        <MetricCard label="Matched" value={formatPct(summary.matched_pct)} hint={`${summary.matched} of ${summary.total} within tolerance`} />
        <MetricCard label="Differences" value={String(summary.breaks)} tone={summary.breaks ? 'negative' : 'positive'} hint={summary.breaks ? 'Each one has a likely cause below' : 'Every figure matched'} />
      </MetricRow>

      <div className="parallel-run-grid">
        <Card title="By figure" description="Matched out of compared. Choose a figure to see only its rows.">
          <ul className="parallel-run-breakdown">
            {byMetric.map(([code, m]) => (
              <li key={code}>
                <button type="button" className={cx('parallel-run-pick', metric === code && 'is-selected')} aria-pressed={metric === code} onClick={() => change(setMetric)(metric === code ? '' : code)}>
                  <span className="parallel-run-pick__label">{metricLabel(code)}</span>
                  <span className="parallel-run-pick__count num">{m.matched} / {m.total}</span>
                </button>
                <ProgressBar className="parallel-run-pick__bar" value={m.matched} max={m.total} size="sm" tone={m.breaks ? 'accent' : 'positive'} aria-label={`${metricLabel(code)}: ${m.matched} of ${m.total} matched`} />
              </li>
            ))}
          </ul>
        </Card>
        <Card title="By likely cause" description="Why the figures that differ are thought to differ. Choose a cause to see only its rows.">
          {byCause.length ? (
            <ul className="parallel-run-breakdown">
              {byCause.map(([code, n]) => (
                <li key={code}>
                  <button type="button" className={cx('parallel-run-pick', cause === code && 'is-selected')} aria-pressed={cause === code} onClick={() => change(setCause)(cause === code ? '' : code)}>
                    <span className="parallel-run-pick__label">{causeLabel(code)}</span>
                    <span className="parallel-run-pick__count num">{n}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="parallel-run-cardnote parallel-run-cardnote--in">Nothing differs.</p>
          )}
        </Card>
      </div>

      <LoadIssues run={run} datasets={meta.data?.datasets} />

      <div>
        <FilterBar
          aria-label="Filters"
          onClear={filtered ? () => { setStatus('breaks'); setMetric(''); setCause(''); setAccount(''); setAccountDraft(''); setQ(''); setPage(1); } : undefined}
          actions={(
            <>
              <Button icon={Download} busy={exporting === 'csv'} onClick={() => save('csv')}>Export CSV</Button>
              <Button icon={Download} busy={exporting === 'xlsx'} onClick={() => save('xlsx')}>Export XLSX</Button>
            </>
          )}
        >
          <SearchInput value={q} onChange={change(setQ)} placeholder="Search account or security" aria-label="Search account or security" />
          <FilterChip label="Result" value={status} onChange={change(setStatus)} options={RESULT_STATUSES} />
          <FilterChip label="Figure" value={metric} onChange={change(setMetric)} options={(byMetric.length ? byMetric.map(([code]) => code) : metrics.map((m) => m.code)).map((code) => ({ value: code, label: metricLabel(code) }))} />
          <FilterChip label="Likely cause" value={cause} onChange={change(setCause)} options={Object.keys(causes).map((code) => ({ value: code, label: causeLabel(code) }))} />
          <FilterChip label="Account" valueLabel={account || undefined} onClear={() => { setAccount(''); setAccountDraft(''); setPage(1); }} width={260}>
            {({ close }) => (
              <form
                className="parallel-run-inline"
                onSubmit={(event) => {
                  event.preventDefault();
                  change(setAccount)(accountDraft.trim());
                  close();
                }}
              >
                <TextInput aria-label="Account, exactly as in the files" placeholder="Account as in the files" value={accountDraft} onChange={setAccountDraft} />
                <Button type="submit" size="sm">Apply</Button>
              </form>
            )}
          </FilterChip>
        </FilterBar>
        <DataTable
          caption="Compared figures"
          columns={[
            { key: 'account', label: 'Account', width: 130 },
            { key: 'security', label: 'Security', truncate: 200 },
            { key: 'as_of', label: 'Date', format: 'date', width: 110 },
            { key: 'metric_label', label: 'Figure', width: 170 },
            { key: 'reference', label: 'Other system', align: 'right', render: (r) => <span className="num">{formatFigure(r.metric, r.reference)}</span> },
            { key: 'computed', label: 'WealthCortex', align: 'right', render: (r) => <span className="num">{formatFigure(r.metric, r.computed)}</span> },
            { key: 'difference', label: 'Difference', align: 'right', render: (r) => <span className={cx('num', r.status !== 'match' && signClass(r.difference))}>{formatFigure(r.metric, r.difference, { sign: true })}</span> },
            { key: 'status', label: 'Result', width: 150, render: (r) => <Badge tone={resultTone(r.status)}>{resultLabel(r.status)}</Badge> },
            { key: 'cause_label', label: 'Likely cause', truncate: 200 },
            { key: 'cause_detail', label: 'Why', truncate: 320 },
          ]}
          rows={results.data?.rows}
          loading={results.isPending}
          error={results.error}
          onRetry={results.refetch}
          onRowClick={(row) => setOpen(row)}
          empty={filtered
            ? { icon: SearchX, title: 'No figures match these filters', description: 'Clear the search box or remove a filter.' }
            : { icon: GitCompareArrows, title: 'Nothing differs', description: 'Every figure matched within tolerance. Set Result to Matched to see them.' }}
          footer={<Pagination page={page} pageSize={pageSize} total={results.data?.total} onPageChange={setPage} onPageSizeChange={(size) => { setPageSize(size); setPage(1); }} />}
        />
      </div>

      {open ? <DrillDown runId={run.id} row={open} datasets={meta.data?.datasets} onClose={() => setOpen(null)} /> : null}
    </div>
  );
}
