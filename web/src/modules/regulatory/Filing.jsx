import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { ChevronDown, Download, Equal, FileSpreadsheet, FileText, GitCompareArrows, MoreHorizontal, RefreshCw, Trash2 } from 'lucide-react';
import { api, download, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatDateTime, today } from '../../lib/format.js';
import {
  Badge, Banner, Button, Card, ConfirmDialog, DataTable, DateInput, DropdownMenu, EmptyState, ErrorState, Field, IconButton, KeyValue, MenuItem, MenuSeparator, PageHeader,
  Select, Skeleton, SkeletonTable, Stepper, Tabs, useToast,
} from '../../ui';
import { FilingStatus } from './Filings.jsx';
import { PREPARE_ROLES, REVIEW_ROLES } from './periods.js';
import { formatCell, SectionTables } from './SectionTables.jsx';
import './regulatory.css';

const sign = (value) => {
  const text = String(value ?? '').trim();
  if (!text || /^-?0*(\.0*)?$/.test(text)) return '';
  return text.startsWith('-') ? 'neg' : 'pos';
};

/** The rows of one compared table that differ, one line per figure. */
function differences(table) {
  return table.rows.filter((r) => r.changed).flatMap((r) => {
    if (r.status !== 'both') return [{ key: r.label, label: r.label, only: r.status }];
    return table.columns
      .filter((col) => String(r.values[col.key].a ?? '') !== String(r.values[col.key].b ?? ''))
      .map((col) => ({ key: `${r.label}/${col.key}`, label: r.label, figure: col.label, type: col.type, ...r.values[col.key] }));
  });
}

const COMPARE_COLUMNS = [
  { key: 'label', label: 'Row' },
  {
    key: 'figure', label: 'Figure',
    render: (row) => (row.only ? <Badge tone={row.only === 'only_a' ? 'negative' : 'positive'}>{row.only === 'only_a' ? 'Only in this filing' : 'Only in the other filing'}</Badge> : row.figure),
  },
  { key: 'a', label: 'This filing', align: 'right', width: 170, render: (row) => (row.only ? null : <span className="num">{formatCell(row.a, row.type)}</span>) },
  { key: 'b', label: 'Other filing', align: 'right', width: 170, render: (row) => (row.only ? null : <span className="num">{formatCell(row.b, row.type)}</span>) },
  {
    key: 'diff', label: 'Difference', align: 'right', width: 170,
    render: (row) => {
      if (row.only) return null;
      const text = formatCell(row.diff, row.type);
      return <span className={`regulatory-diff regulatory-diff--${sign(row.diff) || 'none'} num`}>{text ? `${sign(row.diff) === 'pos' ? '+' : ''}${text}` : 'Changed'}</span>;
    },
  },
];

/** Two filings figure by figure: only the rows where something differs. */
export function Comparison({ id, otherId }) {
  const cmp = useQuery({ queryKey: ['regulatory', 'compare', String(id), String(otherId)], queryFn: () => api.get(`/regulatory/filings/${id}/compare/${otherId}`) });
  if (cmp.isPending) return <SkeletonTable rows={6} columns={5} label="Comparing filings" />;
  if (cmp.error) return <ErrorState error={cmp.error} onRetry={cmp.refetch} />;
  const c = cmp.data;
  const name = (f) => `Filing ${f.id}, ${formatDate(f.period_from)} to ${formatDate(f.period_to)}`;
  const tables = c.sections.flatMap((s) => s.tables.filter((t) => t.changed).map((t) => ({ ...t, section: s.title })));
  return (
    <section className="regulatory-compare" aria-label="Comparison">
      <Banner className="regulatory-wide" tone="neutral" icon={GitCompareArrows}>
        <strong>{c.changed}</strong> row{c.changed === 1 ? ' differs' : 's differ'} between this filing ({name(c.a)}) and the other ({name(c.b)}). The difference is the other filing less this one.
      </Banner>
      {!tables.length ? <EmptyState icon={Equal} title="Every figure is the same in both filings" description="Choose another filing to compare with, or go back to the sections." /> : null}
      {tables.map((t) => (
        <Card key={`${t.section}/${t.title}`} title={`${t.section}: ${t.title}`} flush>
          <DataTable className="regulatory-frame" frame={false} caption={`${t.title}, differences`} columns={COMPARE_COLUMNS} rows={differences(t)} rowKey="key" maxHeight="none" />
        </Card>
      ))}
    </section>
  );
}

