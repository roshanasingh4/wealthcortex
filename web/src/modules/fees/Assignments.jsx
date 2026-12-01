import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { today } from '../../lib/format.js';
import {
  Button, Checkbox, DataTable, DateInput, Dialog, Field, PageHeader, RefPicker, StatusBadge, TextInput, Toolbar, ToolbarSpacer, useToast,
} from '../../ui';
import './fees.css';

function AssignDialog({ mode, accountIds, onClose }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [strategy, setStrategy] = useState({ id: null, label: null });
  const [templateId, setTemplateId] = useState(null);
  const [validFrom, setValidFrom] = useState(today());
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
  return (
    <Dialog open onClose={() => onClose(false)} title={byStrategy ? 'Assign a template to a strategy' : `Assign a template to ${accountIds.length} account${accountIds.length === 1 ? '' : 's'}`}
      footer={<><Button onClick={() => onClose(false)}>Cancel</Button><Button variant="primary" disabled={!ready} busy={assign.isPending} onClick={() => assign.mutate()}>Assign template</Button></>}>
      <div className="stack">
        {byStrategy ? (
          <Field label="Strategy" required help="Every account of the strategy that is not closed gets the template">
            <RefPicker resource="strategies" value={strategy.id} label={strategy.label ?? undefined} onChange={(id, option) => setStrategy({ id, label: option?.label ?? null })} />
          </Field>
        ) : null}
        <Field label="Fee template" required error={errors.fee_template_id}>
          <RefPicker resource="fee-templates" value={templateId} onChange={setTemplateId} params={{ active: true }} />
        </Field>
        <Field label="Applies from" required error={errors.valid_from} help="A period is billed on the template in effect on its last day">
          <DateInput value={validFrom} onChange={setValidFrom} />
        </Field>
      </div>
    </Dialog>
  );
}

export function Assignments() {
  const coverage = useCoverage();
  const { user } = useAuth();
  const [search] = useSearchParams();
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
  return (
    <>
      <PageHeader
        title="Assign fee templates"
        description={`Which template each account is billed on, and from when. Showing ${coverage.scope_label}.`}
        actions={canWrite ? (
          <>
            <Button onClick={() => setDialog('strategy')}>Assign by strategy</Button>
            <Button variant="primary" disabled={!selected.length} onClick={() => setDialog('accounts')}>Assign template</Button>
          </>
        ) : null}
      />
      <Toolbar>
        <TextInput type="search" className="fees-search" aria-label="Search accounts" placeholder="Search accounts" value={q} onChange={setQ} />
        <Checkbox checked={unassigned} onChange={setUnassigned} label="Only accounts without a template" />
        <ToolbarSpacer />
        {canWrite ? <span className="muted">{selected.length ? `${selected.length} selected` : 'Tick accounts to assign a template'}</span> : null}
      </Toolbar>
      <DataTable
        rowKey="account_id"
        columns={[
          { key: 'account_code', label: 'Account', width: 130 },
          { key: 'account_name', label: 'Name' },
          { key: 'strategy_name', label: 'Strategy' },
          { key: 'fee_template_name', label: 'Fee template', render: (row) => (row.fee_template_name
            ? <>{row.fee_template_name}{row.template_approval_status === 'pending' ? <> <StatusBadge status="pending" label="Template pending approval" /></> : null}</>
            : <span className="muted">None: this account is not billed</span>) },
          { key: 'valid_from', label: 'From', format: 'date' },
          { key: 'assignment_count', label: 'Changes', align: 'right', render: (row) => <span className="num">{row.assignment_count}</span> },
        ]}
        rows={accounts.data ? rows : undefined}
        loading={accounts.isPending}
        error={accounts.error}
        onRetry={accounts.refetch}
        selectable={canWrite}
        selected={selected}
        onSelectedChange={setSelected}
        empty={{ title: 'No accounts to show', description: unassigned ? 'Every account in this coverage has a template.' : 'Change the coverage in the bar at the top, or clear the search.' }}
      />
      {dialog ? <AssignDialog mode={dialog} accountIds={selected.map(Number)} onClose={(done) => { setDialog(null); if (done) setSelected([]); }} /> : null}
    </>
  );
}
