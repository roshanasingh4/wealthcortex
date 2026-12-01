import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../../lib/api.js';
import { formatMoney, formatPct, formatQty } from '../../lib/format.js';
import { Button, Checkbox, DataTable, Stat, StatRow, useToast } from '../../ui';
import { diffDecimals } from './weights.js';
import './models.css';

const pct = (v) => (v === null || v === undefined ? '–' : formatPct(v));

function tradeText(line) {
  if (!line.trade_side) return null;
  return `${line.trade_side === 'buy' ? 'Buy' : 'Sell'} ${formatQty(line.trade_qty)}`;
}

/** One account's proposal: a row per security, the cash line, and a checkbox on every line that has a trade. */
export function ProposalTable({ account, excluded, onToggle, readOnly = false }) {
  const cash = account.cash;
  const rows = [
    ...account.lines,
    ...(cash ? [{ id: `cash-${account.account_id}`, security_name: 'Cash', current_value: cash.current_value, current_pct: cash.current_pct, target_pct: cash.target_pct, post_pct: cash.post_pct, is_cash: true,
      drift_pct: cash.target_pct === null || cash.target_pct === undefined ? null : diffDecimals(cash.current_pct, cash.target_pct) }] : []),
  ];
  const t = account.totals || {};
  return (
    <section className="models-account" aria-label={`Proposal for ${account.account_code}`}>
      <div className="models-account__head">
        <h3>
          <Link to={`/clients/accounts/${account.account_id}`}>{account.account_code}</Link> {account.account_name}
        </h3>
        {account.model_name ? <span className="muted">Model: {account.model_name}</span> : null}
      </div>
      <DataTable
        columns={[
          ...(readOnly ? [] : [{
            key: 'include', label: 'Include', width: 70,
            render: (row) => (row.trade_side ? <Checkbox aria-label={`Include ${row.security_name || row.label}`} checked={!excluded.has(row.id)} onChange={() => onToggle(row.id)} /> : null),
          }]),
          { key: 'security_name', label: 'Security', render: (row) => row.security_name || row.label || '–' },
          { key: 'current_value', label: 'Value', format: 'money', width: 130 },
          { key: 'current_pct', label: 'Current', align: 'right', width: 90, render: (row) => <span className="num">{pct(row.current_pct)}</span> },
          { key: 'target_pct', label: 'Target', align: 'right', width: 90, render: (row) => <span className="num">{pct(row.target_pct)}</span> },
          { key: 'drift_pct', label: 'Drift', align: 'right', width: 90, render: (row) => <span className="num">{row.drift_pct === null || row.drift_pct === undefined ? '–' : formatPct(row.drift_pct, { sign: true })}</span> },
          {
            key: 'trade', label: 'Proposed trade', width: 320,
            render: (row) => (row.trade_side
              ? <>{tradeText(row)}{row.note ? <span className="models-reason"> ({row.note})</span> : null}</>
              : row.skipped_reason ? <span className="models-reason">No trade: {row.skipped_reason}</span> : <span className="muted">No trade</span>),
          },
          { key: 'trade_value', label: 'Trade value', format: 'money', width: 130 },
          { key: 'post_pct', label: 'After', align: 'right', width: 90, render: (row) => <span className="num">{pct(row.post_pct)}</span> },
        ]}
        rows={rows}
        maxHeight="none"
        empty={{ title: 'Nothing to show for this account', description: 'It holds nothing and its model has no lines.' }}
      />
      <p className="models-account__totals">
        Value {formatMoney(t.total_value)} · sells {formatMoney(t.sell_value)} · buys {formatMoney(t.buy_value)} · turnover {pct(t.turnover_pct)} · cash {formatMoney(t.cash_before)} before, {formatMoney(t.cash_after)} after
        {t.requested ? ` · asked for ${formatMoney(t.requested)}, raises ${formatMoney(t.raised)}${/[1-9]/.test(String(t.shortfall)) ? `, short by ${formatMoney(t.shortfall)}` : ''}` : ''}
      </p>
    </section>
  );
}

/**
 * A stored run (rebalance, raise cash, swap or deploy cash): totals, each account's proposal with
 * per-line include / exclude, and the buttons that turn the kept lines into orders or discard the run.
 */
export function RunView({ run, canWrite, onDiscarded, onOrdersCreated }) {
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
  const totals = run.summary?.totals || {};
  const skipped = run.summary?.skipped_accounts || [];
  const draft = run.status === 'draft' && !created;

  return (
    <div>
      <StatRow>
        <Stat label="Accounts" value={String(totals.accounts ?? run.accounts.length)} />
        <Stat label="Turnover" value={pct(totals.turnover_pct)} hint="Value traded as a share of portfolio value" />
        <Stat label="Sells" value={formatMoney(totals.sell_value)} />
        <Stat label="Buys" value={formatMoney(totals.buy_value)} />
        <Stat label="Cash before" value={formatMoney(totals.cash_before)} />
        <Stat label="Cash after" value={formatMoney(totals.cash_after)} hint="After estimated charges" />
      </StatRow>
      {skipped.length ? (
        <ul className="models-skipped" aria-label="Accounts left out">
          {skipped.map((s) => (
            <li key={s.account_id}>
              {s.account_code} {s.account_name} is left out: {s.reason}
            </li>
          ))}
        </ul>
      ) : null}
      {created ? (
        <p className="models-done" role="status">
          {created.count} {created.count === 1 ? 'order was' : 'orders were'} created as drafts{created.withErrors ? `; ${created.withErrors} did not pass the pre-trade checks` : ''}. <Link to="/orders">Open the order book</Link> to verify them.
        </p>
      ) : null}
      {canWrite && draft ? (
        <div className="models-actions">
          <Button variant="primary" onClick={() => create.mutate()} disabled={!kept.length} busy={create.isPending}>
            {kept.length ? `Create orders (${kept.length})` : 'Create orders'}
          </Button>
          <Button onClick={() => discard.mutate()} busy={discard.isPending}>
            Discard preview
          </Button>
          {tradeLines.length !== kept.length ? <span className="models-note">{tradeLines.length - kept.length} of {tradeLines.length} trades left out</span> : null}
        </div>
      ) : null}
      {!run.accounts.length ? <p className="models-note">No account has anything to trade under these settings.</p> : null}
      {run.accounts.map((account) => (
        <ProposalTable key={account.account_id} account={account} excluded={excluded} onToggle={toggle} readOnly={!canWrite || !draft} />
      ))}
    </div>
  );
}
