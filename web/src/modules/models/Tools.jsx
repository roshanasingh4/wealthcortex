import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate } from '../../lib/format.js';
import { ArrowLeftRight, Banknote, Coins, Sparkles } from 'lucide-react';
import { Button, Card, Field, FormGrid, NumberInput, PageHeader, RefPicker, SegmentedControl, Section, Tabs, useToast } from '../../ui';
import { REBALANCE_ROLES } from './Rebalance.jsx';
import { RunView } from './RunView.jsx';
import './models.css';

const READ_ONLY = 'Your role can view these tools but not run them.';
const TABS = [
  { id: 'raise', label: 'Raise cash', icon: Banknote },
  { id: 'swap', label: 'Swap security', icon: ArrowLeftRight },
  { id: 'deploy', label: 'Deploy cash', icon: Coins },
];

/** Runs one tool: posts the form, keeps the resulting run and shows its proposal with "Create orders". */
function useTool(path, done) {
  const toast = useToast();
  const [run, setRun] = useState(null);
  const [errors, setErrors] = useState({});
  const call = useMutation({
    mutationFn: (body) => api.post(path, body),
    onSuccess: (result) => {
      setRun(result);
      const trades = result.summary?.totals?.trades ?? 0;
      toast.success(trades ? `${done}: ${trades} ${trades === 1 ? 'trade' : 'trades'} proposed` : `${done}: nothing to trade`);
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      toast.error(errorMessage(error));
    },
  });
  const submit = (body) => { setErrors({}); call.mutate(body); };
  return { run, setRun, errors, submit, busy: call.isPending };
}

function Proposal({ tool, canWrite }) {
  if (!tool.run) return null;
  return (
    <Section title="Proposed trades" description="Untick a line to leave it out, then create the orders." className="models-proposal">
      <RunView key={tool.run.id} run={tool.run} canWrite={canWrite} onDiscarded={() => tool.setRun(null)} />
    </Section>
  );
}

function RaiseCash({ canWrite }) {
  const coverage = useCoverage();
  const tool = useTool('/rebalance/tools/raise-cash', 'Proposal ready');
  const [v, setV] = useState({ account_id: coverage.scope_kind === 'account' ? coverage.scope_id : null, amount: '', method: 'pro_rata' });
  return (
    <>
      <Card
        className="models-toolform"
        title="Raise cash in one account"
        description="Proposes sales that leave the amount in cash after estimated charges."
        footer={canWrite ? (
          <div className="models-toolfoot">
          <Button variant={tool.run ? 'secondary' : 'primary'} icon={Sparkles} disabled={!v.account_id || !v.amount} busy={tool.busy} onClick={() => tool.submit({ ...v, as_of: coverage.as_of || undefined })}>
            Suggest sales
          </Button>
          </div>
        ) : READ_ONLY}
      >
        <FormGrid columns={3}>
          <Field label="Account" required error={tool.errors.account_id}>
            <RefPicker resource="accounts" value={v.account_id} onChange={(account_id) => setV({ ...v, account_id })} labelField="code" />
          </Field>
          <Field label="Amount to raise" required error={tool.errors.amount} help="What should arrive in cash after estimated charges.">
            <NumberInput value={v.amount} onChange={(amount) => setV({ ...v, amount })} allowNegative={false} />
          </Field>
          <Field label="What to sell" error={tool.errors.method} help={v.method === 'pro_rata' ? 'A slice of every holding, in proportion to its value.' : 'Holdings above their model weight first, down to the weight; the rest pro-rata only if needed.'}>
            <SegmentedControl block value={v.method} onChange={(method) => setV({ ...v, method })} options={[{ value: 'pro_rata', label: 'Pro-rata' }, { value: 'overweight_first', label: 'Overweight first' }]} />
          </Field>
        </FormGrid>
      </Card>
      <Proposal tool={tool} canWrite={canWrite} />
    </>
  );
}

