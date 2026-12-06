import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, today } from '../../lib/format.js';
import { CalendarClock, Pause, Pencil, Play, Plus, Repeat, SearchX } from 'lucide-react';
import { Badge, Button, DataTable, DateInput, Dialog, Field, FilterBar, FilterChip, FormGrid, IconButton, NumberInput, PageHeader, RefPicker, SegmentedControl, Textarea, useToast } from '../../ui';
import { TradeStatus } from './util.jsx';
import './orders.css';
import { usePermission } from '../../lib/permissions.js';

const KINDS = [
  { value: 'sip', label: 'SIP' },
  { value: 'swp', label: 'SWP' },
  { value: 'stp', label: 'STP' },
];
const KIND_HELP = { sip: 'Invests the amount in a fund on every run.', swp: 'Withdraws the amount from a fund on every run.', stp: 'Moves the amount from one fund to another on every run.' };
const KIND_LABEL = { sip: 'SIP', swp: 'SWP', stp: 'STP' };
const FREQUENCIES = [{ value: 'monthly', label: 'Monthly' }, { value: 'quarterly', label: 'Quarterly' }, { value: 'weekly', label: 'Weekly' }];
const WRITE_ROLES = ['admin', 'operations', 'fund_manager', 'relationship_manager'];
const trim = (v) => (v === null || v === undefined ? '' : String(v).includes('.') ? String(v).replace(/0+$/, '').replace(/\.$/, '') : String(v));

/** The request body for a plan form. Exported for tests. */
export function planBody(v) {
  return {
    account_id: v.account_id, kind: v.kind, security_id: v.security_id, target_security_id: v.kind === 'stp' ? v.target_security_id : null, amount: v.amount, frequency: v.frequency,
    day_of_month: v.frequency === 'weekly' ? null : v.day_of_month || null, start_date: v.start_date, end_date: v.end_date || null, note: v.note || null,
    max_installments: v.max_installments || null, skip_installments: v.skip_installments || 0,
  };
}

