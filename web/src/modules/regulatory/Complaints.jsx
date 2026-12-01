import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, today } from '../../lib/format.js';
import { Button, DataTable, DateInput, Dialog, Field, FormGrid, PageHeader, RefPicker, Select, Stat, StatRow, StatusBadge, Textarea, TextInput, Toolbar, ToolbarSpacer, useToast } from '../../ui';
import './regulatory.css';

export const CATEGORIES = [
  { value: 'service', label: 'Service' }, { value: 'reporting', label: 'Reporting and statements' }, { value: 'fees', label: 'Fees and charges' }, { value: 'performance', label: 'Performance' },
  { value: 'transactions', label: 'Transactions' }, { value: 'mis_selling', label: 'Suitability and selling' }, { value: 'other', label: 'Other' },
];
const categoryLabel = (v) => CATEGORIES.find((c) => c.value === v)?.label ?? v;
const WRITE_ROLES = ['admin', 'compliance', 'operations'];
const blank = () => ({ received_date: today(), complainant_name: '', account_id: null, category: 'service', description: '' });

function AddDialog({ open, onClose }) {
  const toast = useToast();
  const [v, setV] = useState(blank);
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState('');
  useEffect(() => { if (open) { setV(blank()); setErrors({}); setFailure(''); } }, [open]);
  const save = useMutation({
    mutationFn: () => api.post('/complaints', { ...v, account_id: v.account_id ?? undefined }),
    onSuccess: () => { toast.success('Complaint added'); onClose(true); },
    onError: (error) => { setErrors(fieldErrors(error)); setFailure(errorMessage(error)); },
  });
  const submit = (e) => {
    e.preventDefault();
    const found = {};
    if (!v.received_date) found.received_date = 'Enter the date the complaint was received.';
    if (!v.complainant_name.trim()) found.complainant_name = 'Enter who made the complaint.';
    if (!v.description.trim()) found.description = 'Describe the complaint.';
    setErrors(found);
    setFailure('');
    if (!Object.keys(found).length) save.mutate();
  };
  const set = (key) => (value) => setV((old) => ({ ...old, [key]: value }));
  return (
    <Dialog
      open={open} onClose={() => onClose(false)} title="Add complaint" size="md"
      footer={<><Button onClick={() => onClose(false)}>Cancel</Button><Button type="submit" form="regulatory-complaint" variant="primary" busy={save.isPending}>Add complaint</Button></>}
    >
      <form id="regulatory-complaint" onSubmit={submit} noValidate className="stack">
        {failure ? <p className="regulatory-alert" role="alert">{failure}</p> : null}
        <FormGrid columns={2}>
          <Field label="Received on" required error={errors.received_date}><DateInput value={v.received_date} onChange={set('received_date')} /></Field>
          <Field label="Category"><Select value={v.category} onChange={set('category')} options={CATEGORIES} /></Field>
          <Field label="Complainant" required error={errors.complainant_name}><TextInput value={v.complainant_name} onChange={set('complainant_name')} /></Field>
          <Field label="Account" help="If the complaint is about one account"><RefPicker resource="accounts" value={v.account_id} onChange={set('account_id')} /></Field>
          <Field label="Complaint" required error={errors.description} span="full"><Textarea rows={3} value={v.description} onChange={set('description')} /></Field>
        </FormGrid>
      </form>
    </Dialog>
  );
}

