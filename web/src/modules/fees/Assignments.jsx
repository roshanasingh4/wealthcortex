import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { FileStack, Layers, SearchX, UserCheck, Users } from 'lucide-react';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { useFirmContext } from '../../lib/firm.jsx';
import { today } from '../../lib/format.js';
import {
  Badge, Banner, Button, DataTable, DateInput, Dialog, Field, FilterBar, FilterChip, LinkButton, PageHeader, RefPicker, SearchInput, SegmentedControl, StatusBadge, useToast,
} from '../../ui';
import './fees-templates.css';

function AssignDialog({ mode, accountIds, onClose }) {
  const toast = useToast();
  const firm = useFirmContext();
  const queryClient = useQueryClient();
  const [strategy, setStrategy] = useState({ id: null, label: null });
  const [templateId, setTemplateId] = useState(null);
  // "Today" for the books is the firm's processing date, not the calendar's.
  const [validFrom, setValidFrom] = useState(() => firm.processing_date || today());
  const [dateTouched, setDateTouched] = useState(false);
  // The firm's context may arrive after the dialog opens: take its date unless the user has chosen one.
  useEffect(() => {
    if (!dateTouched && firm.processing_date) setValidFrom(firm.processing_date);
  }, [firm.processing_date, dateTouched]);
  const [errors, setErrors] = useState({});
  const byStrategy = mode === 'strategy';
  const assign = useMutation({
    mutationFn: () => api.post('/fees/assignments', { fee_template_id: templateId, valid_from: validFrom, ...(byStrategy ? { strategy_id: strategy.id } : { account_ids: accountIds }) }),
    onSuccess: (res) => {
      toast.success(`Fee template assigned to ${res.assigned} account${res.assigned === 1 ? '' : 's'}`);
      queryClient.invalidateQueries({ queryKey: ['fees', 'assignments'] });
      onClose(true);
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      toast.error(errorMessage(error));
    },
  });
  const ready = templateId && validFrom && (byStrategy ? strategy.id : accountIds.length);
  const failure = assign.error && !Object.keys(errors).length ? errorMessage(assign.error) : null;
  return (
    <Dialog open onClose={() => onClose(false)} title={byStrategy ? 'Assign a template to a strategy' : `Assign a template to ${accountIds.length} account${accountIds.length === 1 ? '' : 's'}`}
      description={byStrategy ? 'Every account of the strategy that is not closed gets the template.' : 'The template replaces the one each account is on from the date you choose.'}
      footer={<><Button variant="ghost" onClick={() => onClose(false)}>Cancel</Button><Button variant="primary" disabled={!ready} busy={assign.isPending} onClick={() => assign.mutate()}>Assign template</Button></>}>
      <div className="fees-assign__form">
        {failure ? <Banner tone="error" title="The template was not assigned.">{failure}</Banner> : null}
        {byStrategy ? (
          <Field label="Strategy" required>
            <RefPicker resource="strategies" value={strategy.id} label={strategy.label ?? undefined} onChange={(id, option) => setStrategy({ id, label: option?.label ?? null })} />
          </Field>
        ) : null}
        <Field label="Fee template" required error={errors.fee_template_id}>
          <RefPicker resource="fee-templates" value={templateId} onChange={setTemplateId} params={{ active: true }} />
        </Field>
        <Field label="Applies from" required error={errors.valid_from} help="A period is billed on the template in effect on its last day">
          <DateInput value={validFrom} onChange={(value) => { setDateTouched(true); setValidFrom(value); }} />
        </Field>
      </div>
    </Dialog>
  );
}

