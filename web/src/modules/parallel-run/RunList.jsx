import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { GitCompareArrows, Plus } from 'lucide-react';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.jsx';
import { formatDateTime, formatPct } from '../../lib/format.js';
import { Banner, Button, DataTable, DateInput, Dialog, Field, PageHeader, Select, StatusBadge, TextInput, useToast } from '../../ui';
import { canWrite, keys, lotMethodOptions, runStatus } from './util.js';

const BLANK = { name: '', source_system: '', opening_date: '', lot_method: 'fifo' };

/** The "New run" dialog: a name, the other system, the opening date and how lots are matched. */
function NewRunDialog({ open, onClose, lotMethods }) {
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [values, setValues] = useState(BLANK);
  const [errors, setErrors] = useState({});
  const [problem, setProblem] = useState('');
  const set = (key) => (value) => setValues((v) => ({ ...v, [key]: value }));

  const create = useMutation({
    mutationFn: (body) => api.post('/parallel-runs', body),
    onSuccess: (run) => {
      toast.success('Run saved');
      queryClient.invalidateQueries({ queryKey: keys.list });
      setValues(BLANK);
      onClose();
      navigate(`/parallel-run/${run.id}`);
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      setProblem(errorMessage(error));
    },
  });

  const submit = (event) => {
    event.preventDefault();
    setProblem('');
    if (!values.name.trim()) {
      setErrors({ name: 'Give the run a name, for example "March quarter against the old system".' });
      return;
    }
    setErrors({});
    create.mutate({
      name: values.name.trim(),
      source_system: values.source_system.trim() || null,
      opening_date: values.opening_date || null,
      lot_method: values.lot_method,
    });
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New run"
      description="You load the files and run the comparison on the next page."
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" form="parallel-run-new" variant="primary" busy={create.isPending}>Save run</Button>
        </>
      )}
    >
      <form id="parallel-run-new" onSubmit={submit} className="stack" noValidate>
        {problem ? <Banner tone="error" title="The run was not saved">{problem}</Banner> : null}
        <Field label="Name" required error={errors.name}>
          <TextInput value={values.name} onChange={set('name')} />
        </Field>
        <Field label="Other system" optional help="The system the book and its reported results come from." error={errors.source_system}>
          <TextInput value={values.source_system} onChange={set('source_system')} />
        </Field>
        <Field label="Opening date" optional help="The date of the opening positions and cash. Leave blank when the files carry it." error={errors.opening_date}>
          <DateInput value={values.opening_date} onChange={set('opening_date')} />
        </Field>
        <Field label="Lot-matching method" help="How sales are matched to purchases. Use the method of the other system." error={errors.lot_method}>
          <Select value={values.lot_method} onChange={set('lot_method')} options={lotMethodOptions(lotMethods)} />
        </Field>
      </form>
    </Dialog>
  );
}

/** Every parallel run, newest first. */
export function RunList() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const writer = canWrite(user);

  const runs = useQuery({ queryKey: keys.list, queryFn: () => api.get('/parallel-runs') });
  const meta = useQuery({ queryKey: keys.meta, queryFn: () => api.get('/parallel-runs/meta'), staleTime: Infinity, enabled: writer });

  const newButton = (variant) => (writer ? <Button variant={variant} icon={Plus} onClick={() => setCreating(true)}>New run</Button> : null);

  return (
    <>
      <PageHeader
        title="Parallel run"
        description="Load a book exported from another system together with the results that system reported. WealthCortex recomputes everything in a separate workspace that never touches live accounts, compares figure by figure, shows why figures differ, and records the sign-off."
        actions={newButton('primary')}
      />
      <DataTable
        caption="Parallel runs"
        columns={[
          { key: 'name', label: 'Name' },
          { key: 'source_system', label: 'Other system' },
          { key: 'status', label: 'Status', width: 170, render: (row) => <StatusBadge status={row.status} label={runStatus(row.status).label} tone={runStatus(row.status).tone} /> },
          { key: 'matched_pct', label: 'Matched', align: 'right', width: 110, render: (row) => <span className="num">{formatPct(row.summary?.matched_pct)}</span> },
          { key: 'breaks', label: 'Differences', align: 'right', width: 120, render: (row) => <span className="num">{row.summary ? row.summary.breaks : '—'}</span> },
          { key: 'compared_at', label: 'Last compared', width: 170, render: (row) => formatDateTime(row.compared_at) },
          { key: 'signoff', label: 'Sign-off', width: 150, render: (row) => (row.status === 'signed_off' ? 'Signed off' : row.compared_at ? 'Waiting for sign-off' : '—') },
        ]}
        rows={runs.data?.rows}
        loading={runs.isPending}
        error={runs.error}
        onRetry={runs.refetch}
        onRowClick={(row) => navigate(`/parallel-run/${row.id}`)}
        empty={{
          icon: GitCompareArrows,
          title: 'No parallel runs yet',
          description: writer
            ? 'Start a run, load the book (opening positions, cash, transactions, prices) and the other system\'s reports, then run the comparison and review the differences before a checker signs off.'
            : 'Operations start a run and load the files. Once a comparison has been run it appears here for review and sign-off.',
          action: newButton('secondary'),
        }}
      />
      {writer ? <NewRunDialog open={creating} onClose={() => setCreating(false)} lotMethods={meta.data?.lot_methods} /> : null}
    </>
  );
}
