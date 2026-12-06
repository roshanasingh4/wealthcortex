import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { formatDate, formatMoney, today } from '../../lib/format.js';
import { ArrowLeftRight, Ban, CheckCheck, MoreHorizontal, Plus, Repeat, SearchX, Undo2 } from 'lucide-react';
import { Banner, Button, DataTable, DateInput, Dialog, DropdownMenu, Field, FilterBar, FilterChip, FormGrid, IconButton, MenuItem, NumberInput, SegmentedControl, Select, Textarea, TextInput, useToast } from '../../ui';
import { Investor, MappedStatus } from './parts.jsx';
import { afterCutoff, classOptions, compareDecimal, formatNav, formatUnits, investorOptions, isPositive, isTime, KIND_LABELS, shortTime, TXN_STATUS, WRITE_ROLES } from './util.js';

const STATUS_OPTIONS = [{ value: 'pending', label: 'Pending NAV' }, { value: 'allotted', label: 'Allotted' }, { value: 'cancelled', label: 'Cancelled' }];

/** Shared shell of the three entry dialogs: validates in the browser, shows server errors against the fields. */
function EntryDialog({ open, onClose, title, description, submitLabel, formId, initial, validate, send, done, children }) {
  const toast = useToast();
  const [v, setV] = useState(initial);
  const [errors, setErrors] = useState({});
  const [failure, setFailure] = useState('');
  useEffect(() => {
    if (open) { setV(initial); setErrors({}); setFailure(''); }
    // `initial` is rebuilt on every render; the dialog resets only when it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const save = useMutation({
    mutationFn: () => send(v),
    onSuccess: (data) => { toast.success(done); onClose(data); },
    onError: (error) => { setErrors(fieldErrors(error)); setFailure(errorMessage(error)); },
  });
  const submit = (e) => {
    e.preventDefault();
    const found = validate(v);
    setErrors(found);
    setFailure('');
    if (!Object.keys(found).length) save.mutate();
  };
  const set = (key) => (value) => setV((old) => ({ ...old, [key]: value }));
  return (
    <Dialog
      open={open} onClose={() => onClose(null)} title={title} description={description} size="md"
      footer={<><Button variant="ghost" onClick={() => onClose(null)} disabled={save.isPending}>Cancel</Button><Button type="submit" form={formId} variant="primary" busy={save.isPending}>{submitLabel}</Button></>}
    >
      <form id={formId} onSubmit={submit} noValidate className="stack">
        {failure ? <Banner tone="error">{failure}</Banner> : null}
        {children({ v, set, errors })}
      </form>
    </Dialog>
  );
}

export function SubscriptionDialog({ open, onClose, fund, investors, classes }) {
  return (
    <EntryDialog
      open={open} onClose={onClose} title="Record subscription"
      description="The money is posted to the fund account on this date. Units are allotted once the NAV of the date is published." submitLabel="Record subscription" formId="funds-subscribe" done="Subscription recorded"
      initial={{ investor_account_id: '', date: today(), amount: '', entry_load: '', class: '', received_time: '' }}
      validate={(v) => {
        const e = {};
        if (!v.investor_account_id) e.investor_account_id = 'Choose the investor.';
        if (!v.date) e.date = 'Enter the date the money was received.';
        if (!isPositive(v.amount)) e.amount = 'Enter an amount greater than zero.';
        else if (v.entry_load && compareDecimal(v.entry_load, v.amount) >= 0) e.entry_load = 'The entry load must be less than the amount.';
        if (fund.classes_enabled && !v.class) e.class = 'Choose the unit class.';
        if (v.received_time && !isTime(v.received_time)) e.received_time = 'Enter the time as hours and minutes, like 14:30.';
        return e;
      }}
      send={(v) => api.post(`/funds/${fund.id}/subscribe`, { investor_account_id: Number(v.investor_account_id), date: v.date, amount: v.amount, entry_load: v.entry_load || undefined, class: v.class || undefined, received_time: v.received_time || undefined })}
    >
      {({ v, set, errors }) => (
        <>
          <FormGrid columns={2}>
            <Field label="Investor" required error={errors.investor_account_id} span="full">
              <Select value={v.investor_account_id} onChange={set('investor_account_id')} placeholder="Choose an investor" options={investorOptions(investors)} />
            </Field>
            <Field label="Date received" required error={errors.date}><DateInput value={v.date} onChange={set('date')} /></Field>
            <Field label="Amount" required error={errors.amount}><NumberInput value={v.amount} onChange={set('amount')} allowNegative={false} /></Field>
            <Field label="Entry load" help="An amount kept by the fund; units are bought with the rest" error={errors.entry_load}><NumberInput value={v.entry_load} onChange={set('entry_load')} allowNegative={false} /></Field>
            {fund.classes_enabled ? <Field label="Unit class" required error={errors.class}><Select value={v.class} onChange={set('class')} placeholder="Choose a class" options={classOptions(classes)} /></Field> : null}
            {fund.dealing_cutoff_time ? (
              <Field label="Time received" error={errors.received_time} span="full"
                help={afterCutoff(fund, v.received_time)
                  ? `After the ${shortTime(fund.dealing_cutoff_time)} cut-off: it is dealt at the NAV of the next day, not of this date`
                  : `The cut-off is ${shortTime(fund.dealing_cutoff_time)}. Later than that is dealt at the NAV of the next day. Leave empty if it was in time`}>
                <TextInput value={v.received_time} onChange={set('received_time')} placeholder="14:30" inputMode="numeric" />
              </Field>
            ) : null}
          </FormGrid>
        </>
      )}
    </EntryDialog>
  );
}

