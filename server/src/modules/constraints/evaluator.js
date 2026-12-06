// Pure constraint evaluation: no database, no clock. Everything here works on plain objects.
//
// A portfolio is
//   { net_value, cash, cash_asset_class_id?, positions: [{ security_id, security_name, quantity, price, market_value,
//     sector, asset_class_id, asset_class, security_type_id, issuer_id, issuer_name, multiplier }] }
// and a proposed trade is
//   { security_id, side: 'buy' | 'sell', quantity?, price?, value?, ...the classification fields of a position }
// (a trade in a security that is not held must carry its own classification and price).

import { D, ZERO } from '../../lib/money.js';

/** What each rule kind needs: allowed target kinds and the unit of its limit (null = no limit value). */
export const RULE_KINDS = {
  no_buy: { label: 'No buy', targets: ['security', 'sector', 'asset_class', 'security_type', 'issuer'], unit: null },
  no_sell: { label: 'No sell', targets: ['security', 'sector', 'asset_class', 'security_type', 'issuer'], unit: null },
  max_security_pct: { label: 'Maximum per security', targets: ['none', 'security'], unit: 'pct' },
  max_sector_pct: { label: 'Maximum per sector', targets: ['none', 'sector'], unit: 'pct' },
  max_asset_class_pct: { label: 'Maximum in an asset class', targets: ['asset_class'], unit: 'pct' },
  min_asset_class_pct: { label: 'Minimum in an asset class', targets: ['asset_class'], unit: 'pct' },
  max_issuer_pct: { label: 'Maximum per issuer', targets: ['none', 'issuer'], unit: 'pct' },
  max_positions: { label: 'Maximum number of positions', targets: ['none'], unit: 'count' },
  min_cash_pct: { label: 'Minimum cash (%)', targets: ['none'], unit: 'pct' },
  min_cash_amount: { label: 'Minimum cash (amount)', targets: ['none'], unit: 'amount' },
  freeze_quantity: { label: 'Frozen quantity', targets: ['security'], unit: 'count' },
  max_order_value: { label: 'Maximum order value', targets: ['none'], unit: 'amount' },
  max_order_pct: { label: 'Maximum order size (% of portfolio)', targets: ['none'], unit: 'pct' },
  max_security_type_pct: { label: 'Maximum in a security type', targets: ['security_type'], unit: 'pct' },
  min_security_pct: { label: 'Minimum in a security', targets: ['security'], unit: 'pct' },
  min_positions: { label: 'Minimum number of positions', targets: ['none'], unit: 'count' },
  max_cash_pct: { label: 'Maximum cash (%)', targets: ['none'], unit: 'pct' },
};

const SPECIFICITY = { account: 4, family_group: 3, strategy: 2, firm: 1 };
const MIN_KINDS = new Set(['min_asset_class_pct', 'min_cash_pct', 'min_cash_amount', 'min_security_pct', 'min_positions']);
const TRADE_ONLY = new Set(['no_buy', 'no_sell', 'max_order_value', 'max_order_pct']);

/** True for a rule that sets a floor: its breach gets worse as the figure falls. */
export const isMinKind = (kind) => MIN_KINDS.has(kind);
/** Is measurement `a` further past a rule's limit than `b`? */
export const furtherOut = (kind, a, b) => (MIN_KINDS.has(kind) ? D(a).lt(D(b)) : D(a).gt(D(b)));

/** 14.2, 10, 0.05: at most `dp` decimals, no trailing zeros. */
export function plain(v, dp = 2) {
  const d = D(v).toDecimalPlaces(dp);
  return d.toFixed(dp).replace(/\.?0+$/, '') || '0';
}

/** Indian digit grouping: 1234567.5 -> 12,34,567.5 */
export function grouped(v, dp = 2) {
  const [int, frac] = plain(D(v).abs(), dp).split('.');
  const head = int.length > 3 ? `${int.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${int.slice(-3)}` : int;
  return `${D(v).isNegative() ? '-' : ''}${head}${frac ? `.${frac}` : ''}`;
}

const lower = (s) => String(s ?? '').trim().toLowerCase();
/** A value from a fixed table by its own key only: names such as "constructor" or "__proto__" find nothing. */
const pick = (table, key) => (typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined);

