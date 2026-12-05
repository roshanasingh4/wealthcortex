// Output in the regulator's layouts: the format catalogue, validation and generation for one format, and the
// filing register of what was generated, reviewed and filed.
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { ClipboardCheck, Download, FileSpreadsheet, FileStack, FileText, ListChecks, MoreHorizontal, SearchX, TableProperties, Trash2 } from 'lucide-react';
import { api, download, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatDateTime, today } from '../../lib/format.js';
import {
  Badge, Banner, Button, Card, ConfirmDialog, CopyButton, DataTable, DateInput, DropdownMenu, EmptyState, ErrorState, Field, FilterBar, FilterChip, FormGrid, IconButton, KeyValue, MenuItem, PageHeader,
  RefPicker, Skeleton, SkeletonTable, StatusBadge, Stepper, Tabs, TextInput, useToast,
} from '../../ui';
import { PREPARE_ROLES, REVIEW_ROLES, lastHalfYear, lastMonth, lastQuarter } from './periods.js';
import './regulatory.css';

const VERIFICATION_TONE = { verified: 'positive', regulation_text: 'warning', secondary: 'negative' };
const REGISTER_STATUS = {
  generated: { tone: 'warning', label: 'Generated, awaiting review' },
  reviewed: { tone: 'info', label: 'Reviewed, not filed' },
  filed: { tone: 'positive', label: 'Filed' },
};
const LEVELS = { error: { tone: 'negative', label: 'Must fix' }, warning: { tone: 'warning', label: 'Check' }, info: { tone: 'neutral', label: 'Note' } };
const PERIOD_OF = { month: lastMonth, quarter: lastQuarter, half_year: lastHalfYear };
const PERIOD_WORD = { month: 'a calendar month', quarter: 'a calendar quarter', half_year: 'a half year ending 30 September or 31 March' };
const CLASSIFICATIONS = [
  { label: 'Account classifications', path: '/r/regulatory-account-classes' }, { label: 'Strategy classifications', path: '/r/regulatory-strategy-classes' },
  { label: 'Security classifications', path: '/r/regulatory-security-classes' },
];

export const VerificationBadge = ({ format }) => <Badge tone={VERIFICATION_TONE[format.verification] ?? 'neutral'}>{format.verification_label}</Badge>;
export const RegisterStatus = ({ status }) => <StatusBadge status={status} tone={REGISTER_STATUS[status]?.tone} label={REGISTER_STATUS[status]?.label} />;
const sourceLine = (source) => `${source.title}. ${source.reference}, ${formatDate(source.date)}`;

/** Template version, source and verification level of a format, its known gaps, and the standing review line. */
export function FormatNote({ format, reviewLine }) {
  return (
    <Card padded className="regulatory-note" title="About this layout" aria-label="About this layout">
      <KeyValue columns={2} items={[
        { label: 'Template version', value: `${format.version}, effective from ${formatDate(format.effective_from)}` },
        { label: 'Verification', value: <VerificationBadge format={format} /> },
        { label: 'Source', value: sourceLine(format.source) },
        { label: 'What was checked', value: format.verification_note },
      ]} />
      {format.known_gaps?.length ? (
        <div>
          <h3 className="regulatory-note__heading">Known gaps</h3>
          <ul className="regulatory-note__gaps">{format.known_gaps.map((gap) => <li key={gap}>{gap}</li>)}</ul>
        </div>
      ) : null}
      <Banner tone={format.verification === 'verified' ? 'neutral' : 'warning'} icon={ClipboardCheck}>{reviewLine}</Banner>
    </Card>
  );
}