export function Filing() {
  const { id } = useParams();
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState(null);
  const [asking, setAsking] = useState(null);
  const [filedOn, setFiledOn] = useState(today());
  const [dateError, setDateError] = useState('');
  const [other, setOther] = useState('');

  const filing = useQuery({ queryKey: ['regulatory', 'filing', id], queryFn: () => api.get(`/regulatory/filings/${id}`) });
  const all = useQuery({ queryKey: ['regulatory', 'filings'], queryFn: () => api.get('/regulatory/filings') });
  const act = useMutation({
    mutationFn: ({ action, body }) => (action === 'delete' ? api.del(`/regulatory/filings/${id}`) : api.post(`/regulatory/filings/${id}/${action}`, body)),
    onSuccess: (data, { action }) => {
      setAsking(null);
      queryClient.invalidateQueries({ queryKey: ['regulatory', 'filings'] });
      toast.success({ review: 'Filing marked reviewed', file: 'Filing marked filed', rebuild: 'Figures rebuilt', delete: 'Draft deleted' }[action]);
      if (action === 'delete') navigate('/regulatory/filings');
      else queryClient.setQueryData(['regulatory', 'filing', id], data);
    },
    onError: (error) => { setAsking(null); toast.error(errorMessage(error)); },
  });
  const file = useMutation({ mutationFn: (format) => download(`/regulatory/filings/${id}/export`, { format }, { filename: `regulatory-filing-${id}.${format}` }), onError: (error) => toast.error(errorMessage(error)) });

  if (filing.isPending) {
    return (
      <div className="regulatory-filing" role="status" aria-label="Loading filing">
        <Skeleton width={220} height={24} />
        <Skeleton height={96} radius={8} />
        <SkeletonTable rows={8} columns={5} label="Loading filing" />
      </div>
    );
  }
  if (filing.error) return <ErrorState error={filing.error} onRetry={filing.refetch} />;
  const f = filing.data;
  const sections = f.snapshot?.sections ?? [];
  const current = sections.find((s) => s.key === tab) ?? sections[0];
  const isPreparer = String(f.prepared_by) === String(user?.id);
  const canPrepare = hasRole(user, ...PREPARE_ROLES);
  const canReview = hasRole(user, ...REVIEW_ROLES);
  const period = `${formatDate(f.period_from)} to ${formatDate(f.period_to)}`;
  const others = (all.data?.rows ?? []).filter((x) => String(x.id) !== String(f.id)).map((x) => ({ value: String(x.id), label: `Filing ${x.id}: ${formatDate(x.period_from)} to ${formatDate(x.period_to)}, ${x.status}` }));
  const confirmFile = () => {
    if (!filedOn) { setDateError('Enter the date it was filed.'); return; }
    setDateError('');
    act.mutate({ action: 'file', body: { filed_on: filedOn } });
  };

  const canRebuild = f.status !== 'filed' && canPrepare;
  const canDelete = f.status === 'draft' && canPrepare;
  const steps = [
    { id: 'draft', label: 'Draft', description: `Prepared by ${f.prepared_by_name || 'unknown'}, ${formatDateTime(f.snapshot?.generated_at ?? f.created_at)}` },
    { id: 'reviewed', label: 'Reviewed', description: f.reviewed_at ? `By ${f.reviewed_by_name || 'unknown'}, ${formatDateTime(f.reviewed_at)}` : 'Waiting for a second person' },
    { id: 'filed', label: 'Filed', description: f.filed_on ? `${formatDate(f.filed_on)} by ${f.filed_by_name || 'unknown'}` : 'Not filed yet' },
  ];

  return (
    <>
      <PageHeader
        title={`Filing ${f.id}`}
        description={`${f.kind_label}, ${period}${f.strategy_name ? `, ${f.strategy_name}` : ''}. A working pack prepared to assist regulatory filing, not an official format.`}
        status={<FilingStatus status={f.status} />}
        actions={(
          <>
            {canRebuild || canDelete ? (
              <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label="More actions" variant="secondary" />}>
                {canRebuild ? <MenuItem icon={RefreshCw} onSelect={() => setAsking('rebuild')}>Rebuild figures</MenuItem> : null}
                {canRebuild && canDelete ? <MenuSeparator /> : null}
                {canDelete ? <MenuItem icon={Trash2} danger onSelect={() => setAsking('delete')}>Delete draft</MenuItem> : null}
              </DropdownMenu>
            ) : null}
            <DropdownMenu align="end" trigger={<Button icon={Download} iconRight={ChevronDown} busy={file.isPending}>Export</Button>}>
              <MenuItem icon={FileSpreadsheet} onSelect={() => file.mutate('xlsx')}>Export Excel</MenuItem>
              <MenuItem icon={FileText} onSelect={() => file.mutate('pdf')}>Export PDF</MenuItem>
            </DropdownMenu>
            {f.status === 'draft' && canReview && !isPreparer ? <Button variant="primary" onClick={() => setAsking('review')}>Mark reviewed</Button> : null}
            {f.status === 'reviewed' && canReview ? <Button variant="primary" onClick={() => { setFiledOn(today()); setDateError(''); setAsking('file'); }}>Mark filed</Button> : null}
          </>
        )}
      />
      <div className="regulatory-filing">
        {f.status === 'draft' && isPreparer ? <Banner className="regulatory-wide" tone="warning">You prepared this filing, so someone else with the compliance role has to review it.</Banner> : null}
        {f.status === 'filed' ? <Banner className="regulatory-wide" tone="success">Filed on {formatDate(f.filed_on)}. The figures are a record of what was filed and can no longer change.</Banner> : null}
        <Card padded className="regulatory-summary">
          <Stepper label="Filing status" current={f.status} steps={steps} />
          <KeyValue columns={3} className="regulatory-summary__facts" items={[
            { label: 'Accounts covered', value: String(f.snapshot?.accounts ?? '') },
            { label: 'Strategy', value: f.strategy_name || 'All strategies' },
            { label: 'Notes', value: f.notes, hidden: !f.notes },
          ]} />
        </Card>
        <div className="regulatory-viewbar">
          {other ? <h2 className="regulatory-viewbar__title">Differences from another filing</h2> : (
            <Tabs className="regulatory-viewbar__tabs" label="Sections of the filing" value={current?.key} onChange={setTab} tabs={sections.map((s, i) => ({ id: s.key, label: `${i + 1}. ${s.title}` }))} />
          )}
          <Field label="Compare with" className="regulatory-comparefield">
            <Select value={other} onChange={setOther} placeholder="No comparison" options={others} />
          </Field>
        </div>
        {other ? <Comparison id={f.id} otherId={other} /> : current ? <SectionTables tables={current.tables} notes={current.notes} /> : (
          <EmptyState icon={FileText} title="This filing has no sections" description="Rebuild the figures to run the working reports again." />
        )}
      </div>

      <ConfirmDialog
        open={asking === 'review'} title="Mark this filing reviewed?"
        message={`You confirm that you have checked the figures for ${period}. The filing can then be marked as filed. If the figures are rebuilt later it goes back to draft and needs a new review.`}
        confirmLabel="Mark reviewed" cancelLabel="Not yet" busy={act.isPending} onConfirm={() => act.mutate({ action: 'review' })} onCancel={() => setAsking(null)}
      />
      <ConfirmDialog
        open={asking === 'file'} title="Mark this filing filed?"
        message="This records the date the pack was filed. From then on the figures and notes are frozen: they cannot be rebuilt, edited or deleted, whatever changes in the books."
        confirmLabel="Mark filed" cancelLabel="Not yet" busy={act.isPending} onConfirm={confirmFile} onCancel={() => setAsking(null)}
      >
        <Field label="Filed on" required error={dateError}><DateInput value={filedOn} onChange={setFiledOn} /></Field>
      </ConfirmDialog>
      <ConfirmDialog
        open={asking === 'rebuild'} title="Rebuild the figures?"
        message={`Every section is run again from the books as they stand now and replaces the stored figures.${f.status === 'reviewed' ? ' The review is cleared: the filing goes back to draft.' : ''}`}
        confirmLabel="Rebuild figures" cancelLabel="Keep figures" busy={act.isPending} onConfirm={() => act.mutate({ action: 'rebuild' })} onCancel={() => setAsking(null)}
      />
      <ConfirmDialog
        open={asking === 'delete'} title="Delete this draft?" destructive
        message="The draft and its stored figures are removed. Nothing in the books changes; you can prepare the filing again."
        confirmLabel="Delete draft" cancelLabel="Keep draft" busy={act.isPending} onConfirm={() => act.mutate({ action: 'delete' })} onCancel={() => setAsking(null)}
      />
    </>
  );
}
