// Model portfolios, constraints, a draft rebalance, orders with a part-filled block, and systematic plans.
// These three modules are optional: each is looked up with a guarded dynamic import and its part is skipped,
// with a note, when the module or one of its functions is missing. The work itself goes through their routes.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withTx } from '../db.js';
import { addDays } from '../lib/dates.js';
import { accountValue } from './activity.js';
import { ROLES } from './masters.js';
import { optional } from './util.js';

const modulesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'modules');

async function available(S, name, functions) {
  const file = path.join(modulesDir, name, 'index.js');
  if (!fs.existsSync(file)) { S.log(`${name}… module not present, skipped`); return false; }
  try {
    const mod = await import(pathToFileURL(file).href);
    const missing = functions.filter((f) => typeof mod[f] !== 'function');
    if (missing.length) { S.log(`${name}… skipped, missing ${missing.join(', ')}`); return false; }
    const table = { constraints: 'constraint_rule', orders: 'trade_order', models: 'model' }[name];
    const { rows } = await S.db.query('select to_regclass($1) as t', [`public.${table}`]);
    if (!rows[0].t) { S.log(`${name}… skipped, its tables are not migrated`); return false; }
    return mod;
  } catch (err) {
    S.log(`${name}… skipped, the module does not load: ${err.message}`);
    return false;
  }
}

/** Runs before daily processing: the deal it posts changes holdings on the as-of date. */
export async function seedTrading(S) {
  const has = {
    models: await available(S, 'models', ['saveModel', 'previewRebalance']),
    orders: await available(S, 'orders', ['createOrders', 'enterDeal', 'postDeal']),
    constraints: await available(S, 'constraints', ['reviewAll']),
  };
  S.trading = has;
  if (has.constraints) await optional(S, 'constraint rules', () => constraintRules(S));
  if (has.models) await optional(S, 'models', () => models(S));
  if (has.orders) await optional(S, 'orders', () => orders(S, has.orders));
  if (has.orders) await optional(S, 'systematic plans', () => plans(S));
}

/** Runs after daily processing, on the final books. */
export async function reviewConstraints(S) {
  if (!S.trading?.constraints) return;
  await optional(S, 'constraint review', async () => {
    const compliance = S.api.as(S.users.compliance);
    const res = await compliance.post('/constraints/review', { date: S.asOf });
    const open = (await S.db.query("select id from constraint_breach where status = 'open' order by id")).rows;
    // one accepted as an exception, one closed by hand; the rest stay open
    const decided = open.length >= 3 ? 2 : 0;
    if (decided) {
      await compliance.post(`/constraints/breaches/${open[0].id}/approve`, { note: 'Accepted by the investment committee until the next rebalance' });
      await compliance.post(`/constraints/breaches/${open[1].id}/resolve`, { note: 'Sale placed with the dealer; holding back inside the limit once it settles' });
    }
    S.log(`constraints… review found ${res.violations} violations: ${open.length - decided} breaches open${decided ? ', 1 approved as an exception, 1 resolved' : ''}`);
  });
}

async function constraintRules(S) {
  const compliance = S.api.as(S.users.compliance);
  const checker = S.api.as(S.users.checker);
  const restricted = S.sec.all.find((s) => s.stale) ?? S.sec.of('equity')[0];
  const neo = S.org.strategies.find((s) => s.code === 'NEO');
  const rules = [
    { scope_kind: 'firm', kind: 'max_security_pct', target_kind: 'none', limit_value: '10', severity: 'error', note: 'No single security above 10% of a portfolio' },
    { scope_kind: 'firm', kind: 'no_buy', target_kind: 'security', target_id: restricted.id, severity: 'error', note: 'Restricted list: under review by the investment committee' },
    { scope_kind: 'firm', kind: 'min_cash_pct', target_kind: 'none', limit_value: '2', severity: 'warning', note: 'Keep at least 2% in cash for fees and expenses' },
    { scope_kind: 'firm', kind: 'max_sector_pct', target_kind: 'sector', target_text: 'Financials', limit_value: '25', severity: 'warning', note: 'Financials capped at 25%' },
    { scope_kind: 'strategy', scope_id: neo.id, kind: 'max_positions', target_kind: 'none', limit_value: '22', severity: 'warning', note: 'Emerging Opportunities: at most 22 positions' },
  ];
  let n = 0;
  for (const body of rules) {
    const row = await compliance.post('/constraint-rules', { ...body, valid_from: S.days[0], active: true });
    await checker.post(`/constraint-rules/${row.id}/approve`, {});
    n += 1;
  }
  // one more waiting for a checker
  await compliance.post('/constraint-rules', { scope_kind: 'firm', kind: 'min_cash_amount', target_kind: 'none', limit_value: '100000', severity: 'warning', note: 'Proposed: minimum cash of 1 lakh per account', active: true });
  S.log(`constraints… ${n} rules approved, 1 awaiting approval`);
}