/** The filled layout: one tab per sheet, one framed table per table of the sheet, headings as generated. */
export function DocumentTables({ document: doc }) {
  const [sheet, setSheet] = useState(null);
  const sheets = doc?.sheets ?? [];
  const current = sheets.find((s) => s.name === sheet) ?? sheets[0];
  if (!current) return null;
  return (
    <section className="regulatory-tables" aria-label="Layout as generated">
      <Tabs label="Sheets of the layout" value={current.name} onChange={setSheet} tabs={sheets.map((s) => ({ id: s.name, label: s.name }))} />
      {current.heading ? <h2 className="regulatory-viewbar__title">{current.heading}</h2> : null}
      {current.tables.map((t) => {
        let at = 0;
        const groupOf = (t.groups ?? []).flatMap((g) => Array(g.span).fill(g.label));
        const columns = t.header.map((label, i) => ({
          key: `c${i}`, label: groupOf[i] ? `${groupOf[i]}: ${label}` : label, align: i > 0 && t.rows.some((r) => !['text', 'serial', 'date'].includes(r.types[i])) ? 'right' : 'left',
          render: (row) => <span className={row.total ? 'regulatory-cell--subtotal' : undefined}>{row[`c${i}`]}</span>,
        }));
        const rows = t.rows.map((r) => ({ key: `${t.key}/${(at += 1)}`, total: r.total, ...Object.fromEntries(r.cells.map((v, i) => [`c${i}`, v])) }));
        return (
          <Card key={t.key} title={t.title} description={t.subtitle || undefined} flush>
            <DataTable
              className="regulatory-frame" frame={false} caption={t.title} columns={columns} rows={rows} rowKey="key" maxHeight={rows.length > 30 ? undefined : 'none'}
              empty={{ icon: TableProperties, title: 'Nothing to report', description: 'No rows meet this table for the period.' }}
            />
            {t.notes?.length ? <ul className="regulatory-notes regulatory-notes--plain">{t.notes.map((n) => <li key={n}>{n}</li>)}</ul> : null}
          </Card>
        );
      })}
    </section>
  );
}

/** Validation findings and cross-checks of a run. */
export function ValidationResults({ validation, crossChecks }) {
  const errors = validation.filter((v) => v.level === 'error').length;
  const failed = crossChecks.filter((c) => !c.ok).length;
  return (
    <>
      <Card title="Validation" description={validation.length ? `${validation.length} finding${validation.length === 1 ? '' : 's'}, ${errors} to fix before the files can be generated` : undefined} flush>
        <DataTable
          className="regulatory-frame" frame={false} caption="Validation findings" rowKey="key" maxHeight="none"
          columns={[
            { key: 'level', label: 'Level', width: 110, render: (row) => <Badge tone={LEVELS[row.level].tone}>{LEVELS[row.level].label}</Badge> },
            { key: 'message', label: 'What was found and what to do' },
          ]}
          rows={validation.map((v, i) => ({ ...v, key: `${v.code}/${i}` }))}
          empty={{ icon: ListChecks, title: 'Nothing missing or inconsistent', description: 'Every classification the layout needs is set and the totals agree.' }}
        />
      </Card>
      <Card title="Cross-checks" description={crossChecks.length ? `${crossChecks.length - failed} of ${crossChecks.length} agree with the valuation and accounting records for the same period` : undefined} flush>
        <DataTable
          className="regulatory-frame" frame={false} caption="Cross-checks" rowKey="check" maxHeight="none"
          columns={[
            { key: 'check', label: 'Check' },
            { key: 'expected', label: 'Expected', align: 'right', width: 160, render: (row) => <span className="num">{row.expected}</span> },
            { key: 'reported', label: 'In the report', align: 'right', width: 160, render: (row) => <span className="num">{row.reported}</span> },
            { key: 'difference', label: 'Difference', align: 'right', width: 130, render: (row) => <span className="num">{row.difference}</span> },
            { key: 'ok', label: 'Result', width: 120, render: (row) => <Badge tone={row.ok ? 'positive' : row.rounding ? 'warning' : 'negative'}>{row.ok ? 'Agrees' : row.rounding ? 'Rounding' : 'Differs'}</Badge> },
          ]}
          rows={crossChecks}
          empty={{ icon: ListChecks, title: 'No cross-checks for this layout', description: 'This layout has no totals to check against other records.' }}
        />
      </Card>
    </>
  );
}