function ResolveDialog({ complaint, onClose }) {
  const toast = useToast();
  const [date, setDate] = useState(today());
  const [resolution, setResolution] = useState('');
  const [errors, setErrors] = useState({});
  useEffect(() => { if (complaint) { setDate(today()); setResolution(''); setErrors({}); } }, [complaint]);
  const save = useMutation({
    mutationFn: () => api.post(`/regulatory/complaints/${complaint.id}/resolve`, { resolved_date: date, resolution }),
    onSuccess: () => { toast.success('Complaint resolved'); onClose(true); },
    onError: (error) => setErrors({ ...fieldErrors(error), form: errorMessage(error) }),
  });
  const submit = (e) => {
    e.preventDefault();
    const found = {};
    if (!date) found.resolved_date = 'Enter the date it was resolved.';
    else if (complaint && date < complaint.received_date) found.resolved_date = 'This is before the complaint was received.';
    if (!resolution.trim()) found.resolution = 'Say how the complaint was resolved.';
    setErrors(found);
    if (!Object.keys(found).length) save.mutate();
  };
  return (
    <Dialog
      open={Boolean(complaint)} onClose={() => onClose(false)} title="Resolve complaint" size="md"
      footer={<><Button onClick={() => onClose(false)}>Cancel</Button><Button type="submit" form="regulatory-resolve" variant="primary" busy={save.isPending}>Resolve complaint</Button></>}
    >
      <form id="regulatory-resolve" onSubmit={submit} noValidate className="stack">
        {errors.form ? <p className="regulatory-alert" role="alert">{errors.form}</p> : null}
        <p className="muted">{complaint ? `${complaint.complainant_name}, received ${formatDate(complaint.received_date)}: ${complaint.description}` : ''}</p>
        <Field label="Resolved on" required error={errors.resolved_date}><DateInput value={date} onChange={setDate} /></Field>
        <Field label="Resolution" required error={errors.resolution}><Textarea rows={3} value={resolution} onChange={setResolution} /></Field>
      </form>
    </Dialog>
  );
}

export function Complaints() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState('');
  const [adding, setAdding] = useState(false);
  const [resolving, setResolving] = useState(null);
  const list = useQuery({ queryKey: ['regulatory', 'complaints', status], queryFn: () => api.get('/regulatory/complaints', { status }) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['regulatory', 'complaints'] });
  const canWrite = hasRole(user, ...WRITE_ROLES);
  const d = list.data;
  return (
    <>
      <PageHeader
        title="Complaints"
        description="The register of client complaints, with how long each has been open."
        actions={canWrite ? <Button variant="primary" onClick={() => setAdding(true)}>Add complaint</Button> : null}
      />
      <div className="stack-lg">
        {d && !status ? (
          <StatRow>
            <Stat label="Open" value={String(d.open)} />
            {d.ageing.map((a) => <Stat key={a.age} label={`Open ${a.age.toLowerCase()}`} value={String(a.count)} />)}
            <Stat label="Resolved" value={String(d.resolved)} />
          </StatRow>
        ) : null}
        <Toolbar>
          <Select aria-label="Filter by status" placeholder="Status: any" value={status} onChange={setStatus} options={[{ value: 'open', label: 'Open' }, { value: 'resolved', label: 'Resolved' }]} />
          <ToolbarSpacer />
        </Toolbar>
        <DataTable
          caption="Complaints register"
          columns={[
            { key: 'received_date', label: 'Received', format: 'date' },
            { key: 'complainant_name', label: 'Complainant' },
            { key: 'account_code', label: 'Account' },
            { key: 'category', label: 'Category', format: (v) => categoryLabel(v) },
            { key: 'description', label: 'Complaint' },
            { key: 'status', label: 'Status', render: (row) => <StatusBadge status={row.status} tone={row.status === 'open' ? 'neutral' : 'good'} label={row.status === 'open' ? 'Open' : 'Resolved'} /> },
            { key: 'days_open', label: 'Days', align: 'right', format: (v, row) => (row.status === 'open' ? `${v} open` : `${v} to resolve`) },
            { key: 'resolved_date', label: 'Resolved', format: 'date' },
            { key: 'resolution', label: 'Resolution' },
            { key: 'actions', label: '', align: 'right', render: (row) => (canWrite && row.status === 'open' ? <Button size="sm" onClick={() => setResolving(row)}>Resolve</Button> : null) },
          ]}
          rows={d?.rows}
          loading={list.isPending}
          error={list.error}
          onRetry={list.refetch}
          empty={{ title: 'No complaints in the register', description: 'Add each complaint on the day it is received, then resolve it here.' }}
        />
      </div>
      <AddDialog open={adding} onClose={(saved) => { setAdding(false); if (saved) refresh(); }} />
      <ResolveDialog complaint={resolving} onClose={(saved) => { setResolving(null); if (saved) refresh(); }} />
    </>
  );
}
