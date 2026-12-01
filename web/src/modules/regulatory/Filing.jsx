import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { api, download, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatDateTime, today } from '../../lib/format.js';
import { Button, ConfirmDialog, DateInput, ErrorState, Field, KeyValue, PageHeader, Select, Spinner, Tabs, useToast } from '../../ui';
import { FilingStatus } from './Filings.jsx';
import { PREPARE_ROLES, REVIEW_ROLES } from './periods.js';
import { formatCell, SectionTables } from './SectionTables.jsx';
import './regulatory.css';

/** Two filings figure by figure: only the rows where something differs. */
export function Comparison({ id, otherId }) {
  const cmp = useQuery({ queryKey: ['regulatory', 'compare', String(id), String(otherId)], queryFn: () => api.get(`/regulatory/filings/${id}/compare/${otherId}`) });
  if (cmp.isPending) return <Spinner label="Comparing filings" />;
  if (cmp.error) return <ErrorState error={cmp.error} onRetry={cmp.refetch} />;
  const c = cmp.data;
  const name = (f) => `Filing ${f.id}, ${formatDate(f.period_from)} to ${formatDate(f.period_to)}`;
  const tables = c.sections.flatMap((s) => s.tables.filter((t) => t.changed).map((t) => ({ ...t, section: s.title })));
  return (
    <section className="regulatory-compare" aria-label="Comparison">
      <p>
        <strong>{c.changed}</strong> row{c.changed === 1 ? '' : 's'} differ between this filing ({name(c.a)}) and the other ({name(c.b)}). The difference is the other filing less this one.
      </p>
      {!tables.length ? <p className="muted">Every figure is the same in both filings.</p> : null}
      {tables.map((t) => (
        <div key={`${t.section}/${t.title}`}>
          <h3>{t.section}: {t.title}</h3>
          <table>
            <caption className="visually-hidden">{t.title}, differences</caption>
            <thead><tr><th scope="col">Row</th><th scope="col">Figure</th><th scope="col" className="is-right">This filing</th><th scope="col" className="is-right">Other filing</th><th scope="col" className="is-right">Difference</th></tr></thead>
            <tbody>
              {t.rows.filter((r) => r.changed).flatMap((r) => {
                if (r.status !== 'both') return [<tr key={r.label}><td>{r.label}</td><td colSpan={4}>{r.status === 'only_a' ? 'Only in this filing' : 'Only in the other filing'}</td></tr>];
                return t.columns.filter((col) => String(r.values[col.key].a ?? '') !== String(r.values[col.key].b ?? '')).map((col) => (
                  <tr key={`${r.label}/${col.key}`}>
                    <td>{r.label}</td><td>{col.label}</td>
                    <td className="is-right">{formatCell(r.values[col.key].a, col.type)}</td><td className="is-right">{formatCell(r.values[col.key].b, col.type)}</td>
                    <td className="is-right">{formatCell(r.values[col.key].diff, col.type)}</td>
                  </tr>
                ));
              })}
            </tbody>
          </table>
        </div>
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

  if (filing.isPending) return <Spinner label="Loading filing" />;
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

  return (
    <>
      <PageHeader
        title={`Filing ${f.id}`}
        description={`${f.kind_label}, ${period}${f.strategy_name ? `, ${f.strategy_name}` : ''}. A working pack prepared to assist regulatory filing, not an official format.`}
        back={{ to: '/regulatory/filings', label: 'filings' }}
        status={<FilingStatus status={f.status} />}
        actions={(
          <>
            <Button onClick={() => file.mutate('xlsx')} busy={file.isPending && file.variables === 'xlsx'}>Export Excel</Button>
            <Button onClick={() => file.mutate('pdf')} busy={file.isPending && file.variables === 'pdf'}>Export PDF</Button>
            {f.status === 'draft' && canPrepare ? <Button variant="danger" onClick={() => setAsking('delete')}>Delete draft</Button> : null}
            {f.status !== 'filed' && canPrepare ? <Button onClick={() => setAsking('rebuild')}>Rebuild figures</Button> : null}
            {f.status === 'draft' && canReview && !isPreparer ? <Button variant="primary" onClick={() => setAsking('review')}>Mark reviewed</Button> : null}
            {f.status === 'reviewed' && canReview ? <Button variant="primary" onClick={() => { setFiledOn(today()); setDateError(''); setAsking('file'); }}>Mark filed</Button> : null}
          </>
        )}
      />
      <div className="stack-lg">
        {f.status === 'draft' && isPreparer ? <p className="regulatory-notice regulatory-notice--pending">You prepared this filing, so someone else with the compliance role has to review it.</p> : null}
        {f.status === 'filed' ? <p className="regulatory-notice">Filed on {formatDate(f.filed_on)}. The figures are a record of what was filed and can no longer change.</p> : null}
        <KeyValue columns={3} items={[
          { label: 'Prepared', value: `${f.prepared_by_name || 'Unknown'}, ${formatDateTime(f.snapshot?.generated_at ?? f.created_at)}` },
          { label: 'Reviewed', value: f.reviewed_at ? `${f.reviewed_by_name || 'Unknown'}, ${formatDateTime(f.reviewed_at)}` : null, hidden: !f.reviewed_at },
          { label: 'Filed', value: f.filed_on ? `${formatDate(f.filed_on)} by ${f.filed_by_name || 'unknown'}` : null, hidden: !f.filed_on },
          { label: 'Accounts covered', value: String(f.snapshot?.accounts ?? '') },
          { label: 'Notes', value: f.notes, hidden: !f.notes },
        ]} />
        <Field label="Compare with" help="Shows the figures that differ from another period or another draft">
          <Select value={other} onChange={setOther} placeholder="No comparison" options={others} />
        </Field>
        {other ? <Comparison id={f.id} otherId={other} /> : (
          <>
            <Tabs label="Sections of the filing" value={current?.key} onChange={setTab} tabs={sections.map((s, i) => ({ id: s.key, label: `${i + 1}. ${s.title}` }))} />
            {current ? <SectionTables tables={current.tables} notes={current.notes} /> : <p className="muted">This filing has no sections.</p>}
          </>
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
