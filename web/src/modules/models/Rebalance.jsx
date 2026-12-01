import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatPct } from '../../lib/format.js';
import { Button, Checkbox, DataTable, Field, FormGrid, NumberInput, PageHeader, RefPicker, Select, Tabs, useToast } from '../../ui';
import { RunView } from './RunView.jsx';
import './models.css';

export const REBALANCE_ROLES = ['admin', 'fund_manager', 'operations', 'dealer', 'relationship_manager'];

const CASH_MODES = [
  { value: 'to_model', label: 'Bring cash to the model weight' },
  { value: 'keep_current', label: 'Keep cash where it is' },
  { value: 'fully_invest', label: 'Invest all cash' },
  { value: 'specified_pct', label: 'Keep a chosen percentage in cash' },
];
const CASH_HELP = {
  to_model: 'Cash ends at the weight the model gives it. Securities take the rest.',
  keep_current: 'Each account keeps the share of cash it has today. Only the securities are rebalanced among themselves.',
  fully_invest: 'Nothing is left in cash. The model weights are scaled up to 100%.',
  specified_pct: 'Every account ends with this share in cash. The model weights are scaled to fit the rest.',
};
const DEFAULTS = { cash: 'to_model', cash_pct: '', drift_threshold: '', min_trade_value: '', min_trade_pct: '', not_in_model: 'sell', include_accounts_with_open_orders: false };

/** The request body for a preview. Exported for tests. */
export function previewBody(coverage, options, modelId) {
  const clean = Object.fromEntries(Object.entries(options).filter(([key, value]) => value !== '' && value !== null && !(key === 'cash_pct' && options.cash !== 'specified_pct')));
  return { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined, as_of: coverage.as_of || undefined, model_id: modelId || undefined, options: clean };
}

function RebalanceFlow() {
  const { user } = useAuth();
  const coverage = useCoverage();
  const toast = useToast();
  const canWrite = hasRole(user, ...REBALANCE_ROLES);
  const [options, setOptions] = useState(DEFAULTS);
  const [modelId, setModelId] = useState(null);
  const [errors, setErrors] = useState({});
  const [run, setRun] = useState(null);
  const set = (patch) => setOptions((current) => ({ ...current, ...patch }));
  const preview = useMutation({
    mutationFn: () => api.post('/rebalance/preview', previewBody(coverage, options, modelId)),
    onSuccess: (result) => {
      setRun(result);
      const trades = result.summary?.totals?.trades ?? 0;
      toast.success(trades ? `Preview ready: ${trades} ${trades === 1 ? 'trade' : 'trades'} proposed` : 'Preview ready: no trades are needed');
    },
    onError: (error) => {
      setErrors(Object.fromEntries(Object.entries(fieldErrors(error)).map(([path, message]) => [path.replace('options.', ''), message])));
      toast.error(errorMessage(error));
    },
  });

  return (
    <div className="models-steps">
      <section className="models-step">
        <h2>Choose what to rebalance</h2>
        <p className="models-coverage">
          <strong>{coverage.scope_label}</strong>, {coverage.as_of ? `as of ${formatDate(coverage.as_of)}` : 'as of the latest processed date'}. Change the accounts or the date in the bar at the top.
        </p>
        <FormGrid columns={3}>
          <Field label="Cash" help={CASH_HELP[options.cash]} error={errors.cash}>
            <Select value={options.cash} onChange={(cash) => set({ cash })} options={CASH_MODES} />
          </Field>
          <Field label="Holdings not in the model" help="Sell them, or leave them alone and rebalance around them.">
            <Select value={options.not_in_model} onChange={(not_in_model) => set({ not_in_model })} options={[{ value: 'sell', label: 'Sell them' }, { value: 'hold', label: 'Leave them alone' }]} />
          </Field>
          {options.cash === 'specified_pct' ? (
            <Field label="Cash to keep (%)" required error={errors.cash_pct}>
              <NumberInput value={options.cash_pct} onChange={(cash_pct) => set({ cash_pct })} allowNegative={false} />
            </Field>
          ) : (
            <Field label="Model" help="Leave empty to use the model assigned to each account." error={errors.model_id}>
              <RefPicker resource="models" value={modelId} onChange={(id) => setModelId(id)} placeholder="Each account's own model" />
            </Field>
          )}
          <Field label="Ignore drift below (points)" help="A security within this many percentage points of its target is not traded." error={errors.drift_threshold}>
            <NumberInput value={options.drift_threshold} onChange={(drift_threshold) => set({ drift_threshold })} allowNegative={false} />
          </Field>
          <Field label="Smallest trade (amount)" help="Trades worth less than this are dropped." error={errors.min_trade_value}>
            <NumberInput value={options.min_trade_value} onChange={(min_trade_value) => set({ min_trade_value })} allowNegative={false} />
          </Field>
          <Field label="Smallest trade (% of portfolio)" help="Trades smaller than this share of the account are dropped." error={errors.min_trade_pct}>
            <NumberInput value={options.min_trade_pct} onChange={(min_trade_pct) => set({ min_trade_pct })} allowNegative={false} />
          </Field>
          {options.cash === 'specified_pct' ? (
            <Field label="Model" help="Leave empty to use the model assigned to each account." error={errors.model_id}>
              <RefPicker resource="models" value={modelId} onChange={(id) => setModelId(id)} placeholder="Each account's own model" />
            </Field>
          ) : null}
          <Field span={options.cash === 'specified_pct' ? 2 : 'full'}>
            <Checkbox checked={options.include_accounts_with_open_orders} onChange={(value) => set({ include_accounts_with_open_orders: value })} label="Include accounts that still have open orders" />
          </Field>
        </FormGrid>
        <p className="models-note">Sells are sized first. Buys use the cash on hand and the sale proceeds after estimated charges, and are scaled down if that is not enough. No-buy and no-sell lists and frozen quantities are respected.</p>
        {canWrite ? (
          <div className="models-actions">
            <Button variant={run ? 'secondary' : 'primary'} onClick={() => { setErrors({}); preview.mutate(); }} busy={preview.isPending}>
              {run ? 'Preview again' : 'Preview rebalance'}
            </Button>
          </div>
        ) : (
          <p className="models-note">Your role can view models and drift but not run a rebalance.</p>
        )}
      </section>
      {run ? (
        <section className="models-step">
          <h2>Review the proposed trades{run.as_of ? ` as of ${formatDate(run.as_of)}` : ''}</h2>
          <RunView key={run.id} run={run} canWrite={canWrite} onDiscarded={() => setRun(null)} />
        </section>
      ) : null}
    </div>
  );
}