/**
 * The rules that apply to one account on a date. Firm, strategy and family-group rules reach every account under
 * them; when several rules have the same kind and target, only the most specific level is kept
 * (account, then family group, then strategy, then firm).
 * @param account { id, family_group_id, strategy_id }
 */
export function applicableRules(rules, account, asOf = null) {
  const scoped = rules.filter((r) => {
    if (r.active === false) return false;
    if (r.approval_status && r.approval_status !== 'approved') return false;
    if (asOf && r.valid_from && r.valid_from > asOf) return false;
    if (asOf && r.valid_to && r.valid_to < asOf) return false;
    switch (r.scope_kind) {
      case 'firm': return true;
      case 'account': return Number(r.scope_id) === Number(account.id);
      case 'family_group': return account.family_group_id != null && Number(r.scope_id) === Number(account.family_group_id);
      case 'strategy': return account.strategy_id != null && Number(r.scope_id) === Number(account.strategy_id);
      default: return false;
    }
  });
  const best = new Map();
  const keyOf = (r) => `${r.kind}|${r.target_kind || 'none'}|${r.target_id ?? ''}|${lower(r.target_text)}`;
  for (const r of scoped) best.set(keyOf(r), Math.max(best.get(keyOf(r)) ?? 0, pick(SPECIFICITY, r.scope_kind) ?? 0));
  return scoped.filter((r) => (pick(SPECIFICITY, r.scope_kind) ?? 0) === best.get(keyOf(r)));
}

/** Does a rule's target cover this security (a position or a trade)? */
export function matchesTarget(rule, sec) {
  switch (rule.target_kind || 'none') {
    case 'none': return true;
    case 'security': return Number(rule.target_id) === Number(sec.security_id);
    case 'sector': return !!sec.sector && lower(rule.target_text) === lower(sec.sector);
    case 'asset_class': return sec.asset_class_id != null && Number(rule.target_id) === Number(sec.asset_class_id);
    case 'security_type': return sec.security_type_id != null && Number(rule.target_id) === Number(sec.security_type_id);
    case 'issuer': return sec.issuer_id != null && Number(rule.target_id) === Number(sec.issuer_id);
    default: return false;
  }
}

/** The no-buy or no-sell rule that stops a trade in this security, or null. `side` is 'buy' or 'sell'. */
export function restriction(rules, sec, side) {
  const kind = side === 'buy' ? 'no_buy' : 'no_sell';
  return rules.find((r) => r.kind === kind && matchesTarget(r, sec)) ?? null;
}

/** Quantity of a security that may not be sold (the largest freeze that applies). Decimal. */
export function frozenQuantity(rules, securityId) {
  return rules
    .filter((r) => r.kind === 'freeze_quantity' && Number(r.target_id) === Number(securityId))
    .reduce((max, r) => (D(r.limit_value).gt(max) ? D(r.limit_value) : max), ZERO);
}

function tradeValue(t, pos) {
  if (t.value !== undefined && t.value !== null && t.value !== '') return D(t.value);
  const price = t.price ?? pos?.price;
  return D(t.quantity).times(D(price)).times(D(t.multiplier ?? pos?.multiplier ?? 1));
}

function tradeQuantity(t, pos) {
  if (t.quantity !== undefined && t.quantity !== null && t.quantity !== '') return D(t.quantity);
  const price = D(t.price ?? pos?.price).times(D(t.multiplier ?? pos?.multiplier ?? 1));
  return price.gt(0) ? D(t.value).div(price) : ZERO;
}

/**
 * The portfolio after the trades, at the prices given: a buy moves its value from cash into the position, a sell
 * the other way. Charges are ignored, so the net value does not change. Returns a new portfolio of the same shape.
 */
