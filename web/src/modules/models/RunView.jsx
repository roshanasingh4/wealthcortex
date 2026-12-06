import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ArrowRight, ExternalLink, Scale } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { useFirmContext } from '../../lib/firm.jsx';
import { formatMoney, formatPct, formatQty } from '../../lib/format.js';
import { Badge, Banner, Button, Checkbox, Collapsible, DataTable, EmptyState, FormActions, IconButton, LinkButton, MetricCard, MetricRow, useToast } from '../../ui';
import { diffDecimals } from './weights.js';
import './models.css';

const pct = (v) => (v === null || v === undefined ? '–' : formatPct(v));

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A weight with a small bar under it. `scale` is the largest weight in the table, so bars compare within one account. */
export function WeightBar({ value, scale = 100, tone = 'current' }) {
  if (value === null || value === undefined) return <span className="muted">–</span>;
  const width = Math.max(0, Math.min(100, ((Number(value) || 0) / (scale || 100)) * 100));
  return (
    <span className="models-wbar">
      <span className="num">{formatPct(value)}</span>
      <span className={`models-wbar__track models-wbar__track--${tone}`} aria-hidden="true">
        <span style={{ width: `${width}%` }} />
      </span>
    </span>
  );
}

/** One account's proposal: a row per security, the cash line, and a checkbox on every line that has a trade. */
const nonZero = (v) => v !== null && v !== undefined && Number(v) !== 0;
/** "1,040.00 short term, 2,080.00 long term" for the gains a sale would realise, or null when there are none. Exported for tests. */
export function gainText(short, long) {
  const parts = [nonZero(short) ? `${formatMoney(short)} short term` : null, nonZero(long) ? `${formatMoney(long)} long term` : null].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

export function ProposalTable({ account, excluded, onToggle, readOnly = false }) {
  const cash = account.cash;
  const rows = [
    ...account.lines,
    ...(cash ? [{ id: `cash-${account.account_id}`, security_name: 'Cash', current_value: cash.current_value, current_pct: cash.current_pct, target_pct: cash.target_pct, post_pct: cash.post_pct, is_cash: true,
      drift_pct: cash.target_pct === null || cash.target_pct === undefined ? null : diffDecimals(cash.current_pct, cash.target_pct) }] : []),
  ];
  const t = account.totals || {};
  const trades = account.lines.filter((l) => l.trade_side);
  const kept = trades.filter((l) => !excluded.has(l.id)).length;
  const scale = Math.max(1, ...rows.flatMap((r) => [r.current_pct, r.target_pct, r.post_pct]).map((v) => Number(v) || 0));
  const summary = [
    `Turnover ${pct(t.turnover_pct)}`,
    `Cash ${formatMoney(t.cash_before)} to ${formatMoney(t.cash_after)}`,
    trades.length ? (kept === trades.length || readOnly ? plural(trades.length, 'trade') : `${kept} of ${plural(trades.length, 'trade')}`) : 'No trades',
    gainText(t.est_gain_short, t.est_gain_long) ? `Gains ${gainText(t.est_gain_short, t.est_gain_long)}` : null,
  ].filter(Boolean).join(' · ');
  return (
    <section className="models-account" aria-label={`Proposal for ${account.account_code}`}>
      <Collapsible
        variant="card"
        title={`${account.account_code} ${account.account_name}`}
        description={summary}
        actions={
          <>
            {account.model_name ? <Badge icon={Scale}>{account.model_name}</Badge> : null}
            <IconButton size="sm" icon={ExternalLink} label={`Open account ${account.account_code}`} to={`/clients/accounts/${account.account_id}`} />
          </>
        }
      >
        <DataTable
          caption={`Proposed trades for ${account.account_code}`}
          frame={false}
          density="compact"
          rowClassName={(row) => (!row.trade_side && !row.is_cash ? 'models-row--skipped' : undefined)}
          columns={[
            ...(readOnly ? [] : [{
              key: 'include', label: <span className="visually-hidden">Include</span>, width: 40,
              render: (row) => (row.trade_side ? <Checkbox aria-label={`Include ${row.security_name || row.label}`} checked={!excluded.has(row.id)} onChange={() => onToggle(row.id)} /> : null),
            }]),
            { key: 'security_name', label: 'Security', truncate: 240, render: (row) => row.security_name || row.label || '–' },
            { key: 'current_value', label: 'Value', format: 'money', width: 130, hideBelow: 1100 },
            { key: 'current_pct', label: 'Current', align: 'right', width: 96, render: (row) => <WeightBar value={row.current_pct} scale={scale} /> },
            { key: 'target_pct', label: 'Target', align: 'right', width: 96, render: (row) => <WeightBar value={row.target_pct} scale={scale} tone="target" /> },
            { key: 'post_pct', label: 'After', align: 'right', width: 96, render: (row) => <WeightBar value={row.post_pct} scale={scale} tone="after" /> },
            { key: 'drift_pct', label: 'Drift', align: 'right', width: 90, hideBelow: 900, render: (row) => <span className="num">{row.drift_pct === null || row.drift_pct === undefined ? '–' : formatPct(row.drift_pct, { sign: true })}</span> },
            {
              key: 'trade', label: 'Proposed trade',
              render: (row) => (row.trade_side ? (
                <span className="models-trade">
                  <Badge tone={row.trade_side === 'buy' ? 'positive' : 'negative'}>{`${row.trade_side === 'buy' ? 'Buy' : 'Sell'} ${formatQty(row.trade_qty)}`}</Badge>
                  {row.note ? <span className="models-reason" title={row.note}>{row.note}</span> : null}
                </span>
              ) : row.skipped_reason ? (
                <span className="models-trade">
                  <Badge>Skipped</Badge>
                  <span className="models-reason" title={row.skipped_reason}>{row.skipped_reason}</span>
                </span>
              ) : <span className="muted">No trade</span>),
            },
            { key: 'trade_value', label: 'Trade value', format: 'money', width: 130 },
            {
              key: 'est_gain', label: 'Est. gain', width: 170, hideBelow: 1100, wrap: true,
              render: (row) => (row.trade_side === 'sell' && (row.est_gain_short !== null && row.est_gain_short !== undefined) ? <span className="num">{gainText(row.est_gain_short, row.est_gain_long) || 'None'}</span> : null),
            },
          ]}
          rows={rows}
          maxHeight="none"
          empty={{ title: 'Nothing to show for this account', description: 'It holds nothing and its model has no lines.' }}
          footer={
            <p className="models-account__totals">
              Value {formatMoney(t.total_value)} · sells {formatMoney(t.sell_value)} · buys {formatMoney(t.buy_value)}
              {t.requested ? ` · asked for ${formatMoney(t.requested)}, raises ${formatMoney(t.raised)}${/[1-9]/.test(String(t.shortfall)) ? `, short by ${formatMoney(t.shortfall)}` : ''}` : ''}
            </p>
          }
        />
      </Collapsible>
    </section>
  );
}

/**
 * A stored run (rebalance, raise cash, swap or deploy cash): totals, each account's proposal with
 * per-line include / exclude, and the bar that turns the kept lines into orders or discards the run.
 * `secondaryActions` are extra buttons for that bar (the rebalance flow adds "Change options").
 */
export function RunView({ run, canWrite, onDiscarded, onOrdersCreated, secondaryActions }) {
  const toast = useToast();
  const [excluded, setExcluded] = useState(() => new Set());
  const [created, setCreated] = useState(null);
  const toggle = (id) => setExcluded((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const tradeLines = run.accounts.flatMap((a) => a.lines.filter((l) => l.trade_side));
  const kept = tradeLines.filter((l) => !excluded.has(l.id));
  const create = useMutation({
    mutationFn: () => api.post(`/rebalance/runs/${run.id}/create-orders`, { proposal_ids: kept.map((l) => l.id) }),
    onSuccess: (r) => {
      const withErrors = r.orders.filter((o) => o.has_errors).length;
      toast.success(`${r.orders.length} ${r.orders.length === 1 ? 'order' : 'orders'} created`);
      setCreated({ count: r.orders.length, withErrors, batch_id: r.batch_id });
      if (onOrdersCreated) onOrdersCreated(r);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const discard = useMutation({
    mutationFn: () => api.post(`/rebalance/runs/${run.id}/discard`),
    onSuccess: () => { toast.success('Preview discarded'); if (onDiscarded) onDiscarded(); },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const firm = useFirmContext();
  const whole = (v) => formatMoney(v, { currency: firm.base_currency || undefined, decimals: 0 });
  const totals = run.summary?.totals || {};
  const skipped = run.summary?.skipped_accounts || [];
  const draft = run.status === 'draft' && !created;

  return (
    <div className="models-run">
      {created ? (
        <Banner tone="success" role="status" title="Orders created" actions={<LinkButton size="sm" to="/orders" iconRight={ArrowRight}>Open the order book</LinkButton>}>
          <span>
            {created.count} {created.count === 1 ? 'order was' : 'orders were'} created as drafts{created.withErrors ? `; ${created.withErrors} did not pass the pre-trade checks` : ''}. Verify them in the order book.
          </span>
        </Banner>
      ) : null}
      <MetricRow>
        <MetricCard label="Accounts" value={String(totals.accounts ?? run.accounts.length)} hint={skipped.length ? `${skipped.length} left out` : undefined} />
        <MetricCard label="Turnover" value={pct(totals.turnover_pct)} hint="Of portfolio value" />
        <MetricCard label="Sells" value={<span title={formatMoney(totals.sell_value)}>{whole(totals.sell_value)}</span>} />
        <MetricCard label="Buys" value={<span title={formatMoney(totals.buy_value)}>{whole(totals.buy_value)}</span>} />
        <MetricCard label="Cash after" value={<span title={formatMoney(totals.cash_after)}>{whole(totals.cash_after)}</span>} hint={`${whole(totals.cash_before)} before · after estimated charges`} />
        {nonZero(totals.est_gain_short) || nonZero(totals.est_gain_long) ? (
          <MetricCard label="Short-term gains" value={<span title={formatMoney(totals.est_gain_short)}>{whole(totals.est_gain_short)}</span>} hint={`${whole(totals.est_gain_long)} long term · estimated, before charges`} />
        ) : null}
      </MetricRow>
      {skipped.length ? (
        <Collapsible variant="card" title={`${plural(skipped.length, 'account')} left out`} description="They have no approved model or still have open orders" defaultOpen={skipped.length <= 3}>
          <ul className="models-skipped" aria-label="Accounts left out">
            {skipped.map((s) => (
              <li key={s.account_id}>
                {s.account_code} {s.account_name} is left out: {s.reason}
              </li>
            ))}
          </ul>
        </Collapsible>
      ) : null}
      {!run.accounts.length ? <EmptyState icon={Scale} title="Nothing to trade" description="No account has anything to trade under these settings." /> : null}
      {run.accounts.map((account) => (
        <ProposalTable key={account.account_id} account={account} excluded={excluded} onToggle={toggle} readOnly={!canWrite || !draft} />
      ))}
      {canWrite && draft ? (
        <FormActions
          wide
          start={
            <span>
              {plural(kept.length, 'trade')} selected
              {tradeLines.length !== kept.length ? <span className="models-leftout"> · <span>{tradeLines.length - kept.length} of {tradeLines.length} trades left out</span></span> : null}
            </span>
          }
        >
          {secondaryActions}
          <Button variant="ghost" onClick={() => discard.mutate()} busy={discard.isPending}>
            Discard preview
          </Button>
          <Button variant="primary" onClick={() => create.mutate()} disabled={!kept.length} busy={create.isPending}>
            {kept.length ? `Create orders (${kept.length})` : 'Create orders'}
          </Button>
        </FormActions>
      ) : null}
    </div>
  );
}