export function Assignments() {
  const coverage = useCoverage();
  const { user } = useAuth();
  const [search, setSearch] = useSearchParams();
  const templateFilter = search.get('fee_template_id');
  const [q, setQ] = useState('');
  const [unassigned, setUnassigned] = useState(false);
  const [selected, setSelected] = useState([]);
  const [dialog, setDialog] = useState(null);
  const canWrite = hasRole(user, 'admin', 'operations');
  const scope = { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined };
  const accounts = useQuery({
    queryKey: ['fees', 'assignments', scope, q, unassigned],
    queryFn: () => api.get('/fees/assignments/accounts', { ...scope, q, unassigned: unassigned ? 1 : undefined }),
  });
  const rows = (accounts.data?.rows ?? []).filter((r) => !templateFilter || String(r.fee_template_id) === templateFilter);
  const templateName = templateFilter ? rows[0]?.fee_template_name ?? 'Selected template' : null;
  const clearTemplate = () => {
    const next = new URLSearchParams(search);
    next.delete('fee_template_id');
    setSearch(next, { replace: true });
  };
  const clearAll = () => {
    setUnassigned(false);
    if (templateFilter) clearTemplate();
  };
  const filtered = Boolean(q || unassigned || templateFilter);
  const unbilled = rows.filter((r) => !r.fee_template_name).length;
  const empty = unassigned && !q && !templateFilter
    ? { icon: UserCheck, title: 'Every account has a template', description: `No account in ${coverage.scope_label} is left unbilled.` }
    : templateFilter && !q && !unassigned
      ? { icon: Users, title: 'No accounts on this template', description: `No account in ${coverage.scope_label} is billed on it yet.`, action: <Button onClick={clearTemplate}>Show all accounts</Button> }
      : filtered
        ? { icon: SearchX, title: 'No accounts match', description: 'Clear the search or remove a filter.' }
        : { icon: Users, title: 'No accounts to show', description: 'Change the coverage in the bar at the top.' };
  return (
    <>
      <PageHeader
        title="Fee template assignments"
        description={`Which template each account is billed on, and from when. Showing ${coverage.scope_label}.`}
        actions={canWrite ? <Button icon={Layers} onClick={() => setDialog('strategy')}>Assign by strategy</Button> : null}
      />
      <FilterBar aria-label="Filters" onClear={templateFilter ? clearAll : undefined}>
        <SearchInput className="fees-list__search" aria-label="Search accounts" placeholder="Search accounts" value={q} onChange={setQ} />
        <SegmentedControl size="sm" aria-label="Accounts to show" value={unassigned ? 'none' : 'all'} onChange={(v) => setUnassigned(v === 'none')}
          options={[{ value: 'all', label: 'All accounts' }, { value: 'none', label: 'Without a template' }]} />
        {templateFilter ? (
          <FilterChip label="Template" icon={FileStack} valueLabel={templateName} onClear={clearTemplate}>
            <div className="fees-assign__filternote">
              <p>Only accounts billed on this template are listed.</p>
              <LinkButton size="sm" to={`/fees/templates/${templateFilter}`}>Open the template</LinkButton>
            </div>
          </FilterChip>
        ) : null}
      </FilterBar>
      <DataTable
        caption="Accounts and their fee templates"
        rowKey="account_id"
        columns={[
          { key: 'account_code', label: 'Account', width: 130, mono: true },
          { key: 'account_name', label: 'Name', render: (row) => <Link to={`/clients/accounts/${row.account_id}`}>{row.account_name}</Link> },
          { key: 'strategy_name', label: 'Strategy' },
          { key: 'fee_template_name', label: 'Fee template', render: (row) => (row.fee_template_name
            ? (
              <span className="fees-assign__template">
                {row.fee_template_name}
                {row.template_approval_status === 'pending' ? <StatusBadge status="pending" label="Template pending approval" /> : null}
              </span>
            )
            : <Badge tone="warning">No template: not billed</Badge>) },
          { key: 'valid_from', label: 'From', format: 'date', width: 120 },
          { key: 'assignment_count', label: 'Changes', align: 'right', width: 96, render: (row) => <span className="num">{row.assignment_count}</span> },
        ]}
        rows={accounts.data ? rows : undefined}
        loading={accounts.isPending}
        error={accounts.error}
        onRetry={accounts.refetch}
        selectable={canWrite}
        selected={selected}
        onSelectedChange={setSelected}
        bulkActions={canWrite ? <Button size="sm" variant="primary" icon={FileStack} onClick={() => setDialog('accounts')}>Assign template</Button> : null}
        empty={empty}
        footer={rows.length ? (
          <span className="fees-list__count">
            {rows.length === 1 ? '1 account' : `${rows.length} accounts`}
            {unbilled ? `, ${unbilled} without a template` : ''}
            {canWrite && !selected.length ? '. Tick accounts to assign a template.' : ''}
          </span>
        ) : null}
      />
      {dialog ? <AssignDialog mode={dialog} accountIds={selected.map(Number)} onClose={(done) => { setDialog(null); if (done) setSelected([]); }} /> : null}
    </>
  );
}