async function models(S) {
  const fm = S.api.as(S.users.fm);
  const checker = S.api.as(S.users.checker);
  const { days, n, plan } = S;
  const equities = S.sec.of('equity').filter((s) => !s.ipo && !s.demerged && s.endIdx === n - 1 && !s.stale);
  const weights = (list, total) => {
    const base = Math.floor(total / list.length * 100) / 100;
    return list.map((s, i) => {
      const w = i === 0 ? total - base * (list.length - 1) : base;
      return { security_id: s.id, weight_pct: w.toFixed(2), min_pct: Math.max(0, w - 3).toFixed(2), max_pct: Math.min(100, w + 3).toFixed(2) };
    });
  };
  const defs = [
    { code: 'MP-CORE', name: 'Core Equity model portfolio', strategy: 'NCE', benchmark: 'NLC50', list: equities.filter((s) => s.cap === 'Large').slice(0, 12), cash: 5 },
    { code: 'MP-EMERGE', name: 'Emerging Opportunities model portfolio', strategy: 'NEO', benchmark: 'NBM500', list: equities.filter((s) => s.cap !== 'Large').slice(0, 15), cash: 4 },
  ];
  let made = 0;
  for (const def of defs) {
    if (def.list.length < 3) continue;
    const strategy = S.org.strategies.find((s) => s.code === def.strategy);
    const first = { effective_date: days[Math.min(n - 1, 20)], note: 'Initial model', lines: [...weights(def.list.slice(0, -1), 100 - def.cash - 2), { line_kind: 'cash', weight_pct: String(def.cash + 2) }] };
    const second = { effective_date: days[plan.at(0.85)], note: 'Quarterly review: one name added, cash reduced', lines: [...weights(def.list, 100 - def.cash), { line_kind: 'cash', weight_pct: String(def.cash) }] };
    const model = await fm.post('/models', { code: def.code, name: def.name, strategy_id: strategy.id, kind: 'static', benchmark_id: S.org.benchmarkId[def.benchmark], notes: 'Maintained by the investment committee', versions: [first, second] });
    await checker.post(`/models/${model.id}/approve`, {});
    await fm.post('/model-assignments', { model_id: model.id, scope_kind: 'strategy', scope_id: strategy.id, valid_from: first.effective_date });
    made += 1;
  }
  let run = null;
  if (made) {
    const nce = S.org.strategies.find((s) => s.code === 'NCE');
    run = await fm.post('/rebalance/preview', { scope_kind: 'strategy', scope_id: nce.id, as_of: S.asOf, options: {} });
  }
  S.log(`models… ${made} model portfolios with 2 versions each, assigned to their strategies${run ? `; draft rebalance run ${run.id}` : ''}`);
}