export function RedemptionDialog({ open, onClose, fund, investors, classes }) {
  return (
    <EntryDialog
      open={open} onClose={onClose} title="Record redemption"
      description="The redemption is priced at the NAV published for its date. The money leaves the fund account when it is allotted." submitLabel="Record redemption" formId="funds-redeem" done="Redemption recorded"
      initial={{ investor_account_id: '', date: today(), by: 'units', quantity: '', exit_load_pct: '', class: '', received_time: '' }}
      validate={(v) => {
        const e = {};
        if (!v.investor_account_id) e.investor_account_id = 'Choose the investor.';
        if (!v.date) e.date = 'Enter the redemption date.';
        if (!isPositive(v.quantity)) e.quantity = v.by === 'units' ? 'Enter the units to redeem.' : 'Enter the amount to redeem.';
        if (fund.classes_enabled && !v.class) e.class = 'Choose the unit class.';
        if (v.received_time && !isTime(v.received_time)) e.received_time = 'Enter the time as hours and minutes, like 14:30.';
        return e;
      }}
      send={(v) => api.post(`/funds/${fund.id}/redeem`, {
        investor_account_id: Number(v.investor_account_id), date: v.date, [v.by]: v.quantity, exit_load_pct: v.exit_load_pct || undefined, class: v.class || undefined, received_time: v.received_time || undefined,
      })}
    >
      {({ v, set, errors }) => (
        <>
          <FormGrid columns={2}>
            <Field label="Investor" required error={errors.investor_account_id} span="full">
              <Select value={v.investor_account_id} onChange={set('investor_account_id')} placeholder="Choose an investor" options={investorOptions(investors)} />
            </Field>
            <Field label="Redemption date" required error={errors.date}><DateInput value={v.date} onChange={set('date')} /></Field>
            <Field label="Redeem by"><SegmentedControl value={v.by} onChange={set('by')} options={[{ value: 'units', label: 'Units' }, { value: 'amount', label: 'Amount' }]} /></Field>
            <Field label={v.by === 'units' ? 'Units' : 'Amount'} help={v.by === 'units' ? undefined : 'The value of the units redeemed'} required error={errors.quantity || errors.units || errors.amount}><NumberInput value={v.quantity} onChange={set('quantity')} allowNegative={false} /></Field>
            <Field label="Exit load %" help="Of the value redeemed" error={errors.exit_load_pct}><NumberInput value={v.exit_load_pct} onChange={set('exit_load_pct')} allowNegative={false} /></Field>
            {fund.classes_enabled ? <Field label="Unit class" required error={errors.class}><Select value={v.class} onChange={set('class')} placeholder="Choose a class" options={classOptions(classes)} /></Field> : null}
            {fund.dealing_cutoff_time ? (
              <Field label="Time received" error={errors.received_time} span="full"
                help={afterCutoff(fund, v.received_time)
                  ? `After the ${shortTime(fund.dealing_cutoff_time)} cut-off: it is dealt at the NAV of the next day, not of this date`
                  : `The cut-off is ${shortTime(fund.dealing_cutoff_time)}. Later than that is dealt at the NAV of the next day. Leave empty if it was in time`}>
                <TextInput value={v.received_time} onChange={set('received_time')} placeholder="14:30" inputMode="numeric" />
              </Field>
            ) : null}
          </FormGrid>
        </>
      )}
    </EntryDialog>
  );
}

