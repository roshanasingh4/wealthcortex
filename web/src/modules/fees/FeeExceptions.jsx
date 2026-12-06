import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarOff, CircleSlash } from 'lucide-react';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate } from '../../lib/format.js';
import { Banner, Button, Card, ConfirmDialog, DataTable, DateInput, Dialog, Field, FormGrid, RefPicker, TextInput, useToast } from '../../ui';
import './fees.css';

const daysIn = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;

function HolidayDialog({ accountId, onClose }) {
  const toast = useToast();
  const [form, setForm] = useState({ date_from: '', date_to: '', reason: '' });
  const [errors, setErrors] = useState({});
  const add = useMutation({
    mutationFn: () => api.post('/fees/holidays', { account_id: accountId, ...form }),
    onSuccess: () => {
      toast.success('Fee holiday added');
      onClose(true);
    },
    onError: (error) => setErrors(fieldErrors(error)),
  });
  const wrongOrder = form.date_from && form.date_to && form.date_to < form.date_from;
  const failure = add.error && !Object.keys(errors).length ? errorMessage(add.error) : null;
  return (
    <Dialog open onClose={() => onClose(false)} title="Add a fee holiday" description="No management fee is charged or accrued for these days. Invoices already made do not change."
      footer={<><Button variant="ghost" onClick={() => onClose(false)}>Cancel</Button><Button variant="primary" disabled={!form.date_from || !form.date_to || wrongOrder} busy={add.isPending} onClick={() => add.mutate()}>Add fee holiday</Button></>}>
      {failure ? <Banner tone="error" title="The fee holiday was not added.">{failure}</Banner> : null}
      <FormGrid columns={2}>
        <Field label="First day" required error={errors.date_from}><DateInput value={form.date_from} onChange={(date_from) => setForm((f) => ({ ...f, date_from }))} /></Field>
        <Field label="Last day" required error={errors.date_to || (wrongOrder ? 'Choose a day on or after the first day' : undefined)}><DateInput value={form.date_to} onChange={(date_to) => setForm((f) => ({ ...f, date_to }))} /></Field>
        <Field label="Reason" optional span="full"><TextInput value={form.reason} onChange={(reason) => setForm((f) => ({ ...f, reason }))} /></Field>
      </FormGrid>
    </Dialog>
  );
}

function ExclusionDialog({ accountId, onClose }) {
  const toast = useToast();
  const [form, setForm] = useState({ security_id: null, valid_from: '', valid_to: '', reason: '' });
  const [errors, setErrors] = useState({});
  const add = useMutation({
    mutationFn: () => api.post('/fees/basis-exclusions', { account_id: accountId, security_id: form.security_id, valid_from: form.valid_from || null, valid_to: form.valid_to || null, reason: form.reason }),
    onSuccess: () => {
      toast.success('Holding left out of the fee');
      onClose(true);
    },
    onError: (error) => setErrors(fieldErrors(error)),
  });
  const wrongOrder = form.valid_from && form.valid_to && form.valid_to < form.valid_from;
  const failure = add.error && !Object.keys(errors).length ? errorMessage(add.error) : null;
  return (
    <Dialog open onClose={() => onClose(false)} title="Leave a holding out of the fee" description="The value of this security is taken off the value the management fee is charged on. The performance fee is not affected."
      footer={<><Button variant="ghost" onClick={() => onClose(false)}>Cancel</Button><Button variant="primary" disabled={!form.security_id || wrongOrder} busy={add.isPending} onClick={() => add.mutate()}>Leave it out</Button></>}>
      {failure ? <Banner tone="error" title="The holding was not left out.">{failure}</Banner> : null}
      <FormGrid columns={2}>
        <Field label="Security" required span="full" error={errors.security_id}><RefPicker resource="securities" value={form.security_id} onChange={(security_id) => setForm((f) => ({ ...f, security_id }))} /></Field>
        <Field label="From" optional help="Empty: from the start" error={errors.valid_from}><DateInput value={form.valid_from} onChange={(valid_from) => setForm((f) => ({ ...f, valid_from }))} /></Field>
        <Field label="Until" optional help="Empty: with no end" error={errors.valid_to || (wrongOrder ? 'Choose a day on or after the first day' : undefined)}><DateInput value={form.valid_to} onChange={(valid_to) => setForm((f) => ({ ...f, valid_to }))} /></Field>
        <Field label="Reason" optional span="full"><TextInput value={form.reason} onChange={(reason) => setForm((f) => ({ ...f, reason }))} /></Field>
      </FormGrid>
    </Dialog>
  );
}

