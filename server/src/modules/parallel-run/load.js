// Build the book of a run inside its workspace: accounts, securities, opening positions, transactions,
// prices and interest accruals. Positions and cash change only through the posting service, exactly as in
// the live system, so the figures compared afterwards are the ones production code computes.

import { many, one, insert } from '../../db.js';
import { addDays } from '../../lib/dates.js';
import { D } from '../../lib/money.js';
import { accrueInterest } from '../processing/accruals.js';
import { postTransaction, postTransactions } from '../transactions/service.js';
import { mapDayCount, mapSecurityType, mapTxnType } from './datasets.js';

const norm = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const abs = (v) => (v === null || v === undefined ? null : D(v).abs().toString());
const has = (v) => v !== null && v !== undefined && v !== '';

/** Stable key of a security across files: its ISIN when there is one, else its name. */
export const securityKey = (r) => (has(r.isin) ? `isin:${norm(r.isin)}` : has(r.security) ? `name:${norm(r.security)}` : null);

/**
 * Load everything. `files` = { dataset: [records] } (parsed, see tabular.js); `run` = the parallel_run row.
 * @returns { accounts: Map(their code -> id), securities: Map(key -> { id, name }), issues: [...], counts, first_date, last_date }
 *   issues: [{ dataset, row_no, account, security, severity: 'rejected' | 'warning', message, input? }]
 */