/** The catalogue: every layout that can be produced, with its template version, source and verification level. */
export function Formats() {
  const navigate = useNavigate();
  const catalogue = useQuery({ queryKey: ['regulatory', 'formats'], queryFn: () => api.get('/regulatory/formats') });
  const data = catalogue.data;
  return (
    <>
      <PageHeader
        title="Regulatory formats"
        description="Reports laid out the way the regulator's circulars and templates set them out, filled from the books, checked and entered in the filing register."
        actions={<Button icon={FileStack} onClick={() => navigate('/regulatory/format-filings')}>Filing register</Button>}
      />
      <div className="regulatory-page">
        {data ? <Banner className="regulatory-wide" tone="neutral" icon={ClipboardCheck}>{data.review_line}</Banner> : null}
        <DataTable
          className="regulatory-frame" caption="Regulatory formats" rowKey="code"
          columns={[
            { key: 'name', label: 'Format', render: (row) => <span className="regulatory-filingname">{row.name}</span> },
            { key: 'audience', label: 'For' },
            { key: 'frequency', label: 'When' },
            { key: 'version', label: 'Template version', width: 150, render: (row) => `${row.version}, from ${formatDate(row.effective_from)}` },
            { key: 'source', label: 'Source', render: (row) => <span className="muted">{row.source.reference}, {formatDate(row.source.date)}</span> },
            { key: 'verification', label: 'Verification', render: (row) => <VerificationBadge format={row} /> },
          ]}
          rows={data?.formats} loading={catalogue.isPending} error={catalogue.error} onRetry={catalogue.refetch}
          onRowClick={(row) => navigate(`/regulatory/formats/${row.code}`)}
        />
        {data ? (
          <>
            <Card title="Classifications the layouts need" description="Investor categories, how each strategy is reported and how securities are classed. Validation says which ones are missing." padded>
              <div className="regulatory-links">{CLASSIFICATIONS.map((c) => <Button key={c.path} onClick={() => navigate(c.path)}>{c.label}</Button>)}</div>
            </Card>
            <Card title="Not produced" description="Formats that were looked at and are not generated here, so nobody assumes they are." flush>
              <DataTable
                className="regulatory-frame" frame={false} caption="Formats not produced" rowKey="name" maxHeight="none"
                columns={[{ key: 'name', label: 'Format', width: 340 }, { key: 'reason', label: 'Why not' }]} rows={data.not_covered}
              />
            </Card>
          </>
        ) : null}
      </div>
    </>
  );
}

