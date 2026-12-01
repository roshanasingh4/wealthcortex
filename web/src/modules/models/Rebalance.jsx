import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatPct } from '../../lib/format.js';
import { CircleHelp, Eye, Scale, SearchX, Users } from 'lucide-react';
import { Badge, Banner, Button, Checkbox, DataTable, Field, FormActions, FormSection, MetricCard, MetricRow, NumberInput, PageHeader, RefPicker, Select, Stepper, Tabs, Tooltip, useToast } from '../../ui';
import { RunView, WeightBar } from './RunView.jsx';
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

/** The "?" beside a field label: the help that used to sit under the control. */
function Help({ children }) {
  return (
    <Tooltip content={children}>
      <button type="button" className="models-help" aria-label="What this does">
        <CircleHelp size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
    </Tooltip>
  );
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
  const [step, setStep] = useState('scope'); // 'scope' | 'preview' | 'done'
  const set = (patch) => setOptions((current) => ({ ...current, ...patch }));
  const preview = useMutation({
    mutationFn: () => api.post('/rebalance/preview', previewBody(coverage, options, modelId)),
    onSuccess: (result) => {
      setRun(result);
      setStep('preview');
      const trades = result.summary?.totals?.trades ?? 0;
      toast.success(trades ? `Preview ready: ${trades} ${trades === 1 ? 'trade' : 'trades'} proposed` : 'Preview ready: no trades are needed');
    },
    onError: (error) => {
      setErrors(Object.fromEntries(Object.entries(fieldErrors(error)).map(([path, message]) => [path.replace('options.', ''), message])));
      toast.error(errorMessage(error));
    },
  });
  const trades = run?.summary?.totals?.trades ?? 0;
  const modelField = (
    <Field label="Model" action={<Help>Leave empty to use the model assigned to each account.</Help>} error={errors.model_id}>
      <RefPicker resource="models" value={modelId} onChange={(id) => setModelId(id)} placeholder="Each account's own model" />
    </Field>
  );

  return (
    <div className="models-flow">
      <Stepper
        label="Rebalance steps"
        className="models-stepper"
        current={step}
        onStepClick={step === 'preview' ? (id) => setStep(id) : undefined}
        steps={[
          { id: 'scope', label: 'Scope and options', description: coverage.scope_label },
          { id: 'preview', label: 'Preview', description: run ? `${trades} ${trades === 1 ? 'trade' : 'trades'} proposed` : undefined },
          { id: 'done', label: 'Orders created' },
        ]}
      />
      {step === 'scope' ? (
        <>
          <div className="models-scope">
            <span className="models-scope__icon" aria-hidden="true"><Users size={16} strokeWidth={1.75} /></span>
            <div>
              <p className="models-scope__label"><strong>{coverage.scope_label}</strong></p>
              <p className="models-scope__hint">{coverage.as_of ? `As of ${formatDate(coverage.as_of)}` : 'As of the latest processed date'}. Change the accounts or the date in the top bar.</p>
            </div>
          </div>
          <FormSection title="Options" description="Sells are sized first; buys use the cash on hand and the sale proceeds after estimated charges, scaled down if that is not enough. No-buy and no-sell lists and frozen quantities are respected." columns={3}>
            <Field label="Cash" action={<Help>{CASH_HELP[options.cash]}</Help>} error={errors.cash}>
              <Select value={options.cash} onChange={(cash) => set({ cash })} options={CASH_MODES} />
            </Field>
            <Field label="Holdings not in the model" action={<Help>Sell them, or leave them alone and rebalance around them.</Help>}>
              <Select value={options.not_in_model} onChange={(not_in_model) => set({ not_in_model })} options={[{ value: 'sell', label: 'Sell them' }, { value: 'hold', label: 'Leave them alone' }]} />
            </Field>
            {options.cash === 'specified_pct' ? (
              <Field label="Cash to keep (%)" required error={errors.cash_pct}>
                <NumberInput value={options.cash_pct} onChange={(cash_pct) => set({ cash_pct })} allowNegative={false} />
              </Field>
            ) : modelField}
            <Field label="Ignore drift below (points)" action={<Help>A security within this many percentage points of its target is not traded.</Help>} error={errors.drift_threshold}>
              <NumberInput value={options.drift_threshold} onChange={(drift_threshold) => set({ drift_threshold })} allowNegative={false} placeholder="0" />
            </Field>
            <Field label="Smallest trade (amount)" action={<Help>Trades worth less than this are dropped.</Help>} error={errors.min_trade_value}>
              <NumberInput value={options.min_trade_value} onChange={(min_trade_value) => set({ min_trade_value })} allowNegative={false} placeholder="0" />
            </Field>
            <Field label="Smallest trade (% of portfolio)" action={<Help>Trades smaller than this share of the account are dropped.</Help>} error={errors.min_trade_pct}>
              <NumberInput value={options.min_trade_pct} onChange={(min_trade_pct) => set({ min_trade_pct })} allowNegative={false} placeholder="0" />
            </Field>
            {options.cash === 'specified_pct' ? modelField : null}
            <Field span={options.cash === 'specified_pct' ? 2 : 'full'}>
              <Checkbox checked={options.include_accounts_with_open_orders} onChange={(value) => set({ include_accounts_with_open_orders: value })} label="Include accounts that still have open orders" />
            </Field>
          </FormSection>
          {canWrite ? (
            <FormActions start="Step 1 of 3">
              {run ? <Button variant="ghost" onClick={() => setStep('preview')}>Back to the preview</Button> : null}
              <Button variant="primary" icon={Eye} onClick={() => { setErrors({}); preview.mutate(); }} busy={preview.isPending}>
                {run ? 'Preview again' : 'Preview rebalance'}
              </Button>
            </FormActions>
          ) : (
            <Banner tone="neutral">Your role can view models and drift but not run a rebalance.</Banner>
          )}
        </>
      ) : run ? (
        <section className="models-preview" aria-label="Proposed trades">
          <p className="models-preview__asof">Proposed trades for <strong>{coverage.scope_label}</strong>{run.as_of ? ` as of ${formatDate(run.as_of)}` : ''}. Untick a line to leave it out.</p>
          <RunView
            key={run.id}
            run={run}
            canWrite={canWrite}
            onDiscarded={() => { setRun(null); setStep('scope'); }}
            onOrdersCreated={() => setStep('done')}
            secondaryActions={<Button variant="ghost" onClick={() => setStep('scope')}>Change options</Button>}
          />
          {step === 'done' ? (
            <div className="models-preview__again">
              <Button onClick={() => { setRun(null); setStep('scope'); }}>Start another rebalance</Button>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

function DriftOverview() {
  const coverage = useCoverage();
  const navigate = useNavigate();
  const drift = useQuery({ queryKey: ['rebalance', 'drift', coverage.params], queryFn: () => api.get('/rebalance/drift', coverage.params) });
  const rows = drift.data?.rows || [];
  const withModel = rows.filter((r) => r.model_name);
  const worst = withModel.reduce((top, r) => (!top || Number(r.total_abs_drift_pct) > Number(top.total_abs_drift_pct) ? r : top), null);
  const scale = Math.max(1, ...withModel.map((r) => Number(r.total_abs_drift_pct) || 0));
  return (
    <>
      <MetricRow>
        <MetricCard label="Accounts" icon={Users} loading={drift.isPending} loadingFoot value={String(rows.length)} hint={drift.data ? `In ${coverage.scope_label}, as of ${formatDate(drift.data.as_of)}` : undefined} />
        <MetricCard label="Following a model" icon={Scale} loading={drift.isPending} loadingFoot value={String(withModel.length)} hint={rows.length - withModel.length ? `${rows.length - withModel.length} without a model` : 'Every account has one'} />
        <MetricCard label="Furthest from its model" loading={drift.isPending} loadingFoot value={worst ? formatPct(worst.total_abs_drift_pct) : '–'} hint={worst ? `${worst.account_code} ${worst.account_name}` : 'No account follows a model'} />
      </MetricRow>
      <DataTable
        caption="Drift by account"
        className="models-drift"
        columns={[
          { key: 'account_code', label: 'Account', width: 110, mono: true },
          { key: 'account_name', label: 'Name', truncate: 190 },
          { key: 'model_name', label: 'Model', truncate: 190, render: (row) => (row.model_name ? row.model_name : <Badge>No model assigned</Badge>) },
          { key: 'net_value', label: 'Value', format: 'money', width: 130 },
          { key: 'total_abs_drift_pct', label: 'Total drift', align: 'right', width: 120, render: (row) => <WeightBar value={row.total_abs_drift_pct} scale={scale} tone="after" /> },
          { key: 'max_drift_name', label: 'Furthest from target', hideBelow: 1100, truncate: 190, render: (row) => (row.max_drift_name ? `${row.max_drift_name} (${formatPct(row.max_drift_pct, { sign: true })})` : '–') },
          { key: 'cash_pct', label: 'Cash', format: 'pct', width: 90 },
          { key: 'target_cash_pct', label: 'Target cash', format: 'pct', width: 110, hideBelow: 900 },
        ]}
        rows={drift.data?.rows}
        rowKey="account_id"
        loading={drift.isPending}
        error={drift.error}
        onRetry={drift.refetch}
        onRowClick={(row) => navigate(`/clients/accounts/${row.account_id}?tab=model`)}
        footer={drift.data?.rows?.length ? <p className="models-tablenote">Furthest from their model first. Total drift adds up the distance of every security and of cash from its target.</p> : undefined}
        empty={{ icon: SearchX, title: 'No accounts in this coverage', description: 'Choose other accounts in the top bar.' }}
      />
    </>
  );
}

/** Rebalance accounts to their models in steps on one page, with a drift overview beside it. */
export function Rebalance({ tab = 'rebalance' }) {
  const navigate = useNavigate();
  return (
    <>
      <PageHeader title="Rebalance" description="Compare accounts with their models, preview the trades that bring them back, then create the orders.">
        <Tabs label="Rebalance" value={tab} onChange={(id) => navigate(id === 'drift' ? '/rebalance/drift' : '/rebalance')} tabs={[{ id: 'rebalance', label: 'Rebalance' }, { id: 'drift', label: 'Drift overview' }]} />
      </PageHeader>
      {tab === 'drift' ? <DriftOverview /> : <RebalanceFlow />}
    </>
  );
}
