import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, today } from '../../lib/format.js';
import { CircleCheck, Clock, MessageSquareWarning, Plus, SearchX } from 'lucide-react';
import { Banner, Button, DataTable, DateInput, Dialog, Field, FilterBar, FilterChip, FormGrid, MetricCard, MetricRow, PageHeader, RefPicker, Select, StatusBadge, Textarea, TextInput, useToast } from '../../ui';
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
      open={open} onClose={() => onClose(false)} title="New complaint" description="Enter it on the day it is received; its age is counted from then." size="lg"
      footer={<><Button variant="ghost" onClick={() => onClose(false)}>Cancel</Button><Button type="submit" form="regulatory-complaint" variant="primary" busy={save.isPending}>Save complaint</Button></>}
    >
      <form id="regulatory-complaint" onSubmit={submit} noValidate className="stack">
        {failure ? <Banner tone="error" title="The complaint was not added.">{failure}</Banner> : null}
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
      footer={<><Button variant="ghost" onClick={() => onClose(false)}>Cancel</Button><Button type="submit" form="regulatory-resolve" variant="primary" busy={save.isPending}>Resolve complaint</Button></>}
    >
      <form id="regulatory-resolve" onSubmit={submit} noValidate className="stack">
        {errors.form ? <Banner tone="error" title="The complaint was not resolved.">{errors.form}</Banner> : null}
        <p className="regulatory-quote">{complaint ? `${complaint.complainant_name}, received ${formatDate(complaint.received_date)}: ${complaint.description}` : ''}</p>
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
  const oldest = d?.ageing?.length ? d.ageing[d.ageing.length - 1] : null;
  return (
    <>
      <PageHeader
        title="Complaints"
        description="The register of client complaints, with how long each has been open."
        actions={canWrite ? <Button variant="primary" icon={Plus} onClick={() => setAdding(true)}>New complaint</Button> : null}
      />
        {d && !status ? (
          <MetricRow columns={d.ageing.length + 2}>
            <MetricCard label="Open" icon={Clock} value={String(d.open)} />
            {d.ageing.map((a) => <MetricCard key={a.age} label={`Open ${a.age.toLowerCase()}`} value={String(a.count)} className={a === oldest && a.count > 0 ? 'regulatory-metric--late' : undefined} />)}
            <MetricCard label="Resolved" icon={CircleCheck} value={String(d.resolved)} />
          </MetricRow>
        ) : null}
        <>
          <FilterBar aria-label="Filters">
            <FilterChip label="Status" value={status} onChange={setStatus} options={[{ value: 'open', label: 'Open' }, { value: 'resolved', label: 'Resolved' }]} />
          </FilterBar>
          <DataTable
        className="regulatory-frame"
            caption="Complaints register"
            columns={[
              { key: 'received_date', label: 'Received', format: 'date', width: 110 },
              {
                key: 'complainant_name', label: 'Complainant', width: 170, wrap: true,
                render: (row) => (
                  <span className="regulatory-who">
                    <span className="regulatory-who__name">{row.complainant_name}</span>
                    {row.account_code ? <span className="regulatory-who__account">{row.account_code}</span> : null}
                  </span>
                ),
              },
              { key: 'category', label: 'Category', width: 170, format: (v) => categoryLabel(v) },
              { key: 'description', label: 'Complaint', wrap: true, className: 'regulatory-longtext' },
              { key: 'status', label: 'Status', width: 110, render: (row) => <StatusBadge status={row.status} tone={row.status === 'open' ? 'warning' : 'positive'} label={row.status === 'open' ? 'Open' : 'Resolved'} /> },
              { key: 'days_open', label: 'Days', align: 'right', width: 110, format: (v, row) => (row.status === 'open' ? `${v} open` : `${v} to resolve`) },
              {
                key: 'resolution', label: 'Resolution', wrap: true, className: 'regulatory-longtext',
                render: (row) => (row.resolution || row.resolved_date ? (
                  <span className="regulatory-who">
                    {row.resolution ? <span>{row.resolution}</span> : null}
                    {row.resolved_date ? <span className="regulatory-resolved">Resolved {formatDate(row.resolved_date)}</span> : null}
                  </span>
                ) : <span className="muted">–</span>),
              },
            ]}
            rows={d?.rows}
            loading={list.isPending}
            error={list.error}
            onRetry={list.refetch}
            rowActions={canWrite ? (row) => (row.status === 'open' ? <Button size="sm" onClick={() => setResolving(row)}>Resolve</Button> : null) : undefined}
            empty={status
              ? { icon: SearchX, title: `No ${status} complaints`, description: 'Clear the status filter to see the whole register.' }
              : { icon: MessageSquareWarning, title: 'No complaints in the register', description: 'Add each complaint on the day it is received, then resolve it here.' }}
          />
        </>
      <AddDialog open={adding} onClose={(saved) => { setAdding(false); if (saved) refresh(); }} />
      <ResolveDialog complaint={resolving} onClose={(saved) => { setResolving(null); if (saved) refresh(); }} />
    </>
  );
}