async function orders(S, mod) {
  const fm = S.api.as(S.users.fm);
  const ops = S.api.as(S.users.ops);
  const { asOf, n } = S;
  const live = S.clients.accounts.filter((a) => a.state === 'active' && !a.negativeCash && !a.fund && a.cash > 400000);
  const eq = S.sec.of('equity').filter((s) => !s.stale && s.endIdx === n - 1 && Number.isFinite(s.prices[n - 1]));
  if (live.length < 2 || eq.length < 3) { S.log('orders… skipped, not enough accounts or securities'); return; }
  const restricted = S.sec.all.find((s) => s.stale);
  const px = (s) => s.prices[n - 1];
  const affordable = (a, s, share) => Math.max(1, Math.floor(Math.min(a.cash * share, 300000) / px(s)));
  const [a1, a2, a3 = a1, a4 = a2] = live;
  // the block is in a name both accounts have room for under the single-holding limit
  const weight = (a, s) => (a.pos.get(s.id)?.qty ?? 0) * px(s) / accountValue(S, a, n - 1);
  const x = eq.find((s) => s.code !== ROLES.demerger && weight(a1, s) < 0.04 && weight(a2, s) < 0.04) ?? eq[0];
  const y = eq[eq.length - 1];
  const heldBy = (a) => [...a.pos.keys()].map((id) => S.sec.byId.get(id)).find((s) => s.kind === 'equity' && !s.stale && s.endIdx === n - 1);

  // a block of two buys in the same security, sent to the broker and part filled
  const pair = await fm.post('/orders', { as_of: asOf, orders: [
    { account_id: a1.id, security_id: x.id, side: 'buy', quantity: String(affordable(a1, x, 0.15) + 20), reason: 'DEPLOY', note: 'Deploying the recent top-up' },
    { account_id: a2.id, security_id: x.id, side: 'buy', quantity: String(affordable(a2, x, 0.15) + 10), reason: 'DEPLOY', note: 'Deploying the recent top-up' },
  ] });
  const ids = pair.orders.map((o) => o.id);
  // Verified through the service with the as-of date: the route checks against today's prices, whatever the order date.
  const verify = (list) => withTx((tx) => mod.verifyOrders(tx, list, S.users.fm, { asOf }));
  const verified = await verify(ids);
  let blockNote = '';
  if (verified.verified.length === ids.length) {
    const { blocks } = await ops.post('/orders/blocks', { order_ids: ids, broker_id: S.org.brokers[0].id, exchange_id: S.org.exchanges[0].id });
    const block = blocks[0];
    await ops.post(`/orders/blocks/${block.id}/send`, {});
    const fill = Math.max(2, Math.floor(Number(block.total_quantity) * 0.6));
    const gross = fill * px(x);
    const deal = await ops.post(`/orders/blocks/${block.id}/deals`, { trade_date: asOf, quantity: String(fill), price: px(x).toFixed(2), brokerage: (gross * 0.001).toFixed(2), taxes: (gross * 0.0012).toFixed(2), deal_ref: `CN-Z${asOf.replace(/-/g, '')}-B${block.id}` });
    await ops.post(`/orders/deals/${deal.id}/allocate`, {});
    await ops.post(`/orders/deals/${deal.id}/post`, {});
    blockNote = `, block ${block.id} part filled (${fill} of ${Number(block.total_quantity)})`;
  } else S.problems.push(`orders: block not built, ${verified.failed.map((f) => f.message).join('; ')}`);

  // a verified sell waiting to be blocked, drafts, a limit order, a cancelled order, and one stopped by a constraint
  const sellSec = heldBy(a3);
  const more = [];
  if (sellSec) more.push({ account_id: a3.id, security_id: sellSec.id, side: 'sell', quantity: String(Math.max(1, Math.floor(a3.pos.get(sellSec.id).qty * 0.25))), reason: 'CASH_RAISE', note: 'Raising cash for a withdrawal request' });
  more.push({ account_id: a3.id, security_id: y.id, side: 'buy', quantity: String(affordable(a3, y, 0.1)), reason: 'CLIENT', note: 'Client instruction by e-mail' });
  more.push({ account_id: a4.id, security_id: y.id, side: 'buy', quantity: String(affordable(a4, y, 0.1)), order_type: 'limit', limit_price: (px(y) * 0.97).toFixed(2), reason: 'OTHER', note: 'Limit 3% below the last close' });
  more.push({ account_id: a4.id, security_id: x.id, side: 'buy', quantity: String(affordable(a4, x, 0.05)), reason: 'OTHER', note: 'Entered in error' });
  if (restricted && Number.isFinite(restricted.prices[n - 1])) more.push({ account_id: a1.id, security_id: restricted.id, side: 'buy', quantity: '10', reason: 'CLIENT', note: 'Client asked for this name; it is on the restricted list' });
  const created = (await fm.post('/orders', { as_of: asOf, orders: more })).orders;
  if (sellSec) await verify([created[0].id]);
  const cancel = created[sellSec ? 3 : 2];
  await fm.post('/orders/cancel', { ids: [cancel.id], reason: 'Duplicate of an earlier order' });
  const fund = S.sec.of('fund')[0];
  if (fund) await optional(S, 'fund order', () => fm.post('/orders', { as_of: asOf, account_id: a2.id, security_id: fund.id, side: 'buy', amount: '200000', reason: 'DEPLOY', note: 'Park surplus cash' }));
  // three more small buys, taken one step further each: blocked, sent to the broker, filled in full
  const stages = ['blocked', 'sent', 'filled'];
  const room = (a) => eq.filter((s) => s !== x && s !== y && s.code !== ROLES.demerger).sort((p, q) => weight(a, p) - weight(a, q) || p.id - q.id)[0];
  const extra = [a3, a4, a2].map((a, k) => ({ a, s: room(a), stage: stages[k] })).filter((o) => o.s);
  if (extra.length) {
    const made = (await fm.post('/orders', { as_of: asOf, orders: extra.map(({ a, s }) => ({ account_id: a.id, security_id: s.id, side: 'buy', quantity: String(Math.max(1, affordable(a, s, 0.03))), reason: 'DEPLOY', note: 'Adding to an underweight position' })) })).orders;
    const checked = await verify(made.map((o) => o.id));
    for (const [k, order] of made.entries()) {
      if (!checked.verified.some((v) => v.id === order.id)) { S.problems.push(`orders: the ${extra[k].stage} example was not verified: ${checked.failed.find((f) => f.id === order.id)?.message}`); continue; }
      const { s, stage } = extra[k];
      const { blocks } = await ops.post('/orders/blocks', { order_ids: [order.id], broker_id: S.org.brokers[1].id, exchange_id: S.org.exchanges[0].id });
      if (stage === 'blocked') continue;
      await ops.post(`/orders/blocks/${blocks[0].id}/send`, {});
      if (stage === 'sent') continue;
      const quantity = Number(blocks[0].total_quantity);
      const gross = quantity * px(s);
      const deal = await ops.post(`/orders/blocks/${blocks[0].id}/deals`, { trade_date: asOf, quantity: String(quantity), price: px(s).toFixed(2), brokerage: (gross * 0.001).toFixed(2), taxes: (gross * 0.0012).toFixed(2), deal_ref: `CN-Z${asOf.replace(/-/g, '')}-B${blocks[0].id}` });
      await ops.post(`/orders/deals/${deal.id}/allocate`, {});
      await ops.post(`/orders/deals/${deal.id}/post`, {});
    }
  }
  const counts = (await S.db.query('select status, count(*)::int as n from trade_order group by 1 order by 1')).rows.map((r) => `${r.n} ${r.status}`).join(', ');
  S.log(`orders… ${counts}${blockNote}`);
}