export function simulate(portfolio, trades = []) {
  const positions = new Map(portfolio.positions.map((p) => [Number(p.security_id), { ...p, quantity: D(p.quantity), market_value: D(p.market_value) }]));
  let cash = D(portfolio.cash);
  for (const t of trades) {
    const id = Number(t.security_id);
    const existing = positions.get(id);
    const value = tradeValue(t, existing);
    const quantity = tradeQuantity(t, existing);
    const sign = t.side === 'sell' ? -1 : 1;
    const pos = existing ?? { ...t, security_id: id, quantity: ZERO, market_value: ZERO };
    delete pos.side;
    delete pos.value;
    pos.quantity = pos.quantity.plus(quantity.times(sign));
    pos.market_value = pos.market_value.plus(value.times(sign));
    if (pos.price === undefined || pos.price === null) pos.price = t.price ?? null;
    positions.set(id, pos);
    cash = cash.minus(value.times(sign));
  }
  return {
    ...portfolio,
    cash: cash.toFixed(4),
    positions: [...positions.values()].map((p) => ({ ...p, quantity: p.quantity.toFixed(6), market_value: p.market_value.toFixed(4) })),
  };
}

const pctOf = (part, whole) => D(part).times(100).div(whole);

/** Sum market value by a key; returns Map(key -> { value: Decimal, name }). Positions without the key are left out. */
function groupBy(positions, keyFn, nameFn) {
  const out = new Map();
  for (const p of positions) {
    const key = keyFn(p);
    if (key === null || key === undefined || key === '') continue;
    const g = out.get(key) ?? { value: ZERO, name: nameFn(p) };
    g.value = g.value.plus(D(p.market_value));
    out.set(key, g);
  }
  return out;
}

const held = (portfolio) => portfolio.positions.filter((p) => !D(p.quantity).isZero());

/**
 * Measure one rule against a portfolio: a list of { key, name, actual: Decimal, limit: Decimal, breached }.
 * Percentage rules give nothing when the net value is not positive.
 */
function measure(rule, portfolio) {
  const limit = D(rule.limit_value);
  const net = D(portfolio.net_value);
  const positions = held(portfolio);
  const max = (key, name, actual) => ({ key, name, actual, limit, breached: actual.gt(limit) });
  const min = (key, name, actual) => ({ key, name, actual, limit, breached: actual.lt(limit) });
  switch (rule.kind) {
    case 'max_security_pct':
      if (!net.gt(0)) return [];
      return positions.filter((p) => matchesTarget(rule, p)).map((p) => max(`s${p.security_id}`, p.security_name, pctOf(p.market_value, net)));
    case 'max_sector_pct': {
      if (!net.gt(0)) return [];
      const groups = groupBy(positions.filter((p) => matchesTarget(rule, p)), (p) => lower(p.sector), (p) => p.sector);
      return [...groups].map(([key, g]) => max(`x${key}`, g.name, pctOf(g.value, net)));
    }
    case 'max_issuer_pct': {
      if (!net.gt(0)) return [];
      const groups = groupBy(positions.filter((p) => matchesTarget(rule, p)), (p) => p.issuer_id, (p) => p.issuer_name || `Issuer ${p.issuer_id}`);
      return [...groups].map(([key, g]) => max(`i${key}`, g.name, pctOf(g.value, net)));
    }
    case 'max_asset_class_pct':
    case 'min_asset_class_pct': {
      if (!net.gt(0)) return [];
      const inClass = positions.filter((p) => matchesTarget(rule, p));
      let value = inClass.reduce((s, p) => s.plus(D(p.market_value)), ZERO);
      if (portfolio.cash_asset_class_id != null && Number(portfolio.cash_asset_class_id) === Number(rule.target_id)) value = value.plus(D(portfolio.cash));
      const name = rule.target_label || inClass[0]?.asset_class || 'this asset class';
      return [(rule.kind === 'max_asset_class_pct' ? max : min)('class', name, pctOf(value, net))];
    }
    case 'max_security_type_pct': {
      if (!net.gt(0)) return [];
      const ofType = positions.filter((p) => matchesTarget(rule, p));
      return [max('type', rule.target_label || 'this security type', pctOf(ofType.reduce((s, p) => s.plus(D(p.market_value)), ZERO), net))];
    }
    case 'min_security_pct': {
      if (!net.gt(0)) return [];
      const p = positions.find((x) => Number(x.security_id) === Number(rule.target_id));
      return [min(`s${rule.target_id}`, p?.security_name || rule.target_label || 'the security', p ? pctOf(p.market_value, net) : ZERO)];
    }
    case 'max_positions': return [max('count', 'positions', D(positions.length))];
    case 'min_positions': return [min('count', 'positions', D(positions.length))];
    case 'max_cash_pct': return net.gt(0) ? [max('cash', 'Cash', pctOf(portfolio.cash, net))] : [];
    case 'min_cash_pct': return net.gt(0) ? [min('cash', 'Cash', pctOf(portfolio.cash, net))] : [];
    case 'min_cash_amount': return [min('cash', 'Cash', D(portfolio.cash))];
    case 'freeze_quantity': {
      const p = portfolio.positions.find((x) => Number(x.security_id) === Number(rule.target_id));
      return [{ key: `s${rule.target_id}`, name: p?.security_name || rule.target_label || 'the security', actual: D(p?.quantity), limit, breached: false }];
    }
    default: return [];
  }
}