/** One format: its source note, a period, validation with cross-checks and a preview, and generation. */
export function Format() {
  const { code } = useParams();
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const catalogue = useQuery({ queryKey: ['regulatory', 'formats'], queryFn: () => api.get('/regulatory/formats') });
  const format = catalogue.data?.formats.find((f) => f.code === code);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [accountId, setAccountId] = useState(null);
  const [errors, setErrors] = useState({});
  const [result, setResult] = useState(null);
  const [failure, setFailure] = useState('');

  useEffect(() => {
    if (!format) return;
    const range = (PERIOD_OF[format.period] ?? lastQuarter)(today());
    setFrom(range.from); setTo(range.to); setResult(null); setFailure('');
  }, [format?.code]);

  const body = () => ({ period_from: from, period_to: to, ...(format.subject === 'account' ? { subject_id: accountId } : {}) });
  const onError = (error) => { setErrors(fieldErrors(error)); setFailure(errorMessage(error)); };
  const check = useMutation({ mutationFn: () => api.post(`/regulatory/formats/${code}/validate`, body()), onSuccess: (data) => { setResult(data); setFailure(''); }, onError });
  const generate = useMutation({
    mutationFn: () => api.post(`/regulatory/formats/${code}/generate`, body()),
    onSuccess: (entry) => { toast.success('Files generated and entered in the filing register'); navigate(`/regulatory/format-filings/${entry.id}`); },
    onError,
  });
  const submit = (e) => {
    e.preventDefault();
    const found = {};
    if (!from) found.period_from = 'Enter the first day of the period.';
    if (!to) found.period_to = 'Enter the last day of the period.';
    else if (from && to < from) found.period_to = 'The period cannot end before it starts.';
    if (format.subject === 'account' && !accountId) found.subject_id = 'Choose the account the report is for.';
    setErrors(found); setFailure(''); setResult(null);
    if (!Object.keys(found).length) check.mutate();
  };
  const changed = (set) => (value) => { set(value); setResult(null); };

  if (catalogue.isPending) return <div className="regulatory-page" role="status" aria-label="Loading format"><Skeleton width={260} height={24} /><Skeleton height={140} radius={8} /></div>;
  if (catalogue.error) return <ErrorState error={catalogue.error} onRetry={catalogue.refetch} />;
  if (!format) return <EmptyState icon={SearchX} title="This format does not exist" description="Go back to the list of regulatory formats and choose one." action={<Button onClick={() => navigate('/regulatory/formats')}>Regulatory formats</Button>} />;
  const canGenerate = hasRole(user, ...PREPARE_ROLES);

  return (
    <>
      <PageHeader title={format.name} description={`${format.audience}. ${format.frequency}.`} status={<VerificationBadge format={format} />} />
      <div className="regulatory-page">
        <FormatNote format={format} reviewLine={catalogue.data.review_line} />
        <Card title="Period" description={`This layout is for ${PERIOD_WORD[format.period] ?? 'a period'}.`} padded>
          <form onSubmit={submit} noValidate className="stack">
            {failure ? <Banner tone="error" title="The format could not be run.">{failure}</Banner> : null}
            <FormGrid columns={format.subject === 'account' ? 3 : 2}>
              <Field label="From" required error={errors.period_from}><DateInput value={from} onChange={changed(setFrom)} /></Field>
              <Field label="To" required error={errors.period_to}><DateInput value={to} onChange={changed(setTo)} /></Field>
              {format.subject === 'account' ? <Field label="Account" required error={errors.subject_id} help="The report is for one client account"><RefPicker resource="accounts" value={accountId} onChange={changed(setAccountId)} /></Field> : null}
            </FormGrid>
            <div className="regulatory-links">
              <Button type="submit" variant={result?.can_generate ? 'secondary' : 'primary'} icon={ListChecks} busy={check.isPending}>Check and preview</Button>
              {canGenerate ? <Button variant="primary" icon={FileSpreadsheet} disabled={!result?.can_generate} busy={generate.isPending} onClick={() => generate.mutate()}>Generate files</Button> : null}
            </div>
          </form>
        </Card>
        {result ? (
          <>
            {result.can_generate
              ? <Banner className="regulatory-wide" tone={result.warnings ? 'warning' : 'success'}>{result.warnings ? `Nothing stops generation, but ${result.warnings} point${result.warnings === 1 ? ' needs' : 's need'} a look first.` : 'Nothing is missing and the totals agree. The files can be generated.'}</Banner>
              : <Banner className="regulatory-wide" tone="error" title="The files cannot be generated yet.">{result.errors} problem{result.errors === 1 ? '' : 's'} must be fixed first. Each one says what to do.</Banner>}
            <ValidationResults validation={result.validation} crossChecks={result.cross_checks} />
            <DocumentTables document={result.document} />
          </>
        ) : (
          <EmptyState icon={ListChecks} title="Check the period before generating" description="Checking lists what is missing or inconsistent, compares the totals with the valuation records and shows the layout filled in. Nothing is stored until you generate the files." />
        )}
      </div>
    </>
  );
}

/** The filing register: every set of files generated in a regulator's layout. */
export function FormatFilings() {
  const navigate = useNavigate();
  const [status, setStatus] = useState('');
  const [code, setCode] = useState('');
  const register = useQuery({ queryKey: ['regulatory', 'format-filings'], queryFn: () => api.get('/regulatory/format-filings') });
  const all = register.data?.rows;
  const formats = [...new Map((all ?? []).map((r) => [r.format_code, r.format_name])).entries()].map(([value, label]) => ({ value, label }));
  const filtered = Boolean(status || code);
  const rows = all?.filter((r) => (!status || r.status === status) && (!code || r.format_code === code));
  return (
    <>
      <PageHeader
        title="Filing register"
        description="Files generated in a regulator's layout: the period, the template version, who generated them, the hash of each file, and their review and filing."
        actions={<Button variant="primary" icon={FileSpreadsheet} onClick={() => navigate('/regulatory/formats')}>Regulatory formats</Button>}
      />
      <FilterBar aria-label="Filters" onClear={filtered ? () => { setStatus(''); setCode(''); } : undefined}>
        <FilterChip label="Status" value={status} onChange={setStatus} options={Object.entries(REGISTER_STATUS).map(([value, s]) => ({ value, label: s.label }))} />
        <FilterChip label="Format" value={code} onChange={setCode} options={formats} />
      </FilterBar>
      <DataTable
        className="regulatory-frame" caption="Filing register" rowKey="id"
        columns={[
          { key: 'id', label: 'Entry', width: 90, render: (row) => <span className="regulatory-filingname">{`Entry ${row.id}`}</span> },
          { key: 'format_name', label: 'Format', render: (row) => (row.subject_label ? `${row.format_name}: ${row.subject_label}` : row.format_name) },
          { key: 'period_from', label: 'Period', format: (v, row) => `${formatDate(v)} to ${formatDate(row.period_to)}` },
          { key: 'template_version', label: 'Template', width: 100 },
          { key: 'status', label: 'Status', render: (row) => <RegisterStatus status={row.status} /> },
          { key: 'generated_by_name', label: 'Generated by' },
          { key: 'sha256_xlsx', label: 'Excel file hash', render: (row) => <span className="regulatory-hash" title={row.sha256_xlsx}>{row.sha256_xlsx.slice(0, 12)}</span> },
          { key: 'filed_on', label: 'Filed on', format: 'date' },
        ]}
        rows={rows} loading={register.isPending} error={register.error} onRetry={register.refetch}
        onRowClick={(row) => navigate(`/regulatory/format-filings/${row.id}`)}
        empty={filtered
          ? { icon: SearchX, title: 'No entries match these filters', description: 'Remove a filter to see every entry.' }
          : { icon: FileStack, title: 'Nothing generated yet', description: 'Choose a regulatory format, check a period and generate its files. They are entered here.' }}
      />
    </>
  );
}