async function plans(S) {
  const ops = S.api.as(S.users.ops);
  const funds = S.sec.of('fund');
  const live = S.clients.accounts.filter((a) => a.state === 'active' && !a.negativeCash && !a.fund);
  if (funds.length < 2 || !live.length) { S.log('systematic plans… skipped, needs two funds and an account'); return; }
  const pick = (k) => live[k % live.length];
  const liquid = funds.find((f) => f.liquid) ?? funds[1];
  const equity = funds.find((f) => f.equityFund) ?? funds[0];
  const start = addDays(S.asOf, 6);
  const defs = [
    { account_id: pick(1).id, kind: 'sip', security_id: equity.id, amount: '100000', frequency: 'monthly', day_of_month: Number(start.slice(8)), start_date: start, note: 'Monthly investment from salary credits' },
    { account_id: pick(2).id, kind: 'swp', security_id: liquid.id, amount: '75000', frequency: 'monthly', day_of_month: 5, start_date: start, note: 'Monthly payout for household expenses' },
    { account_id: pick(0).id, kind: 'stp', security_id: liquid.id, target_security_id: equity.id === liquid.id ? funds[0].id : equity.id, amount: '250000', frequency: 'weekly', start_date: start, end_date: addDays(start, 84), note: 'Staggered entry into equity over twelve weeks' },
  ];
  let made = 0;
  for (const body of defs) {
    if (body.kind === 'stp' && body.security_id === body.target_security_id) continue;
    await ops.post('/systematic-plans', body);
    made += 1;
  }
  S.log(`systematic plans… ${made}`);
}