export async function loadBook(ws, run, files) {
  const issues = [];
  const settings = run.settings ?? {};
  const issue = (dataset, r, severity, message, extra = {}) => issues.push({ dataset, row_no: r?.row_no ?? null, account: r?.account ?? null, security: r?.security ?? r?.isin ?? null, severity, message: String(message).slice(0, 400), ...extra });
  const good = (dataset) => (files[dataset] ?? []).filter((r) => {
    if (r._bad) issue(dataset, r, 'rejected', 'The row has a value that could not be read (see the file\'s errors)');
    return !r._bad;
  });

  const positions = good('positions');
  const cash = good('cash');
  const txns = good('transactions');
  const prices = good('prices');
  const everything = ['positions', 'cash', 'transactions', 'ref_holdings', 'ref_realised', 'ref_cash', 'ref_returns', 'ref_fees', 'ref_nav'].flatMap((d) => (files[d] ?? []));
  const singleAccount = settings.default_account || 'BOOK';
  const accountOf = (r) => (has(r.account) ? String(r.account).trim() : singleAccount);

  // ---- dates ----
  const dates = [...positions.map((r) => r.date), ...cash.map((r) => r.date), ...txns.map((r) => r.date), ...positions.map((r) => r.acquired_date), ...txns.map((r) => r.acquired_date)].filter(has).sort();
  const openingDate = run.opening_date ?? [...positions.map((r) => r.date), ...cash.map((r) => r.date)].filter(has).sort()[0] ?? txns.map((r) => r.date).filter(has).sort()[0] ?? null;
  const firstDate = dates[0] ?? openingDate;
  const lastWanted = everything.flatMap((r) => [r.as_of, r.period_to, r.date, r.sale_date]).filter(has).sort().pop() ?? openingDate;

  // ---- accounts ----
  const group = await insert(ws, 'family_group', { code: 'PARALLEL', name: 'Parallel run' });
  const accounts = new Map();
  for (const code of [...new Set(everything.map(accountOf))]) {
    const short = code.slice(0, 60);
    const owner = await insert(ws, 'owner', { family_group_id: group.id, code: `O${accounts.size + 1}`, name: short });
    const account = await insert(ws, 'account', {
      owner_id: owner.id, code: `A${accounts.size + 1}`, name: short, status: 'active', inception_date: firstDate ? addDays(firstDate, -1) : '2000-01-01', lot_method: run.lot_method,
    });
    accounts.set(code, account.id);
  }

  // ---- securities ----
  const subtypes = new Map((await many(ws, 'select ss.code, ss.id, ss.security_type_id, st.family from security_subtype ss join security_type st on st.id = ss.security_type_id')).map((s) => [s.code, s]));
  const master = new Map();
  for (const r of good('securities')) { const k = securityKey(r); if (k) master.set(k, r); if (has(r.security)) master.set(`name:${norm(r.security)}`, r); }
  const securities = new Map();
  const aliases = new Map(); // name key -> isin key, when a row gives both
  for (const r of [...(files.securities ?? []), ...positions, ...txns, ...prices, ...(files.ref_holdings ?? []), ...(files.ref_realised ?? [])]) {
    if (has(r.isin) && has(r.security)) aliases.set(`name:${norm(r.security)}`, `isin:${norm(r.isin)}`);
  }
  const resolveKey = (r) => { const k = securityKey(r); return k ? (aliases.get(k) ?? k) : null; };
  const ensureSecurity = async (r) => {
    const key = resolveKey(r);
    if (!key) return null;
    if (securities.has(key)) return securities.get(key);
    const m = master.get(key) ?? master.get(`name:${norm(r.security)}`) ?? {};
    const sub = subtypes.get(mapSecurityType(m.type)) ?? subtypes.get('EQ_LISTED');
    const interestBearing = ['debt', 'deposit'].includes(sub.family);
    const row = await insert(ws, 'security', {
      code: `S${securities.size + 1}`, name: String(r.security ?? m.security ?? r.isin).slice(0, 200), isin: has(r.isin) ? String(r.isin).trim().toUpperCase().slice(0, 12) : (has(m.isin) ? String(m.isin).trim().toUpperCase().slice(0, 12) : null),
      security_subtype_id: sub.id, security_type_id: sub.security_type_id,
      face_value: has(m.face_value) ? m.face_value : undefined, coupon_rate: interestBearing && has(m.coupon_rate) ? m.coupon_rate : undefined,
      coupon_frequency: interestBearing && has(m.coupon_frequency) ? Math.round(Number(m.coupon_frequency)) : undefined,
      day_count: interestBearing ? (mapDayCount(m.day_count) ?? undefined) : undefined, issue_date: m.issue_date ?? undefined, maturity_date: m.maturity_date ?? undefined,
    });
    const info = { id: row.id, name: row.name, family: sub.family, key };
    securities.set(key, info);
    return info;
  };
  for (const r of [...good('securities'), ...positions, ...txns, ...prices, ...(files.ref_holdings ?? [])]) await ensureSecurity(r);

  // ---- prices (before postings: an opening position is brought in at its market value when there is a price) ----
  const priceSeen = new Set();
  let priceCount = 0;
  for (const r of prices) {
    const s = await ensureSecurity(r);
    if (!s || !has(r.date) || !has(r.close)) continue;
    if (D(r.close).lt(0)) { issue('prices', r, 'rejected', 'A price cannot be negative'); continue; }
    const k = `${s.id}:${r.date}`;
    if (priceSeen.has(k)) { issue('prices', r, 'warning', 'A second price for the same security and date was ignored'); continue; }
    priceSeen.add(k);
    await ws.query("insert into price (security_id, date, close, source) values ($1, $2, $3, 'parallel_run')", [s.id, r.date, r.close]);
    priceCount += 1;
  }

  // ---- postings ----
  const types = new Map((await many(ws, 'select code, qty_effect, cash_effect, lot_action from txn_type')).map((t) => [t.code, t]));
  const perAccount = new Map();
  const add = (code, input, meta) => {
    if (!perAccount.has(code)) perAccount.set(code, []);
    perAccount.get(code).push({ input: { ...input, account_id: accounts.get(code), source: 'import', source_ref: `${meta.dataset}:${meta.row_no}` }, meta });
  };
  for (const r of positions) {
    const s = await ensureSecurity(r);
    const date = r.date ?? openingDate;
    if (!s || !date) { issue('positions', r, 'rejected', 'An opening position needs a security and an opening date'); continue; }
    if (!has(r.quantity) || D(r.quantity).isZero()) continue;
    const quantity = abs(r.quantity);
    let cost = has(r.cost) ? abs(r.cost) : has(r.unit_cost) ? D(r.unit_cost).abs().times(quantity).toDecimalPlaces(4).toString() : null;
    if (cost === null) { issue('positions', r, 'warning', 'No cost was given for this position: it is brought in at nil cost'); cost = '0'; }
    const acquired = has(r.acquired_date) && r.acquired_date <= date ? r.acquired_date : undefined;
    if (has(r.acquired_date) && r.acquired_date > date) issue('positions', r, 'warning', 'The acquisition date is after the opening date and was ignored');
    const px = await one(ws, 'select close from price where security_id = $1 and date <= $2 order by date desc, id desc limit 1', [s.id, date]);
    add(accountOf(r), { type: 'SEC_IN', security_id: s.id, trade_date: date, quantity, cost_override: cost, acquired_date: acquired,
      price: px ? px.close : D(cost).div(quantity).toDecimalPlaces(6).toString(), narration: 'Opening position' }, { dataset: 'positions', row_no: r.row_no, record: r });
  }
  for (const r of cash) {
    const date = r.date ?? openingDate;
    if (!date || !has(r.amount) || D(r.amount).isZero()) continue;
    add(accountOf(r), { type: D(r.amount).gt(0) ? 'DEPOSIT' : 'WITHDRAWAL', trade_date: date, gross_amount: abs(r.amount), narration: 'Opening cash' }, { dataset: 'cash', row_no: r.row_no, record: r });
  }
  for (const r of txns) {
    const code = mapTxnType(r.type, settings.type_map);
    const type = code ? types.get(code) : null;
    if (!type) { issue('transactions', r, 'rejected', `The transaction type "${String(r.type).slice(0, 60)}" is not recognised. Map it to a type in the run's settings and run again.`, { unmapped_type: String(r.type).slice(0, 60) }); continue; }
    const s = await ensureSecurity(r);
    const input = { type: code, trade_date: r.date, narration: has(r.narration) ? r.narration : undefined };
    if (has(r.settle_date) && r.settle_date >= r.date) input.settle_date = r.settle_date;
    if (s) input.security_id = s.id;
    if (type.qty_effect !== 0 || has(r.quantity)) input.quantity = abs(r.quantity) ?? undefined;
    if (has(r.price)) input.price = abs(r.price);
    if (has(r.amount)) input.gross_amount = abs(r.amount);
    if (type.cash_effect !== 0) {
      for (const k of ['brokerage', 'taxes', 'other_charges']) if (has(r[k]) && !D(r[k]).isZero()) input[k] = abs(r[k]);
      if (has(r.accrued_interest) && !D(r.accrued_interest).isZero() && s && ['debt', 'deposit', 'discounted'].includes(s.family)) input.accrued_interest = abs(r.accrued_interest);
      if (!has(r.amount) && !has(r.price) && has(r.net_amount)) input.net_amount = abs(r.net_amount);
    } else if (['CA_IN', 'SEC_IN', 'IPO_ALLOT'].includes(code)) {
      // Securities arriving without cash: the amount on the row, when there is one, is their cost (nil for a bonus).
      input.cost_override = has(r.amount) ? abs(r.amount) : (code === 'CA_IN' ? '0' : undefined);
      if (code === 'CA_IN') delete input.gross_amount;
      if (code !== 'IPO_ALLOT' && has(r.acquired_date) && r.acquired_date <= r.date) input.acquired_date = r.acquired_date;
    }
    add(accountOf(r), input, { dataset: 'transactions', row_no: r.row_no, record: r });
  }

  let posted = 0;
  const opensFirst = (a, b) => (a.input.trade_date < b.input.trade_date ? -1 : a.input.trade_date > b.input.trade_date ? 1
    : (types.get(b.input.type).qty_effect - types.get(a.input.type).qty_effect) || (a.meta.row_no - b.meta.row_no));
  for (const [code, list] of perAccount) {
    await ws.query('savepoint prw_account');
    try {
      await postTransactions(ws, list.map((x) => x.input), null);
      posted += list.length;
      await ws.query('release savepoint prw_account');
      continue;
    } catch {
      await ws.query('rollback to savepoint prw_account');
    }
    // Something in the batch was refused: post one at a time in date order so that only the rows at fault are left out.
    for (const x of [...list].sort(opensFirst)) {
      try {
        await postTransaction(ws, x.input, null);
        posted += 1;
      } catch (err) {
        const detail = err.details?.[0]?.message ? ` (${err.details[0].message})` : '';
        issue(x.meta.dataset, { ...x.meta.record, account: code }, 'rejected', `${err.message}${detail}`.replace(/^Row \d+: /, ''), {
          input: { type: x.input.type, trade_date: x.input.trade_date, security_id: x.input.security_id ?? null, quantity: x.input.quantity ?? null, gross_amount: x.input.gross_amount ?? null },
        });
      }
    }
  }

  // ---- interest accruals on bonds and deposits ----
  let accrued = null;
  const accountIds = [...accounts.values()];
  if (accountIds.length && firstDate && lastWanted && [...securities.values()].some((s) => ['debt', 'deposit'].includes(s.family))) {
    accrued = await accrueInterest(ws, accountIds, firstDate, lastWanted);
  }
  return {
    accounts, securities, resolveKey, issues, first_date: firstDate, last_date: lastWanted, opening_date: openingDate,
    counts: { accounts: accounts.size, securities: securities.size, transactions: posted, prices: priceCount, accrual_rows: accrued?.rows ?? 0, rejected: issues.filter((i) => i.severity === 'rejected').length },
  };
}