function SwapSecurity({ canWrite }) {
  const coverage = useCoverage();
  const tool = useTool('/rebalance/tools/swap', 'Proposal ready');
  const [v, setV] = useState({ from_security_id: null, to_security_id: null, pct: '100' });
  return (
    <>
      <Card
        className="models-toolform"
        title={`Swap a security across ${coverage.scope_label}`}
        description="For every account that holds the first security: sell the chosen share of it and buy the second with the proceeds after estimated charges."
        footer={canWrite ? (
          <div className="models-toolfoot">
          <Button variant={tool.run ? 'secondary' : 'primary'} icon={Sparkles} disabled={!v.from_security_id || !v.to_security_id || !v.pct} busy={tool.busy}
            onClick={() => tool.submit({ ...v, scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined, as_of: coverage.as_of || undefined })}>
            Suggest swap
          </Button>
          </div>
        ) : READ_ONLY}
      >
        <FormGrid columns={3}>
          <Field label="Sell" required error={tool.errors.from_security_id}>
            <RefPicker resource="securities" value={v.from_security_id} onChange={(from_security_id) => setV({ ...v, from_security_id })} />
          </Field>
          <Field label="Buy instead" required error={tool.errors.to_security_id}>
            <RefPicker resource="securities" value={v.to_security_id} onChange={(to_security_id) => setV({ ...v, to_security_id })} />
          </Field>
          <Field label="Share of the holding to swap (%)" error={tool.errors.pct}>
            <NumberInput value={v.pct} onChange={(pct) => setV({ ...v, pct })} allowNegative={false} />
          </Field>
        </FormGrid>
      </Card>
      <Proposal tool={tool} canWrite={canWrite} />
    </>
  );
}

function DeployCash({ canWrite }) {
  const coverage = useCoverage();
  const tool = useTool('/rebalance/tools/deploy-cash', 'Proposal ready');
  const [v, setV] = useState({ threshold_amount: '', threshold_pct: '', min_trade_value: '' });
  return (
    <>
      <Card
        className="models-toolform"
        title={`Invest idle cash in ${coverage.scope_label}`}
        description={`For accounts${coverage.as_of ? ` as of ${formatDate(coverage.as_of)}` : ''} that hold more cash than their model asks for: buy what the model is short of, with nothing sold.`}
        footer={canWrite ? (
          <div className="models-toolfoot">
          <Button variant={tool.run ? 'secondary' : 'primary'} icon={Sparkles} busy={tool.busy}
            onClick={() => tool.submit({ threshold_amount: v.threshold_amount || 0, threshold_pct: v.threshold_pct || 0, min_trade_value: v.min_trade_value || 0, scope_kind: coverage.scope_kind, scope_id: coverage.scope_id ?? undefined, as_of: coverage.as_of || undefined })}>
            Suggest purchases
          </Button>
          </div>
        ) : READ_ONLY}
      >
        <FormGrid columns={3}>
          <Field label="Only if spare cash is above (amount)" optional error={tool.errors.threshold_amount}>
            <NumberInput value={v.threshold_amount} onChange={(threshold_amount) => setV({ ...v, threshold_amount })} allowNegative={false} />
          </Field>
          <Field label="Only if spare cash is above (% of account)" optional error={tool.errors.threshold_pct}>
            <NumberInput value={v.threshold_pct} onChange={(threshold_pct) => setV({ ...v, threshold_pct })} allowNegative={false} />
          </Field>
          <Field label="Smallest trade (amount)" optional error={tool.errors.min_trade_value}>
            <NumberInput value={v.min_trade_value} onChange={(min_trade_value) => setV({ ...v, min_trade_value })} allowNegative={false} />
          </Field>
        </FormGrid>
      </Card>
      <Proposal tool={tool} canWrite={canWrite} />
    </>
  );
}

/** Raise cash, swap a security across accounts, or invest idle cash. Each gives a proposal that can become orders. */
export function Tools() {
  const { user } = useAuth();
  const canWrite = hasRole(user, ...REBALANCE_ROLES);
  const [tab, setTab] = useState('raise');
  return (
    <>
      <PageHeader title="Rebalance tools" description="Smaller jobs than a full rebalance. Each proposes trades to review line by line before creating orders.">
        <Tabs label="Tools" value={tab} onChange={setTab} tabs={TABS} />
      </PageHeader>
      {tab === 'raise' ? <RaiseCash canWrite={canWrite} /> : tab === 'swap' ? <SwapSecurity canWrite={canWrite} /> : <DeployCash canWrite={canWrite} />}
    </>
  );
}