export function TransferDialog({ open, onClose, fund, investors, classes }) {
  return (
    <EntryDialog
      open={open} onClose={onClose} title="Transfer units"
      description="No cash moves and the fund's units do not change. The units take their average cost to the new holder." submitLabel="Transfer units" formId="funds-transfer" done="Units transferred"
      initial={{ from_account_id: '', to_account_id: '', date: today(), units: '', class: '' }}
      validate={(v) => {
        const e = {};
        if (!v.from_account_id) e.from_account_id = 'Choose who gives the units.';
        if (!v.to_account_id) e.to_account_id = 'Choose who receives the units.';
        else if (v.to_account_id === v.from_account_id) e.to_account_id = 'Choose a different investor.';
        if (!v.date) e.date = 'Enter the transfer date.';
        if (!isPositive(v.units)) e.units = 'Enter the units to transfer.';
        if (fund.classes_enabled && !v.class) e.class = 'Choose the unit class.';
        return e;
      }}
      send={(v) => api.post(`/funds/${fund.id}/transfer`, { from_account_id: Number(v.from_account_id), to_account_id: Number(v.to_account_id), date: v.date, units: v.units, class: v.class || undefined })}
    >
      {({ v, set, errors }) => (
        <>
          <FormGrid columns={2}>
            <Field label="From" required error={errors.from_account_id}><Select value={v.from_account_id} onChange={set('from_account_id')} placeholder="Choose an investor" options={investorOptions(investors)} /></Field>
            <Field label="To" required error={errors.to_account_id}><Select value={v.to_account_id} onChange={set('to_account_id')} placeholder="Choose an investor" options={investorOptions(investors)} /></Field>
            <Field label="Transfer date" required error={errors.date}><DateInput value={v.date} onChange={set('date')} /></Field>
            <Field label="Units" required error={errors.units}><NumberInput value={v.units} onChange={set('units')} allowNegative={false} /></Field>
            {fund.classes_enabled ? <Field label="Unit class" required error={errors.class}><Select value={v.class} onChange={set('class')} placeholder="Choose a class" options={classOptions(classes)} /></Field> : null}
          </FormGrid>
        </>
      )}
    </EntryDialog>
  );
}