function PlanDialog({ plan, onClose, onDone }) {
  const toast = useToast();
  const coverage = useCoverage();
  const [v, setV] = useState(() => (plan
    ? {
      ...plan, amount: trim(plan.amount), day_of_month: plan.day_of_month ? String(plan.day_of_month) : '', end_date: plan.end_date || '', note: plan.note || '',
      max_installments: plan.max_installments ? String(plan.max_installments) : '', skip_installments: plan.skip_installments ? String(plan.skip_installments) : '',
    }
    : {
      account_id: coverage.scope_kind === 'account' ? coverage.scope_id : null, kind: 'sip', security_id: null, target_security_id: null, amount: '', frequency: 'monthly', day_of_month: '',
      start_date: today(), end_date: '', note: '', max_installments: '', skip_installments: '',
    }));
  const [errors, setErrors] = useState({});
  const set = (patch) => setV((current) => ({ ...current, ...patch }));
  const save = useMutation({
    mutationFn: () => (plan ? api.put(`/systematic-plans/${plan.id}`, planBody(v)) : api.post('/systematic-plans', planBody(v))),
    onSuccess: (saved) => {
      toast.success(saved?.next_run_date ? `Plan saved. Next run on ${formatDate(saved.next_run_date)}` : 'Plan saved');
      onDone();
      onClose();
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      toast.error(errorMessage(error));
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={plan ? `${KIND_LABEL[plan.kind]} plan ${plan.id}` : 'New systematic plan'}
      description="Each run creates draft orders in the order book."
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="orders-plan" busy={save.isPending}>Save plan</Button>
        </>
      }
    >
      <form id="orders-plan" onSubmit={(e) => { e.preventDefault(); setErrors({}); save.mutate(); }}>
        <FormGrid columns={2}>
          <Field label="Account" required error={errors.account_id}>
            <RefPicker resource="accounts" value={v.account_id} label={plan ? plan.account_code : undefined} onChange={(account_id) => set({ account_id })} labelField="code" />
          </Field>
          <Field label="Kind" required error={errors.kind} help={KIND_HELP[v.kind]}>
            <SegmentedControl block value={v.kind} onChange={(kind) => set({ kind })} options={KINDS} />
          </Field>
          <Field label={v.kind === 'sip' ? 'Fund to buy' : v.kind === 'swp' ? 'Fund to sell' : 'Fund to move out of'} required error={errors.security_id} span={v.kind === 'stp' ? undefined : 'full'}>
            <RefPicker resource="securities" value={v.security_id} label={plan ? plan.security_name : undefined} onChange={(security_id) => set({ security_id })} />
          </Field>
          {v.kind === 'stp' ? (
            <Field label="Fund to move into" required error={errors.target_security_id}>
              <RefPicker resource="securities" value={v.target_security_id} label={plan?.target_security_name || undefined} onChange={(target_security_id) => set({ target_security_id })} />
            </Field>
          ) : null}
          <Field label="Amount each time" required error={errors.amount}>
            <NumberInput value={v.amount} onChange={(amount) => set({ amount })} allowNegative={false} />
          </Field>
          <Field label="Frequency" error={errors.frequency}>
            <SegmentedControl block value={v.frequency} onChange={(frequency) => set({ frequency })} options={FREQUENCIES} />
          </Field>
          {v.frequency !== 'weekly' ? (
            <Field label="Day of the month" error={errors.day_of_month} help="Left empty, the day of the start date is used. A weekend or holiday moves to the next business day.">
              <NumberInput value={v.day_of_month} onChange={(day_of_month) => set({ day_of_month })} integer allowNegative={false} />
            </Field>
          ) : (
            <span aria-hidden="true" />
          )}
          <Field label="Start date" required error={errors.start_date}>
            <DateInput value={v.start_date} onChange={(start_date) => set({ start_date })} />
          </Field>
          <Field label="End date" optional error={errors.end_date} help="Leave empty for a plan that runs until it is paused.">
            <DateInput value={v.end_date} onChange={(end_date) => set({ end_date })} />
          </Field>
          <Field label="Number of instalments" optional error={errors.max_installments}
            help={plan?.installments_done ? `${plan.installments_done} done so far. The plan completes after this many.` : 'The plan completes after this many. Leave empty to run until the end date.'}>
            <NumberInput value={v.max_installments} onChange={(max_installments) => set({ max_installments })} integer allowNegative={false} />
          </Field>
          <Field label="Instalments to skip" optional error={errors.skip_installments} help="The coming instalments that should not be ordered, for example 1 to skip the next one. The plan carries on after them.">
            <NumberInput value={v.skip_installments} onChange={(skip_installments) => set({ skip_installments })} integer allowNegative={false} />
          </Field>
          <Field label="Note" optional span="full">
            <Textarea value={v.note} onChange={(note) => set({ note })} rows={2} />
          </Field>
        </FormGrid>
      </form>
    </Dialog>
  );
}

/** SIP, SWP and STP plans, and the button that creates the orders that are due. */
export function Plans() {
  const { user } = useAuth();
  const coverage = useCoverage();
  const toast = useToast();
  const queryClient = useQueryClient();
  const canWrite = hasRole(user, ...WRITE_ROLES);
  const canRun = hasRole(user, 'admin', 'operations', 'fund_manager');
  const runPermission = usePermission('plans.runDue');
  const [status, setStatus] = useState('active');
  const [editing, setEditing] = useState(undefined);
  const params = { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined, status };
  const plans = useQuery({ queryKey: ['orders', 'plans', params], queryFn: () => api.get('/orders/plans', params) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['orders'] });
  const fail = (error) => toast.error(errorMessage(error));
  const run = useMutation({
    mutationFn: () => api.post('/orders/plans/run-due', { date: coverage.as_of || undefined }),
    onSuccess: (r) => {
      if (r.failed?.length) toast.error(`${r.failed.length} ${r.failed.length === 1 ? 'plan' : 'plans'} could not create orders: ${r.failed[0].message}`);
      toast.success(r.orders ? `${r.orders} ${r.orders === 1 ? 'order' : 'orders'} created from ${r.plans} ${r.plans === 1 ? 'plan' : 'plans'} due on ${formatDate(r.date)}` : `No plan is due on ${formatDate(r.date)}`);
      refresh();
    },
    onError: fail,
  });
  const setPlanStatus = useMutation({
    mutationFn: ({ id, next }) => api.put(`/systematic-plans/${id}`, { status: next }),
    onSuccess: (_d, { next }) => { toast.success(next === 'paused' ? 'Plan paused' : 'Plan resumed'); refresh(); },
    onError: fail,
  });

  return (
    <>
      <PageHeader
        title="Systematic plans"
        description={`SIP, SWP and STP plans for ${coverage.scope_label}. Each run creates draft orders.`}
        actions={
          <>
            {canRun ? <Button icon={CalendarClock} onClick={() => run.mutate()} busy={run.isPending} disabledReason={runPermission.reason}>Create due orders</Button> : null}
            {canWrite ? <Button variant="primary" icon={Plus} onClick={() => setEditing(null)}>New plan</Button> : null}
          </>
        }
      />
      <FilterBar aria-label="Filters">
        <FilterChip label="Status" value={status} onChange={setStatus} options={[{ value: 'active', label: 'Active' }, { value: 'paused', label: 'Paused' }, { value: 'completed', label: 'Completed' }]} />
      </FilterBar>
      <DataTable
        caption="Systematic plans"
        columns={[
          { key: 'account_code', label: 'Account', width: 110, mono: true },
          { key: 'kind', label: 'Kind', width: 70, render: (row) => <Badge>{KIND_LABEL[row.kind] || row.kind}</Badge> },
          { key: 'security_name', label: 'Fund', truncate: 320, render: (row) => (row.kind === 'stp' ? `${row.security_name} to ${row.target_security_name}` : row.security_name) },
          { key: 'amount', label: 'Amount', format: 'money', width: 130 },
          { key: 'frequency', label: 'Frequency', width: 150, format: (f, row) => (f === 'weekly' ? 'Weekly' : `${f === 'quarterly' ? 'Quarterly' : 'Monthly'}, day ${row.day_of_month}`) },
          { key: 'next_run_date', label: 'Next run', format: 'date', width: 110 },
          { key: 'last_run_date', label: 'Last run', format: 'date', width: 110, hideBelow: 1100 },
          { key: 'end_date', label: 'Ends', format: 'date', width: 110, hideBelow: 1100 },
          {
            key: 'installments_done', label: 'Instalments', width: 120, hideBelow: 1100,
            render: (row) => [row.max_installments ? `${row.installments_done ?? 0} of ${row.max_installments}` : String(row.installments_done ?? 0), Number(row.skip_installments) ? `${row.skip_installments} to skip` : null].filter(Boolean).join(', '),
          },
          { key: 'status', label: 'Status', width: 120, render: (row) => <TradeStatus status={row.status} /> },
        ]}
        rows={plans.data?.rows}
        loading={plans.isPending}
        error={plans.error}
        onRetry={plans.refetch}
        onRowClick={canWrite ? (row) => setEditing(row) : undefined}
        rowActions={canWrite ? (row) => (
          <>
            {row.status === 'active' ? <IconButton size="sm" icon={Pause} label={`Pause plan ${row.id}`} onClick={() => setPlanStatus.mutate({ id: row.id, next: 'paused' })} /> : null}
            {row.status === 'paused' ? <IconButton size="sm" icon={Play} label={`Resume plan ${row.id}`} onClick={() => setPlanStatus.mutate({ id: row.id, next: 'active' })} /> : null}
            <IconButton size="sm" icon={Pencil} label={`Edit plan ${row.id}`} onClick={() => setEditing(row)} />
          </>
        ) : undefined}
        maxHeight="none"
        empty={status
          ? { icon: SearchX, title: `No ${status} plans`, description: 'Remove the status filter to see every plan in this coverage.' }
          : { icon: Repeat, title: 'No systematic plans yet', description: 'Add a plan for a fund, and its orders appear in the order book on each due date.', action: canWrite ? <Button icon={Plus} onClick={() => setEditing(null)}>New plan</Button> : undefined }}
      />
      {editing !== undefined ? <PlanDialog plan={editing} onClose={() => setEditing(undefined)} onDone={refresh} /> : null}
    </>
  );
}