/** One register entry: status, hashes, downloads, review and filing, and the layout exactly as generated. */
export function FormatFiling() {
  const { id } = useParams();
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(null);
  const [filedOn, setFiledOn] = useState(today());
  const [reference, setReference] = useState('');
  const [dateError, setDateError] = useState('');
  const entry = useQuery({ queryKey: ['regulatory', 'format-filing', id], queryFn: () => api.get(`/regulatory/format-filings/${id}`) });
  const act = useMutation({
    mutationFn: ({ action, body }) => (action === 'delete' ? api.del(`/regulatory/format-filings/${id}`) : api.post(`/regulatory/format-filings/${id}/${action}`, body)),
    onSuccess: (data, { action }) => {
      setAsking(null);
      queryClient.invalidateQueries({ queryKey: ['regulatory', 'format-filings'] });
      toast.success({ review: 'Entry marked reviewed', file: 'Entry marked filed', delete: 'Entry deleted' }[action]);
      if (action === 'delete') navigate('/regulatory/format-filings');
      else queryClient.setQueryData(['regulatory', 'format-filing', id], data);
    },
    onError: (error) => { setAsking(null); toast.error(errorMessage(error)); },
  });
  const file = useMutation({ mutationFn: (format) => download(`/regulatory/format-filings/${id}/download`, { format }, { filename: `${entry.data.file_name}.${format}` }), onError: (error) => toast.error(errorMessage(error)) });

  if (entry.isPending) return <div className="regulatory-filing" role="status" aria-label="Loading entry"><Skeleton width={220} height={24} /><Skeleton height={96} radius={8} /><SkeletonTable rows={8} columns={5} label="Loading entry" /></div>;
  if (entry.error) return <ErrorState error={entry.error} onRetry={entry.refetch} />;
  const f = entry.data;
  const doc = f.document;
  const isMaker = String(f.generated_by) === String(user?.id);
  const canReview = hasRole(user, ...REVIEW_ROLES);
  const canDelete = f.status === 'generated' && hasRole(user, ...PREPARE_ROLES);
  const period = `${formatDate(f.period_from)} to ${formatDate(f.period_to)}`;
  const steps = [
    { id: 'generated', label: 'Generated', description: `By ${f.generated_by_name || 'unknown'}, ${formatDateTime(f.generated_at)}` },
    { id: 'reviewed', label: 'Reviewed', description: f.reviewed_at ? `By ${f.reviewed_by_name || 'unknown'}, ${formatDateTime(f.reviewed_at)}` : 'Waiting for a second person' },
    { id: 'filed', label: 'Filed', description: f.filed_on ? `${formatDate(f.filed_on)} by ${f.filed_by_name || 'unknown'}` : 'Not filed yet' },
  ];
  const confirmFile = () => {
    if (!filedOn) { setDateError('Enter the date it was filed.'); return; }
    setDateError('');
    act.mutate({ action: 'file', body: { filed_on: filedOn, filing_reference: reference || undefined } });
  };
  const format = { version: doc.template_version, effective_from: doc.effective_from, source: doc.source, verification: doc.verification, verification_label: doc.verification_label, verification_note: doc.verification_note, known_gaps: doc.known_gaps };

  return (
    <>
      <PageHeader
        title={`Entry ${f.id}`} description={`${f.format_name}${f.subject_label ? `, ${f.subject_label}` : ''}, ${period}.`} status={<RegisterStatus status={f.status} />}
        actions={(
          <>
            {canDelete ? (
              <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label="More actions" variant="secondary" />}>
                <MenuItem icon={Trash2} danger onSelect={() => setAsking('delete')}>Delete entry</MenuItem>
              </DropdownMenu>
            ) : null}
            <DropdownMenu align="end" trigger={<Button icon={Download} busy={file.isPending}>Download</Button>}>
              <MenuItem icon={FileSpreadsheet} onSelect={() => file.mutate('xlsx')}>Download Excel</MenuItem>
              <MenuItem icon={FileText} onSelect={() => file.mutate('csv')}>Download CSV</MenuItem>
            </DropdownMenu>
            {f.status === 'generated' && canReview && !isMaker ? <Button variant="primary" onClick={() => setAsking('review')}>Mark reviewed</Button> : null}
            {f.status === 'reviewed' && canReview ? <Button variant="primary" onClick={() => { setFiledOn(today()); setReference(''); setDateError(''); setAsking('file'); }}>Mark filed</Button> : null}
          </>
        )}
      />
      <div className="regulatory-filing">
        {f.status === 'generated' && isMaker ? <Banner className="regulatory-wide" tone="warning">You generated these files, so someone else with the compliance role has to review them.</Banner> : null}
        {f.status === 'filed' ? <Banner className="regulatory-wide" tone="success">Filed on {formatDate(f.filed_on)}{f.filing_reference ? `, reference ${f.filing_reference}` : ''}. This entry is a record of what was filed and can no longer change.</Banner> : null}
        <Card padded className="regulatory-summary">
          <Stepper label="Status" current={f.status} steps={steps} />
          <KeyValue columns={2} className="regulatory-summary__facts" items={[
            { label: 'Excel file hash (SHA-256)', value: <CopyButton value={f.sha256_xlsx} label="Copy Excel file hash">{f.sha256_xlsx}</CopyButton> },
            { label: 'CSV file hash (SHA-256)', value: <CopyButton value={f.sha256_csv} label="Copy CSV file hash">{f.sha256_csv}</CopyButton> },
            { label: 'Validation findings when generated', value: String(f.findings) },
            { label: 'Notes', value: f.notes, hidden: !f.notes },
          ]} />
        </Card>
        <FormatNote format={format} reviewLine={f.review_line} />
        <ValidationResults validation={f.validation} crossChecks={f.cross_checks} />
        <DocumentTables document={doc} />
      </div>
      <ConfirmDialog
        open={asking === 'review'} title="Mark these files reviewed?"
        message={`You confirm that you have checked the figures and the layout for ${period} against the regulator's current requirements. The entry can then be marked as filed.`}
        confirmLabel="Mark reviewed" cancelLabel="Not yet" busy={act.isPending} onConfirm={() => act.mutate({ action: 'review' })} onCancel={() => setAsking(null)}
      />
      <ConfirmDialog
        open={asking === 'file'} title="Mark this entry filed?"
        message="This records when the files were filed or published. From then on the entry is frozen and cannot be deleted."
        confirmLabel="Mark filed" cancelLabel="Not yet" busy={act.isPending} onConfirm={confirmFile} onCancel={() => setAsking(null)}
      >
        <FormGrid columns={1}>
          <Field label="Filed on" required error={dateError}><DateInput value={filedOn} onChange={setFiledOn} /></Field>
          <Field label="Reference" optional help="For example the acknowledgement number from the portal"><TextInput value={reference} onChange={setReference} /></Field>
        </FormGrid>
      </ConfirmDialog>
      <ConfirmDialog
        open={asking === 'delete'} title="Delete this entry?" destructive
        message="The generated files and this register entry are removed. Nothing in the books changes; you can generate the files again."
        confirmLabel="Delete entry" cancelLabel="Keep entry" busy={act.isPending} onConfirm={() => act.mutate({ action: 'delete' })} onCancel={() => setAsking(null)}
      />
    </>
  );
}