/** Fee holidays and holdings left out of the fee, for one account (on the account's Fees tab). */
export function FeeExceptions({ accountId }) {
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const canWrite = hasRole(user, 'admin', 'operations');
  const [dialog, setDialog] = useState(null);
  const [removing, setRemoving] = useState(null);
  const scope = { scope_kind: 'account', scope_id: accountId };
  const holidays = useQuery({ queryKey: ['fees', 'holidays', accountId], queryFn: () => api.get('/fees/holidays', scope) });
  const exclusions = useQuery({ queryKey: ['fees', 'basis-exclusions', accountId], queryFn: () => api.get('/fees/basis-exclusions', scope) });
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['fees', 'holidays', accountId] });
    queryClient.invalidateQueries({ queryKey: ['fees', 'basis-exclusions', accountId] });
  };
  const remove = useMutation({
    mutationFn: ({ kind, row }) => api.del(`/fees/${kind === 'holiday' ? 'holidays' : 'basis-exclusions'}/${row.id}`),
    onSuccess: (_, { kind }) => {
      toast.success(kind === 'holiday' ? 'Fee holiday removed' : 'Holding is charged again');
      setRemoving(null);
      refresh();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const removeColumn = (kind) => (canWrite ? [{ key: 'remove', label: '', align: 'right', width: 110, render: (row) => <Button size="sm" variant="ghost" onClick={() => setRemoving({ kind, row })}>Remove</Button> }] : []);
  return (
    <>
      <Card className="fees-account__half" title="Fee holidays" description="Days on which no management fee is charged." flush
        actions={canWrite ? <Button size="sm" icon={CalendarOff} onClick={() => setDialog('holiday')}>Add fee holiday</Button> : null}>
        <DataTable
          caption="Fee holidays" frame={false} density="compact" maxHeight="none" rowKey="id"
          columns={[
            { key: 'date_from', label: 'First day', format: 'date' }, { key: 'date_to', label: 'Last day', format: 'date' },
            { key: 'days', label: 'Days', align: 'right', render: (row) => <span className="num">{daysIn(row.date_from, row.date_to)}</span> },
            { key: 'reason', label: 'Reason' }, ...removeColumn('holiday'),
          ]}
          rows={holidays.data?.rows} loading={holidays.isPending} error={holidays.error} onRetry={holidays.refetch}
          empty={{ icon: CalendarOff, title: 'No fee holidays', description: 'This account is charged for every day it is open.' }}
        />
      </Card>
      <Card className="fees-account__half" title="Holdings left out of the fee" description="Securities this account is not charged a management fee on." flush
        actions={canWrite ? <Button size="sm" icon={CircleSlash} onClick={() => setDialog('exclusion')}>Leave a holding out</Button> : null}>
        <DataTable
          caption="Holdings left out of the fee" frame={false} density="compact" maxHeight="none" rowKey="id"
          columns={[
            { key: 'security_name', label: 'Security' },
            { key: 'valid_from', label: 'From', render: (row) => (row.valid_from ? formatDate(row.valid_from) : 'The start') },
            { key: 'valid_to', label: 'Until', render: (row) => (row.valid_to ? formatDate(row.valid_to) : 'No end') },
            { key: 'reason', label: 'Reason' }, ...removeColumn('exclusion'),
          ]}
          rows={exclusions.data?.rows} loading={exclusions.isPending} error={exclusions.error} onRetry={exclusions.refetch}
          empty={{ icon: CircleSlash, title: 'Nothing is left out', description: 'The management fee is charged on every holding of this account.' }}
        />
      </Card>
      {dialog === 'holiday' ? <HolidayDialog accountId={accountId} onClose={(done) => { setDialog(null); if (done) refresh(); }} /> : null}
      {dialog === 'exclusion' ? <ExclusionDialog accountId={accountId} onClose={(done) => { setDialog(null); if (done) refresh(); }} /> : null}
      <ConfirmDialog
        open={Boolean(removing)} destructive busy={remove.isPending}
        title={removing?.kind === 'holiday' ? 'Remove this fee holiday?' : 'Charge this holding again?'}
        message={removing?.kind === 'holiday'
          ? `The days from ${formatDate(removing.row.date_from)} to ${formatDate(removing.row.date_to)} are charged again in the next fee run. Invoices already made do not change.`
          : removing ? `${removing.row.security_name} counts towards the management fee again from the next fee run. Invoices already made do not change.` : ''}
        confirmLabel={removing?.kind === 'holiday' ? 'Remove fee holiday' : 'Charge it again'} cancelLabel="Keep it"
        onConfirm={() => remove.mutate(removing)} onCancel={() => setRemoving(null)}
      />
    </>
  );
}