export function UnitTransactions({ fund, classes, navDate }) {
  const { user } = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState('');
  const [dialog, setDialog] = useState(null);
  const [allotDate, setAllotDate] = useState('');
  const [allotError, setAllotError] = useState('');
  const [cancelling, setCancelling] = useState(null);
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState('');

  const key = ['funds', String(fund.id)];
  const txns = useQuery({ queryKey: [...key, 'unit-transactions', status], queryFn: () => api.get(`/funds/${fund.id}/unit-transactions`, { status }) });
  const investors = useQuery({ queryKey: [...key, 'investors'], queryFn: () => api.get(`/funds/${fund.id}/investors`) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: key });
  const close = (saved) => { setDialog(null); if (saved) refresh(); };

  const allot = useMutation({
    mutationFn: () => api.post(`/funds/${fund.id}/allot-pending`, { date: allotDate }),
    onSuccess: (data) => {
      setDialog(null);
      refresh();
      const n = data.allotted.length;
      if (n) toast.success(`${n} unit transaction${n === 1 ? '' : 's'} allotted at the NAV of ${formatDate(data.date)}`);
      else toast.info(`Nothing was pending on or before ${formatDate(data.date)}`);
      if (data.skipped.length) toast.error(`${data.skipped.length} could not be allotted: ${data.skipped[0].reason}`);
    },
    onError: (error) => setAllotError(errorMessage(error)),
  });
  const cancel = useMutation({
    mutationFn: () => api.post(`/funds/unit-transactions/${cancelling.id}/cancel`, { reason }),
    onSuccess: () => { setCancelling(null); toast.success('Unit transaction cancelled'); refresh(); },
    onError: (error) => setReasonError(errorMessage(error)),
  });

  const canWrite = hasRole(user, ...WRITE_ROLES);
  const pending = (txns.data?.rows || []).filter((t) => t.status === 'pending').length;
  const openAllot = () => { setAllotDate(navDate || today()); setAllotError(''); setDialog('allot'); };
  const share = { fund, classes, investors: investors.data?.rows };

  return (
    <div className="funds-stack">
      <FilterBar
        aria-label="Unit transaction filters" onClear={status ? () => setStatus('') : undefined}
        actions={canWrite ? (
          <div className="funds-actions">
            <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label="More actions" variant="secondary" />}>
              <MenuItem icon={ArrowLeftRight} onSelect={() => setDialog('transfer')}>Transfer units</MenuItem>
            </DropdownMenu>
            <Button icon={CheckCheck} onClick={openAllot}>Allot pending</Button>
            <Button icon={Undo2} onClick={() => setDialog('redeem')}>Record redemption</Button>
            <Button variant="primary" icon={Plus} onClick={() => setDialog('subscribe')}>Record subscription</Button>
          </div>
        ) : null}
      >
        <FilterChip label="Status" value={status} onChange={setStatus} options={STATUS_OPTIONS} />
      </FilterBar>
      {pending ? (
        <Banner tone="warning">
          {pending} transaction{pending === 1 ? ' is' : 's are'} pending. Publish the NAV for {pending === 1 ? 'its date' : 'their dates'} on the NAV tab, then allot.
        </Banner>
      ) : null}
      <DataTable
        caption="Unit transactions"
        columns={[
          { key: 'date', label: 'Date', format: 'date' },
          { key: 'investor_code', label: 'Investor', render: (row) => <Investor code={row.investor_code} name={row.investor_name} /> },
          ...(fund.classes_enabled ? [{ key: 'class_code', label: 'Class', mono: true }] : []),
          { key: 'kind', label: 'Transaction', format: (v) => KIND_LABELS[v] ?? v },
          { key: 'amount', label: 'Amount', format: 'money' },
          { key: 'nav_per_unit', label: 'NAV per unit', align: 'right', format: (v) => formatNav(v) },
          { key: 'units', label: 'Units', align: 'right', format: (v, row) => formatUnits(v ?? row.requested_units, fund.unit_precision) },
          { key: 'proceeds', label: 'Paid out', format: 'money' },
          { key: 'status', label: 'Status', render: (row) => (
            <>
              <MappedStatus status={row.status} map={TXN_STATUS} />
              {row.status === 'pending' && row.dealing_date ? <span className="funds-tablenote"> Received after the cut-off: dealt from {formatDate(row.dealing_date)}</span> : null}
            </>
          ) },
        ]}
        rowActions={canWrite ? (row) => (row.status === 'pending'
          ? <IconButton icon={Ban} label="Cancel" size="sm" onClick={() => { setCancelling(row); setReason(''); setReasonError(''); }} /> : null) : undefined}
        rows={txns.data?.rows}
        loading={txns.isPending}
        error={txns.error}
        onRetry={txns.refetch}
        empty={status
          ? { icon: SearchX, title: 'No unit transactions with this status', description: 'Clear the status filter to see every transaction.' }
          : { icon: Repeat, title: 'No unit transactions', description: 'Record a subscription to bring the first investor into the fund.' }}
      />

      <SubscriptionDialog open={dialog === 'subscribe'} onClose={close} {...share} />
      <RedemptionDialog open={dialog === 'redeem'} onClose={close} {...share} />
      <TransferDialog open={dialog === 'transfer'} onClose={close} {...share} />
      <Dialog
        open={dialog === 'allot'} onClose={() => setDialog(null)} title="Allot pending transactions" size="sm"
        footer={<><Button variant="ghost" onClick={() => setDialog(null)}>Cancel</Button><Button variant="primary" busy={allot.isPending} onClick={() => (allotDate ? allot.mutate() : setAllotError('Choose the NAV date.'))}>Allot at this NAV</Button></>}
      >
        <div className="stack">
          <p>Every pending subscription and redemption dated on or before the NAV date is priced at the NAV published for that date. Redemption money leaves the fund account.</p>
          <Field label="NAV date" required error={allotError}><DateInput value={allotDate} onChange={setAllotDate} /></Field>
        </div>
      </Dialog>
      <Dialog
        open={Boolean(cancelling)} onClose={() => setCancelling(null)} title="Cancel this unit transaction?" size="sm"
        footer={<><Button variant="ghost" onClick={() => setCancelling(null)}>Keep transaction</Button><Button variant="danger" busy={cancel.isPending} onClick={() => (reason.trim() ? cancel.mutate() : setReasonError('Give the reason for cancelling.'))}>Cancel transaction</Button></>}
      >
        <div className="stack">
          <p>
            {cancelling?.kind === 'subscription'
              ? `The deposit of ${formatMoney(cancelling.amount)} in the fund account is reversed and no units are allotted.`
              : 'The request is withdrawn. Nothing was paid, so the fund account is not affected.'}
          </p>
          <Field label="Reason" required error={reasonError}><Textarea rows={2} value={reason} onChange={setReason} /></Field>
        </div>
      </Dialog>
    </div>
  );
}