function message(rule, m, future) {
  const a = plain(m.actual);
  const l = plain(m.limit);
  const is = future ? 'would be' : 'is';
  switch (rule.kind) {
    case 'max_security_pct': return `${m.name} ${is} ${a}% of the portfolio; the limit is ${l}%`;
    case 'max_sector_pct': return `The ${m.name} sector ${is} ${a}% of the portfolio; the limit is ${l}%`;
    case 'max_issuer_pct': return `Securities of ${m.name} ${future ? 'would be' : 'are'} ${a}% of the portfolio; the limit is ${l}%`;
    case 'max_asset_class_pct': return `${m.name} ${is} ${a}% of the portfolio; the limit is ${l}%`;
    case 'min_asset_class_pct': return `${m.name} ${is} ${a}% of the portfolio; the minimum is ${l}%`;
    case 'max_security_type_pct': return `${m.name} ${is} ${a}% of the portfolio; the limit is ${l}%`;
    case 'min_security_pct': return `${m.name} ${is} ${a}% of the portfolio; the minimum is ${l}%`;
    case 'max_positions': return `The portfolio ${future ? 'would hold' : 'holds'} ${a} positions; the limit is ${l}`;
    case 'min_positions': return `The portfolio ${future ? 'would hold' : 'holds'} ${a} positions; the minimum is ${l}`;
    case 'max_cash_pct': return `Cash ${is} ${a}% of the portfolio; the limit is ${l}%`;
    case 'min_cash_pct': return `Cash ${is} ${a}% of the portfolio; the minimum is ${l}%`;
    case 'min_cash_amount': return `Cash ${is} ${grouped(m.actual)}; the minimum is ${grouped(m.limit)}`;
    default: return '';
  }
}

const violation = (rule, fields) => ({
  rule_id: rule.id ?? null, kind: rule.kind, severity: rule.severity || 'error', limit_unit: rule.limit_unit ?? pick(RULE_KINDS, rule.kind)?.unit ?? null,
  subject_key: null, subject_name: null, security_id: null, ...fields, rule,
});

/**
 * Evaluate rules against a portfolio.
 *
 * Without trades it reports every limit the portfolio is outside today. With proposed trades it reports what the
 * trades would cause: a limit that is broken after the trades and is further out than before them, plus the rules
 * that only concern trades (no-buy, no-sell, frozen quantity, maximum order value).
 *
 * @param rules   the rules that apply to this account (see applicableRules)
 * @returns [{ rule_id, kind, severity, actual, limit, limit_unit, message, subject_key, subject_name, security_id, rule }]
 *          actual and limit are decimal strings (6 dp).
 */
