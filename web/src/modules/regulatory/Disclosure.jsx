import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, download, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, today } from '../../lib/format.js';
import { Download, Eye, FileText, Files } from 'lucide-react';
import { Banner, Button, ConfirmDialog, DateInput, EmptyState, ErrorState, Field, FormSection, PageHeader, RefPicker, Skeleton, SkeletonTable, useToast } from '../../ui';
import { lastQuarter } from './periods.js';
import { SectionTables } from './SectionTables.jsx';
import './regulatory.css';

const BULK_ROLES = ['admin', 'compliance', 'operations'];

export function Disclosure() {
  const { user } = useAuth();
  const coverage = useCoverage();
  const toast = useToast();
  const initial = lastQuarter(today());
  const [accountId, setAccountId] = useState(coverage.scope_kind === 'account' ? coverage.scope_id : null);
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [shown, setShown] = useState(null);
  const [error, setError] = useState('');
  const [asking, setAsking] = useState(false);
  const [generated, setGenerated] = useState(null);

  const valid = () => {
    if (!from || !to) return 'Enter the period.';
    if (from > to) return 'The period cannot end before it starts.';
    return '';
  };
  const request = shown ? { scope_kind: 'account', scope_id: shown.accountId, from: shown.from, to: shown.to } : null;
  const statement = useQuery({ queryKey: ['regulatory', 'disclosure', request], queryFn: () => api.get('/reports/investor-disclosure-statement/run', request), enabled: Boolean(request) });
  const pdf = useMutation({
    mutationFn: () => download('/reports/investor-disclosure-statement/run', { ...request, format: 'pdf' }, { filename: 'investor-disclosure-statement.pdf' }),
    onError: (e) => toast.error(errorMessage(e)),
  });
  const bulk = useMutation({
    mutationFn: () => api.post('/regulatory/disclosure/generate-all', { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined, from, to }),
    onSuccess: (data) => {
      setAsking(false);
      setGenerated(data);
      toast.success(`${data.generated} statement${data.generated === 1 ? '' : 's'} generated`);
      if (data.failed.length) toast.error(`${data.failed.length} could not be generated: ${data.failed[0].account_code}, ${data.failed[0].error}`);
    },
    onError: (e) => { setAsking(false); toast.error(errorMessage(e)); },
  });
  const preview = (e) => {
    e.preventDefault();
    const problem = !accountId ? 'Choose an account.' : valid();
    setError(problem);
    if (!problem) setShown({ accountId, from, to });
  };
  const askBulk = () => {
    const problem = valid();
    setError(problem);
    if (!problem) setAsking(true);
  };
  const r = statement.data;

  return (
    <>
      <PageHeader
        title="Investor disclosure statement"
        description="The periodic statement for one account: value, capital flows, holdings, transactions, income, fees and performance against benchmark."
        actions={hasRole(user, ...BULK_ROLES) ? <Button icon={Files} onClick={askBulk}>Generate for all accounts in coverage</Button> : null}
      />
      <div className="regulatory-page">
        <form onSubmit={preview} noValidate>
          <FormSection
            title="Statement" description="One account over one period." columns={0}
            actions={<Button type="submit" variant="primary" icon={Eye}>Preview statement</Button>}
          >
            <div className="regulatory-pick">
              <Field label="Account" error={error}><RefPicker resource="accounts" value={accountId} onChange={setAccountId} /></Field>
              <Field label="From"><DateInput value={from} onChange={setFrom} /></Field>
              <Field label="To"><DateInput value={to} onChange={setTo} /></Field>
            </div>
          </FormSection>
        </form>
        {generated ? (
          <Banner tone="success" onDismiss={() => setGenerated(null)}>
            {generated.generated} of {generated.accounts} statement{generated.accounts === 1 ? '' : 's'} generated for {coverage.scope_label}. They are in the <Link to="/reports/library">report library</Link>.
          </Banner>
        ) : null}
        {!shown ? <EmptyState icon={FileText} title="Pick an account and a period" description="Preview the statement here, then download it as a PDF to send to the client." /> : null}
        {shown && statement.isPending ? (
          <div className="regulatory-statement" role="status" aria-label="Preparing statement">
            <Skeleton width={320} height={20} />
            <SkeletonTable rows={6} columns={4} label="Preparing statement" />
          </div>
        ) : null}
        {shown && statement.error ? <ErrorState error={statement.error} onRetry={statement.refetch} /> : null}
        {shown && r ? (
          <article className="regulatory-statement" aria-label={r.title}>
            <header className="regulatory-statement__head">
              <div>
                <h2>{r.title}</h2>
                <p className="muted">{formatDate(shown.from)} to {formatDate(shown.to)}</p>
              </div>
              <Button icon={Download} onClick={() => pdf.mutate()} busy={pdf.isPending}>Download PDF</Button>
            </header>
            <SectionTables tables={r.sections} notes={r.notes} />
          </article>
        ) : null}
      </div>
      <ConfirmDialog
        open={asking} title="Generate statements for every account?"
        message={`One PDF statement for ${formatDate(from)} to ${formatDate(to)} is generated and stored in the report library for each account in the coverage: ${coverage.scope_label}. Fund accounts and fund investors are left out. This can take a while for many accounts.`}
        confirmLabel="Generate statements" cancelLabel="Not now" busy={bulk.isPending} onConfirm={() => bulk.mutate()} onCancel={() => setAsking(false)}
      />
    </>
  );
}