function DriftOverview() {
  const coverage = useCoverage();
  const navigate = useNavigate();
  const drift = useQuery({ queryKey: ['rebalance', 'drift', coverage.params], queryFn: () => api.get('/rebalance/drift', coverage.params) });
  return (
    <>
      {drift.data ? <p className="models-note">Accounts in {coverage.scope_label} as of {formatDate(drift.data.as_of)}, furthest from their model first. Total drift adds up the distance of every security and of cash from its target.</p> : null}
      <DataTable
        columns={[
          { key: 'account_code', label: 'Account', width: 120 },
          { key: 'account_name', label: 'Name' },
          { key: 'model_name', label: 'Model', format: (v) => v || 'No model assigned' },
          { key: 'net_value', label: 'Value', format: 'money', width: 140 },
          { key: 'total_abs_drift_pct', label: 'Total drift', format: 'pct', width: 110 },
          { key: 'max_drift_name', label: 'Furthest from target', render: (row) => (row.max_drift_name ? `${row.max_drift_name} (${formatPct(row.max_drift_pct, { sign: true })})` : '–') },
          { key: 'cash_pct', label: 'Cash', format: 'pct', width: 90 },
          { key: 'target_cash_pct', label: 'Target cash', format: 'pct', width: 110 },
        ]}
        rows={drift.data?.rows}
        rowKey="account_id"
        loading={drift.isPending}
        error={drift.error}
        onRetry={drift.refetch}
        onRowClick={(row) => navigate(`/clients/accounts/${row.account_id}?tab=model`)}
        empty={{ title: 'No accounts in this coverage', description: 'Choose other accounts in the bar at the top.' }}
      />
    </>
  );
}

/** Rebalance accounts to their models in two steps on one page, with a drift overview beside it. */
export function Rebalance({ tab = 'rebalance' }) {
  const navigate = useNavigate();
  return (
    <>
      <PageHeader title="Rebalance" description="Compare accounts with their models, preview the trades that would bring them back, then create the orders." />
      <Tabs label="Rebalance" value={tab} onChange={(id) => navigate(id === 'drift' ? '/rebalance/drift' : '/rebalance')} tabs={[{ id: 'rebalance', label: 'Rebalance' }, { id: 'drift', label: 'Drift overview' }]} />
      {tab === 'drift' ? <DriftOverview /> : <RebalanceFlow />}
    </>
  );
}