export function evaluate(rules, portfolio, proposedTrades = []) {
  const trades = proposedTrades ?? [];
  const future = trades.length > 0;
  const after = future ? simulate(portfolio, trades) : portfolio;
  const out = [];
  const f6 = (v) => D(v).toFixed(6);
  const byId = new Map(portfolio.positions.map((p) => [Number(p.security_id), p]));

  for (const rule of rules) {
    if (TRADE_ONLY.has(rule.kind)) {
      for (const t of trades) {
        const sec = { ...byId.get(Number(t.security_id)), ...t };
        const name = sec.security_name || 'This security';
        const value = tradeValue(t, byId.get(Number(t.security_id)));
        const why = rule.note ? ` (${rule.note})` : '';
        if (rule.kind === 'no_buy' && t.side === 'buy' && matchesTarget(rule, sec)) {
          out.push(violation(rule, { actual: f6(value), limit: f6(0), message: `${name} is on the no-buy list${why}`, subject_key: `s${t.security_id}`, subject_name: name, security_id: Number(t.security_id) }));
        } else if (rule.kind === 'no_sell' && t.side === 'sell' && matchesTarget(rule, sec)) {
          out.push(violation(rule, { actual: f6(value), limit: f6(0), message: `${name} is on the no-sell list${why}`, subject_key: `s${t.security_id}`, subject_name: name, security_id: Number(t.security_id) }));
        } else if (rule.kind === 'max_order_pct' && D(portfolio.net_value).gt(0) && pctOf(value, portfolio.net_value).gt(D(rule.limit_value))) {
          out.push(violation(rule, {
            actual: f6(pctOf(value, portfolio.net_value)), limit: f6(rule.limit_value), subject_key: `s${t.security_id}`, subject_name: name, security_id: Number(t.security_id),
            message: `This order is ${plain(pctOf(value, portfolio.net_value))}% of the portfolio; the limit per order is ${plain(rule.limit_value)}%`,
          }));
        } else if (rule.kind === 'max_order_value' && value.gt(D(rule.limit_value))) {
          out.push(violation(rule, {
            actual: f6(value), limit: f6(rule.limit_value), subject_key: `s${t.security_id}`, subject_name: name, security_id: Number(t.security_id),
            message: `This order is worth ${grouped(value)}; the limit per order is ${grouped(rule.limit_value)}`,
          }));
        }
      }
      continue;
    }
    if (rule.kind === 'freeze_quantity') {
      const sold = trades.filter((t) => t.side === 'sell' && Number(t.security_id) === Number(rule.target_id));
      if (!sold.length) continue;
      const before = D(byId.get(Number(rule.target_id))?.quantity);
      const left = D(after.positions.find((p) => Number(p.security_id) === Number(rule.target_id))?.quantity);
      const frozen = D(rule.limit_value);
      if (left.lt(frozen)) {
        const name = byId.get(Number(rule.target_id))?.security_name || sold[0].security_name || 'this security';
        out.push(violation(rule, {
          actual: f6(left), limit: f6(frozen), subject_key: `s${rule.target_id}`, subject_name: name, security_id: Number(rule.target_id),
          message: `Selling ${plain(before.minus(left), 6)} ${name} would leave ${plain(left, 6)}; ${plain(frozen, 6)} are frozen and may not be sold`,
        }));
      }
      continue;
    }
    const post = measure(rule, after);
    const pre = future ? new Map(measure(rule, portfolio).map((m) => [m.key, m.actual])) : null;
    for (const m of post) {
      if (!m.breached) continue;
      if (future) {
        const was = pre.get(m.key) ?? ZERO;
        const worse = MIN_KINDS.has(rule.kind) ? m.actual.lt(was) : m.actual.gt(was);
        if (!worse) continue;
      }
      out.push(violation(rule, {
        actual: f6(m.actual), limit: f6(m.limit), message: message(rule, m, future), subject_key: m.key, subject_name: m.name,
        security_id: m.key.startsWith('s') ? Number(m.key.slice(1)) : null,
      }));
    }
  }
  return out;
}

/**
 * Where a portfolio stands against every rule, breached or not: one row per rule with the measurement closest to
 * (or furthest past) the limit. Rules about trades only (no-buy, no-sell, order value) have no measurement.
 * @returns [{ rule_id, kind, subject_name, actual, limit, limit_unit, utilisation_pct, breached, rule }]
 */
export function utilisation(rules, portfolio) {
  return rules.map((rule) => {
    const base = { rule_id: rule.id ?? null, kind: rule.kind, limit_unit: rule.limit_unit ?? pick(RULE_KINDS, rule.kind)?.unit ?? null, rule };
    const items = measure(rule, portfolio);
    if (!items.length) return { ...base, subject_name: null, actual: null, limit: rule.limit_value == null ? null : D(rule.limit_value).toFixed(6), utilisation_pct: null, breached: false };
    const isMin = MIN_KINDS.has(rule.kind);
    const worst = items.reduce((w, m) => ((isMin ? m.actual.lt(w.actual) : m.actual.gt(w.actual)) ? m : w));
    let used = null;
    if (rule.kind === 'freeze_quantity') used = worst.actual.gt(0) ? worst.limit.times(100).div(worst.actual) : null;
    else if (isMin) used = worst.actual.gt(0) ? worst.limit.times(100).div(worst.actual) : null;
    else used = worst.limit.gt(0) ? worst.actual.times(100).div(worst.limit) : null;
    return {
      ...base, subject_name: worst.name, actual: worst.actual.toFixed(6), limit: worst.limit.toFixed(6),
      utilisation_pct: used === null ? null : used.toFixed(2), breached: worst.breached,
    };
  });
}

const targetPhrase = (rule) => {
  const t = rule.target_label || rule.target_text || 'the chosen target';
  switch (rule.target_kind) {
    case 'security': return t;
    case 'sector': return `securities in the ${t} sector`;
    case 'asset_class': return `securities in the asset class ${t}`;
    case 'security_type': return `securities of type ${t}`;
    case 'issuer': return `securities issued by ${t}`;
    default: return 'any security';
  }
};

/**
 * A rule in plain words: "Accounts in Core Equity may hold at most 10% in any one security".
 * Reads rule.scope_label and rule.target_label when present.
 */
export function ruleSentence(rule) {
  const scopeName = rule.scope_label || 'the chosen scope';
  const who = pick({ firm: 'Every account', strategy: `Accounts in ${scopeName}`, family_group: `Accounts of ${scopeName}`, account: `Account ${scopeName}` }, rule.scope_kind) || 'Accounts';
  const l = rule.limit_value === null || rule.limit_value === undefined || rule.limit_value === '' ? '…' : plain(rule.limit_value, 6);
  const amount = l === '…' ? l : grouped(rule.limit_value);
  const t = rule.target_label || rule.target_text;
  let text;
  switch (rule.kind) {
    case 'no_buy': text = `${who} may not buy ${targetPhrase(rule)}`; break;
    case 'no_sell': text = `${who} may not sell ${targetPhrase(rule)}`; break;
    case 'max_security_pct': text = `${who} may hold at most ${l}% in ${rule.target_kind === 'security' ? t || 'the chosen security' : 'any one security'}`; break;
    case 'max_sector_pct': text = `${who} may hold at most ${l}% in ${rule.target_kind === 'sector' ? `the ${t || 'chosen'} sector` : 'any one sector'}`; break;
    case 'max_issuer_pct': text = `${who} may hold at most ${l}% in securities of ${rule.target_kind === 'issuer' ? t || 'the chosen issuer' : 'any one issuer'}`; break;
    case 'max_asset_class_pct': text = `${who} may hold at most ${l}% in ${t || 'the chosen asset class'}`; break;
    case 'min_asset_class_pct': text = `${who} must hold at least ${l}% in ${t || 'the chosen asset class'}`; break;
    case 'max_security_type_pct': text = `${who} may hold at most ${l}% in securities of type ${t || 'the chosen type'}`; break;
    case 'min_security_pct': text = `${who} must hold at least ${l}% in ${t || 'the chosen security'}`; break;
    case 'max_positions': text = `${who} may hold at most ${l} positions`; break;
    case 'min_positions': text = `${who} must hold at least ${l} positions`; break;
    case 'max_cash_pct': text = `${who} may keep at most ${l}% in cash`; break;
    case 'max_order_pct': text = `${who} may not place a single order above ${l}% of the portfolio`; break;
    case 'min_cash_pct': text = `${who} must keep at least ${l}% in cash`; break;
    case 'min_cash_amount': text = `${who} must keep at least ${amount} in cash`; break;
    case 'freeze_quantity': text = `${who} must keep ${l} units of ${t || 'the chosen security'}; they are frozen and may not be sold`; break;
    case 'max_order_value': text = `${who} may not place a single order above ${amount}`; break;
    default: text = `${who}: ${pick(RULE_KINDS, rule.kind) ? rule.kind : 'unknown rule'}`;
  }
  return rule.severity === 'warning' ? `${text} (warning only)` : text;
}
