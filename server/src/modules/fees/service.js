// Fee calculation, bill runs, posting, credit notes, accruals and fees due.
// The arithmetic is in calc.js; this file loads its inputs and stores its results.

import { insert, many, one, withTx } from '../../db.js';
import { badRequest, conflict, forbidden, HttpError, notFound, rule } from '../../http.js';
import { assertAccountsVisible, visibility } from '../../lib/access.js';
import { audit } from '../../lib/audit.js';
import { addDays, daysBetween, isDate, isLeapYear, today } from '../../lib/dates.js';
import { formatInr, D, Decimal, ZERO } from '../../lib/money.js';
import { getParam, mayDecideOn } from '../../lib/params.js';
import { formatDate } from '../reports/format.js';
import { ageingBucket } from '../clients/drawdowns.js';
import { benchmarkReturn } from '../securities/prices.js';
import { postTransaction, reverseTransaction } from '../transactions/service.js';
import { cashBalance, rebuildDaily } from '../valuation/service.js';
import {
  applySlabs, basisValues, COMPONENTS, entryLoad, exitLoad, financialYear, invoiceTotals, isChargeDate, familyManagementFees, managementFee, performanceFee, performancePeriodStart, taxOn, UNIT_BASE, unitValueSeries,
} from './calc.js';
import { excludedValues, holidaysBetween } from './exceptions.js';
import { loadTemplates, templatesInEffect } from './templates.js';

const s2 = (v) => D(v).toDecimalPlaces(2).toFixed(2);
const s4 = (v) => D(v).toDecimalPlaces(4).toFixed(4);
const sumOf = (rows, key) => rows.reduce((a, r) => a.plus(D(r[key])), ZERO);
const TXN_TYPE = { management: 'MGMT_FEE', performance: 'PERF_FEE', entry_load: 'ENTRY_LOAD', exit_load: 'EXIT_LOAD' };
const COMPONENT_LABEL = { management: 'Management fee', performance: 'Performance fee', entry_load: 'Entry load', exit_load: 'Exit load' };

/** Run fn with a transaction client: reuse `db` when it already is one, else open a transaction. */
const inTx = (db, fn) => (typeof db.release === 'function' ? fn(db) : withTx(fn));

function checkPeriod(from, to) {
  const details = [['from', from], ['to', to]].filter(([, v]) => !isDate(v)).map(([path]) => ({ path, message: 'Required date (YYYY-MM-DD)' }));
  if (details.length) throw badRequest('Give the period as a from and a to date', details);
  if (from > to) throw badRequest('The period must start on or before its end', [{ path: 'from', message: 'After to' }]);
  if (daysBetween(from, to) > 400) throw badRequest('A fee period can be at most 400 days', [{ path: 'to', message: 'Period too long' }]);
}

function checkComponents(components) {
  if (components !== undefined && components !== null && !Array.isArray(components)) throw badRequest('components must be a list', [{ path: 'components', message: `Use any of ${COMPONENTS.join(', ')}` }]);
  const list = components?.length ? [...new Set(components)] : [...COMPONENTS];
  const bad = list.filter((c) => !COMPONENTS.includes(c));
  if (bad.length) throw badRequest(`Unknown fee component: ${bad.slice(0, 5).map((c) => String(c).slice(0, 40)).join(', ')}`, [{ path: 'components', message: `Use any of ${COMPONENTS.join(', ')}` }]);
  return COMPONENTS.filter((c) => list.includes(c));
}

async function loadAccounts(db, accountIds) {
  return many(db, `
    select a.id, a.code, a.name, a.status, a.inception_date, a.closed_date, a.approval_status, a.distributor_id, a.distributor_share_pct,
      d.name as distributor_name, d.default_share_pct as distributor_default_pct, o.name as owner_name, o.family_group_id
    from account a join owner o on o.id = a.owner_id left join distributor d on d.id = a.distributor_id
    where a.id = any($1) order by a.code`, [accountIds]);
}

/** Daily values per account: Map(account_id -> [{ date, value, flow, expenses, cash }]) in date order. */
async function loadDaily(db, accountIds, from, to) {
  const rows = await many(db, `
    select account_id, date, net_value, payables, net_flow, expenses, cash, other_assets from account_value_daily
    where account_id = any($1) and date between $2 and $3 order by account_id, date`, [accountIds, from, to]);
  const out = new Map(accountIds.map((id) => [id, []]));
  // Fees are charged on the value before expenses payable, so accruing fees does not change the fee.
  for (const r of rows) out.get(r.account_id).push({ date: r.date, value: D(r.net_value).plus(D(r.payables)), flow: D(r.net_flow), expenses: D(r.expenses), cash: D(r.cash), cash_like: D(r.cash).plus(D(r.other_assets)) });
  return out;
}

/** Daily value by asset class per account: Map(account_id -> Map(date -> { asset_class_id: Decimal })). */
async function loadByAssetClass(db, accountIds, from, to) {
  const out = new Map(accountIds.map((id) => [id, new Map()]));
  const classes = await many(db, 'select id, code, name from asset_class');
  const cashClass = classes.find((c) => c.code === 'CASH')?.id ?? 0;
  if (!accountIds.length) return { byClass: out, names: {}, cashClass };
  const add = (accountId, date, classId, amount) => {
    const days = out.get(accountId);
    if (!days.has(date)) days.set(date, {});
    const day = days.get(date);
    day[classId] = (day[classId] ?? ZERO).plus(D(amount));
  };
  const positions = await many(db, `
    select p.account_id, p.date, st.asset_class_id, sum(p.market_value + p.accrued_income) as value
    from position_daily p join security s on s.id = p.security_id join security_type st on st.id = s.security_type_id
    where p.account_id = any($1) and p.date between $2 and $3 group by 1, 2, 3`, [accountIds, from, to]);
  for (const p of positions) add(p.account_id, p.date, p.asset_class_id, p.value);
  const cash = await many(db, 'select account_id, date, cash + other_assets as value from account_value_daily where account_id = any($1) and date between $2 and $3', [accountIds, from, to]);
  for (const c of cash) add(c.account_id, c.date, cashClass, c.value);
  return { byClass: out, names: Object.fromEntries(classes.map((c) => [c.id, c.name])), cashClass };
}

/** The high-water mark in force before a date, per account: Map(account_id -> { value_per_unit, fees_charged, fees_charged_per_unit, date }). */
async function loadHwm(db, accountIds, before) {
  const rows = await many(db, `
    select distinct on (account_id) account_id, date, value_per_unit, fees_charged, fees_charged_per_unit from high_water_mark
    where account_id = any($1) and date < $2 order by account_id, date desc, id desc`, [accountIds, before]);
  return new Map(rows.map((r) => [r.account_id, r]));
}

/** Whether a template charges a management fee at all. */
const chargesManagement = (template) => template.slabs.some((s) => s.component === 'management') || D(template.min_annual).gt(0) || D(template.fixed_annual).gt(0);

/** Key of the accounts whose bases are added up to find the slab: same family, same template. Null when the template does not aggregate. */
const familyKey = (account, template) => (template.aggregate_family && template.rate_level !== 'asset_class' && account.family_group_id ? `${account.family_group_id}:${template.id}` : null);

/**
 * The daily values the management fee of an account is charged on: the account's values less the cash the
 * template leaves out and the holdings excluded for the account (see basisValues in calc.js).
 */
function feeBasisRows(series, { template, classDays, excluded, cashClass }) {
  return basisValues(series.map((r) => ({ date: r.date, value: r.value, cash: r.cash_like, by_asset_class: classDays?.get(r.date) ?? {}, excluded: excluded?.get(r.date) ?? [] })),
    { excludeCash: !!template.basis_excludes_cash, cashClassId: cashClass });
}

/**
 * Management fee of every account in `work` that has one: Map(account_id -> managementFee result).
 * Accounts of one family on a template with aggregate_family are worked out together (familyManagementFees).
 */
async function managementFees(db, { work, wanted, daily, byClass, classNames, cashClass, opening, from, to }) {
  const out = new Map();
  const charged = wanted.includes('management') ? work.filter((w) => chargesManagement(w.template)) : [];
  if (!charged.length) return out;
  const ids = charged.map((w) => w.account.id);
  const holidays = await holidaysBetween(db, ids, from, to);
  const excluded = await excludedValues(db, ids, opening, to);
  const groups = new Map();
  for (const { account, template } of charged) {
    const rows = feeBasisRows((daily.get(account.id) ?? []).filter((r) => r.date >= opening), { template, classDays: byClass.get(account.id), excluded: excluded.get(account.id), cashClass });
    const input = {
      template, slabs: template.slabs.filter((s) => s.component === 'management'), period_from: from, period_to: to, inception_date: account.inception_date,
      closed_date: account.closed_date, values: rows, asset_classes: classNames, holidays: holidays.get(account.id) ?? [],
      account_share_pct: account.distributor_share_pct, distributor_default_pct: account.distributor_id ? account.distributor_default_pct : null,
    };
    const key = familyKey(account, template) ?? `account:${account.id}`;
    if (!groups.has(key)) groups.set(key, { family: familyKey(account, template) !== null, template, members: [] });
    groups.get(key).members.push({ account, input, holdings_left_out: (excluded.get(account.id)?.size ?? 0) > 0 });
  }
  for (const group of groups.values()) {
    const results = group.family ? familyManagementFees(group.members.map((m) => m.input)) : group.members.map((m) => managementFee(m.input));
    let outside = 0;
    if (group.family) {
      // Family accounts on the same template that this run does not cover: their assets are not in the combined basis.
      const others = (await many(db, `
        select a.id from account a join owner o on o.id = a.owner_id
        where o.family_group_id = $1 and a.status <> 'closed' and a.inception_date <= $3 and not (a.id = any($2))`,
      [group.members[0].account.family_group_id, work.map((w) => w.account.id), to])).map((r) => r.id);
      if (others.length) outside = [...(await templatesInEffect(db, others, to)).values()].filter((id) => id === group.template.id).length;
    }
    group.members.forEach((m, i) => {
      const res = results[i];
      const familyDetail = res.lines.find((l) => l.detail.family)?.detail.family;
      if (familyDetail) {
        res.notes.push(`The slab is found on the family's combined value of ${formatInr(familyDetail.basis)} across ${familyDetail.accounts} account${familyDetail.accounts === 1 ? '' : 's'} in this run`
          + `${outside ? `; ${outside} other account${outside === 1 ? '' : 's'} of the family on this template ${outside === 1 ? 'is' : 'are'} not in this run and not counted` : ''}`);
      }
      if (group.template.basis_excludes_cash && res.lines.length) res.notes.push('Cash, margin and application money are left out of the value the management fee is charged on');
      if (m.holdings_left_out && res.lines.length) res.notes.push('Holdings excluded for this account are left out of the value the management fee is charged on');
      out.set(m.account.id, res);
    });
  }
  return out;
}

/**
 * Work out the fees of a set of accounts for a period. Writes nothing to the fee tables; it only
 * refreshes the valuation cache (account_value_daily) for the dates it reads.
 *
 * @param args { accountIds, from, to, components? (default all) }
 * @returns { from, to, components, accounts: [...], totals: { accounts, billed, subtotal, tax, total, distributor_share }, warnings: [...] }
 *   each account: { account_id, account_code, account_name, fee_template_id, fee_template_name, charge_at, lines, subtotal, tax_rate_pct, tax, total,
 *     distributor_id, distributor_name, distributor_share, invoice_date, posting_dates, hwm, cash, notes, skipped }
 */
export async function calculateFees(db, { accountIds, from, to, components }) {
  checkPeriod(from, to);
  const wanted = checkComponents(components);
  return inTx(db, async (tx) => {
    const accounts = await loadAccounts(tx, accountIds ?? []);
    const ids = accounts.map((a) => a.id);
    const inEffect = await templatesInEffect(tx, ids, to);
    const templates = await loadTemplates(tx, [...new Set([...inEffect.values()].filter(Boolean))]);

    const results = [];
    const work = [];
    for (const account of accounts) {
      const template = templates.get(inEffect.get(account.id)) ?? null;
      const result = {
        account_id: account.id, account_code: account.code, account_name: account.name, owner_name: account.owner_name,
        fee_template_id: template?.id ?? null, fee_template_name: template?.name ?? null, charge_at: template?.charge_at ?? null,
        lines: [], subtotal: '0.00', tax_rate_pct: template ? D(template.tax_rate_pct).toString() : '0', tax: '0.00', total: '0.00',
        distributor_id: account.distributor_id, distributor_name: account.distributor_name, distributor_share: '0.00',
        invoice_date: to, posting_dates: {}, hwm: null, cash: null, notes: [], skipped: null,
      };
      results.push(result);
      if (!template) result.skipped = 'No fee template is assigned to this account';
      else if (template.approval_status !== 'approved') result.skipped = `Fee template "${template.name}" is waiting for approval`;
      else if (!template.active) result.skipped = `Fee template "${template.name}" is not active`;
      else if (template.valid_from > to) result.skipped = `Fee template "${template.name}" applies only from ${template.valid_from}`;
      else if (account.status === 'pending' || !account.inception_date) result.skipped = 'The account has not started yet';
      else if (account.inception_date > to) result.skipped = `The account starts on ${account.inception_date}, after this period`;
      else if (account.closed_date && account.closed_date < from) result.skipped = `The account was closed on ${account.closed_date}, before this period`;
      else work.push({ account, template, result });
    }

    // Refresh the daily values that will be read: the period (and its opening day) for everyone,
    // the whole life of the account where a performance fee needs the unit value since inception.
    const needsHistory = (w) => wanted.includes('performance') && w.template.performance_terms && w.template.slabs.some((s) => s.component === 'performance');
    const opening = addDays(from, -1);
    const shortIds = work.filter((w) => !needsHistory(w)).map((w) => w.account.id);
    const longWork = work.filter(needsHistory);
    if (shortIds.length) await rebuildDaily(tx, shortIds, opening, to);
    let earliest = opening;
    if (longWork.length) {
      earliest = longWork.reduce((min, w) => (w.account.inception_date < min ? w.account.inception_date : min), opening);
      await rebuildDaily(tx, longWork.map((w) => w.account.id), earliest, to);
    }
    const workIds = work.map((w) => w.account.id);
    const daily = await loadDaily(tx, workIds, earliest, to);
    const classIds = work.filter((w) => w.template.rate_level === 'asset_class').map((w) => w.account.id);
    const { byClass, names: classNames, cashClass } = await loadByAssetClass(tx, classIds, opening, to);
    const management = await managementFees(tx, { work, wanted, daily, byClass, classNames, cashClass, opening, from, to });
    const flows = new Map(workIds.map((id) => [id, []]));
    if (workIds.length && (wanted.includes('entry_load') || wanted.includes('exit_load'))) {
      for (const f of await many(tx, 'select account_id, date, amount from capital_flow where account_id = any($1) and date <= $2 order by date, id', [workIds, to])) flows.get(f.account_id).push(f);
    }
    const marks = await loadHwm(tx, workIds, from);

    for (const { account, template, result } of work) {
      const series = daily.get(account.id) ?? [];
      const shares = { account_share_pct: account.distributor_share_pct, distributor_default_pct: account.distributor_id ? account.distributor_default_pct : null };
      const slabsOf = (component) => template.slabs.filter((s) => s.component === component);
      const lines = [];
      const chargeFrom = account.inception_date > from ? account.inception_date : from;

      if (management.has(account.id)) {
        const res = management.get(account.id);
        lines.push(...res.lines);
        result.notes.push(...res.notes);
        if (res.lines.length) result.posting_dates.management = template.charge_at === 'begin' ? res.charge_from : res.charge_to;
      }
      if (wanted.includes('entry_load') && slabsOf('entry_load').length) {
        const deposits = flows.get(account.id).filter((f) => D(f.amount).gt(0)).map((f) => ({ date: f.date, amount: f.amount }));
        const res = entryLoad({ deposits, slabs: slabsOf('entry_load'), period_from: from, period_to: to, ...shares });
        lines.push(...res.lines);
        if (res.lines.length) result.posting_dates.entry_load = to;
      }
      if (wanted.includes('exit_load') && slabsOf('exit_load').length) {
        const all = flows.get(account.id);
        const res = exitLoad({
          contributions: all.filter((f) => D(f.amount).gt(0)).map((f) => ({ date: f.date, amount: f.amount })),
          withdrawals: all.filter((f) => D(f.amount).lt(0)).map((f) => ({ date: f.date, amount: D(f.amount).neg() })),
          slabs: slabsOf('exit_load'), period_from: from, period_to: to, ...shares,
        });
        lines.push(...res.lines);
        if (res.lines.length) result.posting_dates.exit_load = to;
      }
      if (wanted.includes('performance') && template.performance_terms && slabsOf('performance').length) {
        const terms = template.performance_terms;
        if (account.closed_date && account.closed_date < to) result.notes.push('No performance fee: the account closed before the period end');
        else if (!isChargeDate(to, terms.charge_frequency, account.inception_date)) {
          result.notes.push(`No performance fee: it is charged ${{ annual: 'at the financial year end', quarterly: 'at quarter ends', on_anniversary: 'on the anniversary of the account' }[terms.charge_frequency]}, and this period does not end on such a date`);
        } else if (from > performancePeriodStart(to, terms.charge_frequency) && account.inception_date < from) {
          // The run covers only the tail of the performance period (say the last quarter of a fee charged once a
          // year). Measuring the return and the hurdle over that tail would give a wrong fee, so none is charged here.
          const whole = performancePeriodStart(to, terms.charge_frequency);
          result.notes.push(`No performance fee: it is charged ${{ annual: 'once for the whole financial year', quarterly: 'for the whole quarter', on_anniversary: 'for the whole year to the anniversary' }[terms.charge_frequency]} (${whole} to ${to}), and this run starts on ${from}. Bill it in a run of its own for that period`);
        } else {
          const units = unitValueSeries(series.filter((r) => r.date >= account.inception_date), { beforeExpenses: terms.before_expenses });
          const at = (date) => units.find((u) => u.date === date);
          const close = at(to);
          const open = at(addDays(chargeFrom, -1));
          const pendingBase = sumOf(lines, 'amount');
          const mark = marks.get(account.id);
          // Fee already charged against a mark that never resets, per unit. A mark written before the per-unit
          // figure was stored has only the amount: divide it by the units held on the date of the mark.
          let chargedPerUnit = mark?.fees_charged_per_unit ?? null;
          if (mark && chargedPerUnit === null && D(mark.fees_charged).gt(0)) {
            const then = at(mark.date) ?? close;
            chargedPerUnit = then && then.value.gt(0) && then.unit_value.gt(0) ? D(mark.fees_charged).times(then.unit_value).div(then.value) : 0;
          }
          const res = performanceFee({
            terms, slabs: slabsOf('performance'), slab_mode: template.slab_mode, day_basis: template.day_basis, tax_rate_pct: template.tax_rate_pct,
            period_from: from, period_to: to, inception_date: account.inception_date,
            opening_unit_value: open ? open.unit_value : UNIT_BASE, closing_unit_value: close?.unit_value ?? 0, closing_value: close?.value ?? 0,
            hwm: mark ? { value_per_unit: mark.value_per_unit, fees_charged: mark.fees_charged, fees_charged_per_unit: chargedPerUnit ?? 0 } : { value_per_unit: UNIT_BASE, fees_charged: 0, fees_charged_per_unit: 0 },
            benchmark_return: terms.hurdle_type === 'benchmark' && terms.benchmark_id ? await benchmarkReturn(tx, terms.benchmark_id, addDays(chargeFrom, -1), to) : null,
            withdrawals: units.filter((u) => u.date >= chargeFrom && u.flow.lt(0)).map((u) => ({ date: u.date, amount: u.flow.neg(), unit_value: u.unit_value })),
            pending_deduction: pendingBase.plus(taxOn(pendingBase, template.tax_rate_pct)), ...shares,
          });
          lines.push(...res.lines);
          result.notes.push(...res.notes);
          result.hwm = { before: res.hwm_before, after: res.hwm_after, since: mark?.date ?? account.inception_date };
          if (res.lines.length) result.posting_dates.performance = to;
        }
      }

      lines.forEach((l, i) => { l.sort_order = i; });
      Object.assign(result, { lines }, invoiceTotals(lines, template.tax_rate_pct));
      const dates = Object.values(result.posting_dates);
      if (dates.length) result.invoice_date = dates.reduce((max, d) => (d > max ? d : max), dates[0]);
      const last = series.filter((r) => r.date <= result.invoice_date).pop();
      result.cash = last ? s4(last.cash) : null;
      if (!lines.length && !result.notes.length) result.notes.push('Nothing to charge for this period');
      if (last && D(result.total).gt(0) && last.cash.lt(D(result.total))) {
        result.notes.push(`Cash of ${s2(last.cash)} on ${last.date} does not cover the invoice of ${result.total}`);
        result.insufficient_cash = true;
      }
    }

    const billed = results.filter((r) => r.lines.length);
    const warnings = [
      ...results.filter((r) => r.skipped).map((r) => ({ kind: 'skipped', account_id: r.account_id, account_code: r.account_code, account_name: r.account_name, message: r.skipped })),
      ...results.filter((r) => r.insufficient_cash).map((r) => ({
        kind: 'insufficient_cash', account_id: r.account_id, account_code: r.account_code, account_name: r.account_name,
        message: `Cash ${formatInr(r.cash)} is less than the invoice total ${formatInr(r.total)}`,
      })),
    ];
    return {
      from, to, components: wanted, accounts: results,
      totals: {
        accounts: results.length, billed: billed.length, subtotal: s2(sumOf(billed, 'subtotal')), tax: s2(sumOf(billed, 'tax')),
        total: s2(sumOf(billed, 'total')), distributor_share: s2(sumOf(billed, 'distributor_share')),
      },
      warnings,
    };
  });
}

/** Next number of a series within a financial year: nextNumber(db, 'INV', '2025-06-30') -> 'INV/2025-26/0001'. */
export async function nextNumber(db, kind, date) {
  const fy = financialYear(date);
  const row = await one(db, `
    insert into fee_number_sequence (kind, financial_year, last_number) values ($1, $2, 1)
    on conflict (kind, financial_year) do update set last_number = fee_number_sequence.last_number + 1 returning last_number`, [kind, fy]);
  return `${kind}/${fy}/${String(row.last_number).padStart(4, '0')}`;
}

/** Posted invoices that already bill one of the given components for an overlapping period. */
async function overlaps(db, pairs, from, to, excludeRunId = null) {
  if (!pairs.length) return [];
  return many(db, `
    select distinct i.id, i.number, i.account_id, a.code as account_code, l.component, i.period_from, i.period_to
    from invoice i join invoice_line l on l.invoice_id = i.id join account a on a.id = i.account_id
      join unnest($1::bigint[], $2::text[]) as p(account_id, component) on p.account_id = i.account_id and p.component = l.component
    where i.status = 'posted' and i.period_from <= $4 and i.period_to >= $3 and ($5::bigint is null or i.fee_run_id <> $5)
    order by a.code, l.component`, [pairs.map((p) => p.account_id), pairs.map((p) => p.component), from, to, excludeRunId]);
}

function overlapError(found) {
  return rule(
    `${found.length === 1 ? 'An account has' : 'Some accounts have'} already been billed for an overlapping period: ${found.slice(0, 5).map((o) => `${o.account_code} ${COMPONENT_LABEL[o.component].toLowerCase()} in ${o.number} (${o.period_from} to ${o.period_to})`).join('; ')}${found.length > 5 ? ` and ${found.length - 5} more` : ''}`,
    found.map((o) => ({ path: `account.${o.account_id}.${o.component}`, message: `Already billed in ${o.number}` })),
  );
}

/**
 * Calculate and store a draft run: one draft invoice (with lines) per account that has something
 * to charge. Rejects (422) when an account was already billed, in a posted invoice, for the same
 * component over an overlapping period.
 * @param args { accountIds, from, to, components?, scope_kind?, scope_id?, scope_label? }
 * @returns the run as getFeeRun gives it
 */
export async function createFeeRun(db, args, user) {
  return inTx(db, async (tx) => {
    const calc = await calculateFees(tx, args);
    const billed = calc.accounts.filter((a) => a.lines.length);
    const pairs = billed.flatMap((a) => [...new Set(a.lines.map((l) => l.component))].map((component) => ({ account_id: a.account_id, component })));
    const found = await overlaps(tx, pairs, calc.from, calc.to);
    if (found.length) throw overlapError(found);
    if (!billed.length) {
      throw rule(calc.accounts.length ? 'There is nothing to bill for this period and coverage' : 'The coverage has no accounts',
        calc.warnings.slice(0, 20).map((w) => ({ path: `account.${w.account_id}`, message: `${w.account_code}: ${w.message}` })));
    }
    const run = await insert(tx, 'fee_run', {
      period_from: calc.from, period_to: calc.to, components: calc.components, scope_kind: args.scope_kind ?? 'firm', scope_id: args.scope_id ?? null,
      scope_label: args.scope_label ?? null, status: 'draft', account_count: billed.length, subtotal: calc.totals.subtotal, tax: calc.totals.tax,
      total: calc.totals.total, distributor_share: calc.totals.distributor_share, warnings: JSON.stringify(calc.warnings),
      created_by: user?.id ?? null, updated_by: user?.id ?? null,
    });
    for (const a of billed) {
      const invoice = await insert(tx, 'invoice', {
        fee_run_id: run.id, account_id: a.account_id, fee_template_id: a.fee_template_id, number: await nextNumber(tx, 'INV', a.invoice_date),
        period_from: calc.from, period_to: calc.to, invoice_date: a.invoice_date, status: 'draft', subtotal: a.subtotal, tax_rate_pct: a.tax_rate_pct,
        tax: a.tax, total: a.total, distributor_id: a.distributor_id, distributor_share: a.distributor_share,
        detail: JSON.stringify({ posting_dates: a.posting_dates, hwm: a.hwm, notes: a.notes, fee_template_name: a.fee_template_name, cash: a.cash }),
        created_by: user?.id ?? null, updated_by: user?.id ?? null,
      });
      for (const l of a.lines) {
        await insert(tx, 'invoice_line', {
          invoice_id: invoice.id, component: l.component, description: l.description, basis_amount: l.basis_amount, rate_pct: l.rate_pct, days: l.days,
          amount: l.amount, distributor_share: l.distributor_share, detail: JSON.stringify(l.detail), sort_order: l.sort_order,
          created_by: user?.id ?? null, updated_by: user?.id ?? null,
        });
      }
    }
    await insert(tx, 'job_run', {
      job: 'fee_run', business_date: calc.to, params: JSON.stringify({ fee_run_id: run.id, from: calc.from, to: calc.to, components: calc.components }),
      status: 'done', finished_at: new Date(), summary: JSON.stringify({ invoices: billed.length, total: calc.totals.total, warnings: calc.warnings.length }),
      created_by: user?.id ?? null, updated_by: user?.id ?? null,
    });
    await audit(tx, user, 'fee_run', run.id, 'create', null, run);
    return getFeeRun(tx, run.id);
  });
}

const INVOICE_SELECT = `
  select i.*, a.code as account_code, a.name as account_name, o.name as owner_name, d.name as distributor_name, t.name as fee_template_name,
    coalesce((select sum(c.total) from credit_note c where c.invoice_id = i.id), 0) as credited_total
  from invoice i join account a on a.id = i.account_id join owner o on o.id = a.owner_id
    left join distributor d on d.id = i.distributor_id left join fee_template t on t.id = i.fee_template_id`;

/**
 * 404 unless every account billed in the run is inside the user's coverage (a run is one record over several
 * accounts). A user without access rules, and system work without a user, sees every run.
 */
async function assertRunVisible(db, id, user) {
  const vis = await visibility(db, user);
  if (!vis.restricted) return;
  const accounts = (await many(db, 'select distinct account_id from invoice where fee_run_id = $1', [id])).map((r) => r.account_id);
  if (!accounts.length) throw notFound('Fee run');
  await assertAccountsVisible(db, user, accounts, 'Fee run');
}

/**
 * A run with its invoices (each with lines). Throws 404, also when `user` is given and the run bills an account
 * outside that user's coverage.
 */
export async function getFeeRun(db, id, user = null) {
  const run = await one(db, `
    select r.*, m.name as created_by_name, ap.name as approved_by_name, p.name as posted_by_name
    from fee_run r left join app_user m on m.id = r.created_by left join app_user ap on ap.id = r.approved_by left join app_user p on p.id = r.posted_by
    where r.id = $1`, [id]);
  if (!run) throw notFound('Fee run');
  await assertRunVisible(db, id, user);
  const invoices = await many(db, `${INVOICE_SELECT} where i.fee_run_id = $1 order by a.code, i.id`, [id]);
  const lines = await many(db, 'select l.* from invoice_line l join invoice i on i.id = l.invoice_id where i.fee_run_id = $1 order by l.invoice_id, l.sort_order, l.id', [id]);
  for (const inv of invoices) inv.lines = lines.filter((l) => l.invoice_id === inv.id);
  return { ...run, invoices };
}

/**
 * Runs, newest first. `accountIds` (null = no limit) keeps only the runs whose every billed account is in the list:
 * pass `accountFilter(await visibility(db, user))` for a user limited to some clients.
 */
export async function listFeeRuns(db, { status = null, page = 1, pageSize = 50, accountIds = null } = {}) {
  const where = `where ($1::text is null or r.status = $1) and ($2::bigint[] is null or (
    exists (select 1 from invoice i where i.fee_run_id = r.id)
    and not exists (select 1 from invoice i where i.fee_run_id = r.id and not (i.account_id = any($2::bigint[])))))`;
  const params = [typeof status === 'string' && status ? status : null, accountIds];
  const total = (await one(db, `select count(*)::int as n from fee_run r ${where}`, params)).n;
  const rows = await many(db, `
    select r.*, m.name as created_by_name from fee_run r left join app_user m on m.id = r.created_by
    ${where} order by r.id desc limit $3 offset $4`, [...params, pageSize, (page - 1) * pageSize]);
  return { rows, total, page, pageSize };
}

/** Lock the run for the rest of the transaction. 404 when it does not exist or bills an account outside the user's coverage. */
async function lockRun(db, id, user = null) {
  const run = await one(db, 'select * from fee_run where id = $1 for update', [id]);
  if (!run) throw notFound('Fee run');
  await assertRunVisible(db, id, user);
  return run;
}

/** draft -> approved. The user who created the run cannot approve it (403), whatever roles they hold. */
export async function approveFeeRun(db, id, user) {
  return inTx(db, async (tx) => {
    const run = await lockRun(tx, id, user);
    if (run.status !== 'draft') throw rule(`Only a draft run can be approved; this one is ${run.status}`);
    if (!(await mayDecideOn(tx, user, [run.created_by]))) throw forbidden('You cannot approve a fee run you created');
    await tx.query("update fee_run set status = 'approved', approved_by = $2, approved_at = now(), updated_by = $2, updated_at = now() where id = $1", [id, user?.id ?? null]);
    await tx.query("update invoice set status = 'approved', updated_at = now(), updated_by = $2 where fee_run_id = $1 and status = 'draft'", [id, user?.id ?? null]);
    await audit(tx, user, 'fee_run', id, 'approve', run, { status: 'approved' });
    return getFeeRun(tx, id);
  });
}

/** Rebuild the valuation cache from a date up to the last day it holds (at least `to`). */
async function refreshDaily(db, accountIds, from, to) {
  if (!accountIds.length) return;
  const last = await one(db, 'select max(date) as date from account_value_daily where account_id = any($1)', [accountIds]);
  const end = last?.date && last.date > to ? last.date : to;
  if (from <= end) await rebuildDaily(db, accountIds, from, end);
}

/**
 * approved -> posted. For every invoice: one transaction per component (MGMT_FEE, PERF_FEE,
 * ENTRY_LOAD, EXIT_LOAD) for the fee before tax, dated at the period end (period start for a
 * management fee billed in advance), and one FEE_TAX transaction for the tax; all with
 * source 'fee' and source_ref = the invoice id. Stores the transaction ids, writes the new
 * high-water marks and settles the accruals of the period.
 * An account without enough cash is still posted and listed in `warnings` (kind
 * 'insufficient_cash'), unless the parameter fees_block_on_insufficient_cash is true: then
 * nothing is posted and the call fails with 422.
 */
export async function postFeeRun(db, id, user) {
  return inTx(db, async (tx) => {
    const lockedRun = await lockRun(tx, id, user);
    if (lockedRun.status !== 'approved') throw rule(lockedRun.status === 'draft' ? 'The run has to be approved before it is posted' : `This run is already ${lockedRun.status}`);
    const run = await getFeeRun(tx, id);
    const invoices = run.invoices.filter((i) => i.status === 'approved');
    const pairs = invoices.flatMap((i) => [...new Set(i.lines.map((l) => l.component))].map((component) => ({ account_id: i.account_id, component })));
    const found = await overlaps(tx, pairs, run.period_from, run.period_to, id);
    if (found.length) throw overlapError(found);

    const short = [];
    for (const inv of invoices) {
      const [{ balance }] = await cashBalance(tx, [inv.account_id], inv.invoice_date);
      if (D(balance).lt(D(inv.total))) {
        short.push({ kind: 'insufficient_cash', account_id: inv.account_id, account_code: inv.account_code, account_name: inv.account_name, invoice_number: inv.number,
          message: `Cash ${formatInr(balance)} on ${inv.invoice_date} is less than the invoice total ${formatInr(inv.total)}` });
      }
    }
    if (short.length && await getParam(tx, 'fees_block_on_insufficient_cash', false)) {
      throw rule(`${short.length} account${short.length === 1 ? ' does' : 's do'} not hold enough cash for the invoice: ${short.slice(0, 8).map((w) => w.account_code).join(', ')}`,
        short.map((w) => ({ path: `account.${w.account_id}`, message: w.message })));
    }

    let firstDate = run.period_to;
    for (const inv of invoices) {
      const txnIds = [];
      const post = async (type, date, amount, what) => {
        if (D(amount).lte(0)) return null;
        if (date < firstDate) firstDate = date;
        try {
          const { txn } = await postTransaction(tx, {
            account_id: inv.account_id, type, trade_date: date, gross_amount: s2(amount), source: 'fee', source_ref: String(inv.id),
            narration: `${inv.number}: ${what} ${formatDate(inv.period_from)} to ${formatDate(inv.period_to)}`,
          }, user);
          txnIds.push(txn.id);
          return txn.id;
        } catch (err) {
          if (err instanceof HttpError) throw new HttpError(err.status === 400 ? 422 : err.status, err.code === 'validation' ? 'business_rule' : err.code, `${inv.number} (${inv.account_code}): ${err.message}`, err.details);
          throw err;
        }
      };
      const dates = inv.detail?.posting_dates ?? {};
      let managementTxn = null;
      for (const component of COMPONENTS) {
        const amount = sumOf(inv.lines.filter((l) => l.component === component), 'amount');
        const txnId = await post(TXN_TYPE[component], dates[component] ?? inv.invoice_date, amount, COMPONENT_LABEL[component].toLowerCase());
        if (component === 'management') managementTxn = txnId;
      }
      await post('FEE_TAX', inv.invoice_date, inv.tax, `GST at ${D(inv.tax_rate_pct).toString()}% on fees`);
      await tx.query("update invoice set status = 'posted', posted_txn_ids = $2, posted_at = now(), updated_at = now(), updated_by = $3 where id = $1", [inv.id, JSON.stringify(txnIds), user?.id ?? null]);
      const after = inv.detail?.hwm?.after;
      if (after && (after.moved || D(after.fees_charged).gt(0))) {
        await insert(tx, 'high_water_mark', {
          account_id: inv.account_id, date: inv.period_to, value_per_unit: after.value_per_unit, fees_charged: after.fees_charged, fees_charged_per_unit: after.fees_charged_per_unit ?? null, invoice_id: inv.id,
          note: after.moved ? `Reset after the performance fee in ${inv.number}` : `Performance fee charged in ${inv.number}`, created_by: user?.id ?? null, updated_by: user?.id ?? null,
        });
      }
      if (managementTxn) {
        await tx.query(`
          update income_accrual ia set settled_txn_id = $4, updated_at = now() from fee_accrual fa
          where fa.income_accrual_id = ia.id and fa.account_id = $1 and fa.component = 'management' and fa.date between $2 and $3 and ia.settled_txn_id is null`,
        [inv.account_id, inv.period_from, inv.period_to, managementTxn]);
      }
    }
    const warnings = [...(run.warnings ?? []).filter((w) => w.kind !== 'insufficient_cash'), ...short];
    await tx.query("update fee_run set status = 'posted', posted_by = $2, posted_at = now(), warnings = $3, updated_by = $2, updated_at = now() where id = $1", [id, user?.id ?? null, JSON.stringify(warnings)]);
    await refreshDaily(tx, invoices.map((i) => i.account_id), firstDate, run.period_to);
    await audit(tx, user, 'fee_run', id, 'post', { status: 'approved' }, { status: 'posted', invoices: invoices.length });
    return getFeeRun(tx, id);
  });
}

/** 422 when a posted run cannot be cancelled: it has credit notes, or a later performance fee stands on its high-water mark. */
export async function assertPostedRunCancellable(db, run) {
  const notes = await one(db, 'select count(*)::int as n from credit_note c join invoice i on i.id = c.invoice_id where i.fee_run_id = $1', [run.id]);
  if (notes.n) throw rule('This run has credit notes against its invoices and cannot be cancelled. Issue further credit notes instead');
  const later = await many(db, `
    select i.number, a.code from invoice i join account a on a.id = i.account_id join high_water_mark h on h.invoice_id = i.id
    where i.status = 'posted' and i.fee_run_id <> $1 and i.period_from > $2 and i.account_id = any($3) limit 5`,
  [run.id, run.period_to, run.invoices.filter((i) => i.detail?.hwm?.after?.moved).map((i) => i.account_id)]);
  if (later.length) throw rule(`A later performance fee depends on this run's high-water mark (${later.map((l) => `${l.code} in ${l.number}`).join(', ')}). Cancel the later run first`);
}

/**
 * Cancel a run. A draft or approved run is simply marked cancelled. A posted run has every
 * transaction it posted reversed (so the cash comes back), its high-water marks removed and its
 * accruals reopened. A posted run with credit notes cannot be cancelled.
 *
 * This function does the cancellation; it does not ask for a second approver. The route does: cancelling a posted
 * run goes through lib/secondApproval.js (kind `fee_run_cancel`, see actions.js) and reaches this function on
 * approval. `unpostedOnly` refuses a posted run (409), for callers that may only cancel a draft or approved one.
 */
export async function cancelFeeRun(db, id, { reason } = {}, user, { unpostedOnly = false } = {}) {
  return inTx(db, async (tx) => {
    const locked = await lockRun(tx, id, user);
    if (locked.status === 'cancelled') throw rule('This run is already cancelled');
    if (unpostedOnly && locked.status === 'posted') throw conflict('This run has been posted in the meantime. Cancelling a posted run needs a second approver: ask again.');
    const run = await getFeeRun(tx, id);
    const why = (typeof reason === 'string' ? reason.trim().slice(0, 1000) : '') || `Fee run ${id} cancelled`;
    if (run.status === 'posted') {
      await assertPostedRunCancellable(tx, run);
      let firstDate = run.period_to;
      for (const inv of run.invoices.filter((i) => i.status === 'posted')) {
        for (const txnId of inv.posted_txn_ids ?? []) {
          const { txn } = await reverseTransaction(tx, txnId, user, why);
          if (txn.trade_date < firstDate) firstDate = txn.trade_date;
        }
        await tx.query('update income_accrual set settled_txn_id = null, updated_at = now() where settled_txn_id = any($1)', [inv.posted_txn_ids ?? []]);
        await tx.query('delete from high_water_mark where invoice_id = $1', [inv.id]);
      }
      await refreshDaily(tx, run.invoices.map((i) => i.account_id), firstDate, run.period_to);
    }
    await tx.query("update invoice set status = 'cancelled', updated_at = now(), updated_by = $2 where fee_run_id = $1", [id, user?.id ?? null]);
    await tx.query("update fee_run set status = 'cancelled', cancelled_by = $2, cancelled_at = now(), cancel_reason = $3, updated_by = $2, updated_at = now() where id = $1", [id, user?.id ?? null, why]);
    await audit(tx, user, 'fee_run', id, 'cancel', { status: run.status }, { status: 'cancelled', reason: why });
    return getFeeRun(tx, id);
  });
}

// ---- invoices and credit notes ----

/** An invoice with lines, credit notes and the names needed to print it. Throws 404. */
export async function getInvoice(db, id) {
  const invoice = await one(db, `${INVOICE_SELECT} where i.id = $1`, [id]);
  if (!invoice) throw notFound('Invoice');
  invoice.lines = await many(db, 'select * from invoice_line where invoice_id = $1 order by sort_order, id', [id]);
  invoice.credit_notes = await many(db, 'select * from credit_note where invoice_id = $1 order by id', [id]);
  invoice.open_to_credit = invoice.status === 'posted' ? s4(D(invoice.subtotal).minus(D(invoice.credited))) : '0.0000';
  return invoice;
}

/**
 * Invoices of the given accounts. Filters: status, q (number, account code or name), from, to
 * (invoice date), account_id, fee_run_id, page, pageSize.
 */
export async function listInvoices(db, accountIds, { status = null, q = null, from = null, to = null, account_id = null, fee_run_id = null, page = 1, pageSize = 50 } = {}) {
  const where = `where i.account_id = any($1) and ($2::text is null or i.status = $2)
    and ($3::text is null or i.number ilike '%' || $3 || '%' or a.code ilike '%' || $3 || '%' or a.name ilike '%' || $3 || '%')
    and ($4::date is null or i.invoice_date >= $4) and ($5::date is null or i.invoice_date <= $5)
    and ($6::bigint is null or i.account_id = $6) and ($7::bigint is null or i.fee_run_id = $7)`;
  const params = [accountIds, status || null, q || null, from || null, to || null, account_id || null, fee_run_id || null];
  const summary = await one(db, `select count(*)::int as n, coalesce(sum(i.subtotal), 0) as subtotal, coalesce(sum(i.tax), 0) as tax, coalesce(sum(i.total), 0) as total
    from invoice i join account a on a.id = i.account_id ${where}`, params);
  const rows = await many(db, `${INVOICE_SELECT} ${where} order by i.invoice_date desc, i.id desc limit $8 offset $9`, [...params, pageSize, (page - 1) * pageSize]);
  return { rows, total: summary.n, page, pageSize, totals: { subtotal: s4(summary.subtotal), tax: s4(summary.tax), total: s4(summary.total) } };
}

/**
 * The checks of a credit note against an invoice row: 400 for a bad amount, reason or date, 422 when the invoice
 * is not posted or the amount is more than the fees still uncredited. Returns { credit, tax } as Decimals.
 */
export function checkCreditNote(invoice, { amount, reason, date } = {}) {
  const details = [];
  if (amount === undefined || amount === null || !/^\d+(\.\d+)?$/.test(String(amount).trim()) || D(amount).lte(0)) details.push({ path: 'amount', message: 'Give an amount above zero' });
  if (typeof reason !== 'string' || !reason.trim()) details.push({ path: 'reason', message: 'Say why the credit is given' });
  else if (reason.trim().length > 1000) details.push({ path: 'reason', message: 'At most 1000 characters' });
  if (amount !== undefined && amount !== null && String(amount).trim().length > 20) details.push({ path: 'amount', message: 'Too large' });
  if (date && !isDate(date)) details.push({ path: 'date', message: 'Must be a date (YYYY-MM-DD)' });
  if (details.length) throw badRequest('Some fields are not valid', details);
  if (invoice.status !== 'posted') throw rule('Only a posted invoice can be credited');
  const credit = D(amount).toDecimalPlaces(2);
  const open = D(invoice.subtotal).minus(D(invoice.credited));
  if (credit.gt(open)) throw rule(`The credit of ${formatInr(credit)} is more than the ${formatInr(open)} of fees still uncredited on this invoice`, [{ path: 'amount', message: `At most ${formatInr(open)}` }]);
  return { credit, tax: taxOn(credit, invoice.tax_rate_pct) };
}

/**
 * This function issues the note; it does not ask for a second approver. The route does, through
 * lib/secondApproval.js (kind `fee_credit_note`, see actions.js), and reaches this function on approval.
 *
 * Credit part of a posted invoice: posts a FEE_CREDIT transaction for `amount` (fee before tax)
 * plus the tax in proportion (amount x the invoice's tax rate), and records the credit note.
 * @param input { amount, reason, date? } date defaults to the firm's processing date, else today, and is never before the invoice date
 * @returns the credit_note row
 */
export async function issueCreditNote(db, invoiceId, { amount, reason, date } = {}, user) {
  return inTx(db, async (tx) => {
    const invoice = await one(tx, 'select i.*, a.code as account_code from invoice i join account a on a.id = i.account_id where i.id = $1 for update of i', [invoiceId]);
    if (!invoice) throw notFound('Invoice');
    const { credit, tax } = checkCreditNote(invoice, { amount, reason, date });
    const firm = await one(tx, 'select processing_date from firm where processing_date is not null order by id limit 1');
    let on = date || firm?.processing_date || today();
    if (on < invoice.invoice_date) on = invoice.invoice_date;
    const number = await nextNumber(tx, 'CN', on);
    const { txn } = await postTransaction(tx, {
      account_id: invoice.account_id, type: 'FEE_CREDIT', trade_date: on, gross_amount: s2(credit.plus(tax)), source: 'fee', source_ref: String(invoice.id),
      narration: `${number}: credit against ${invoice.number}. ${String(reason).trim()}`,
    }, user);
    const note = await insert(tx, 'credit_note', {
      invoice_id: invoice.id, number, date: on, amount: s2(credit), tax: s2(tax), total: s2(credit.plus(tax)), reason: String(reason).trim(), posted_txn_id: txn.id,
      created_by: user?.id ?? null, updated_by: user?.id ?? null,
    });
    await tx.query('update invoice set credited = credited + $2, updated_at = now(), updated_by = $3 where id = $1', [invoice.id, s2(credit), user?.id ?? null]);
    await refreshDaily(tx, [invoice.account_id], on, on);
    await audit(tx, user, 'credit_note', note.id, 'create', null, note);
    return note;
  });
}

export async function listCreditNotes(db, accountIds, { from = null, to = null, invoice_id = null } = {}) {
  return many(db, `
    select c.*, i.number as invoice_number, i.account_id, a.code as account_code, a.name as account_name
    from credit_note c join invoice i on i.id = c.invoice_id join account a on a.id = i.account_id
    where i.account_id = any($1) and ($2::date is null or c.date >= $2) and ($3::date is null or c.date <= $3) and ($4::bigint is null or c.invoice_id = $4)
    order by c.date desc, c.id desc`, [accountIds, from || null, to || null, invoice_id || null]);
}

// ---- accruals ----

/**
 * Daily management-fee accrual rows for from..to, replacing what was there (so it can be run again).
 * Each day accrues slabs(value that day) / days in the year, plus the fixed annual charge / days
 * in the year, for accounts whose template is billed in arrears. Minimum fees are not accrued.
 * When the parameter fees_accrual_in_valuation is on (default), each row is mirrored into
 * income_accrual (kind 'expense') so valuations show it under payables until the invoice is posted.
 * @returns { accounts, days, rows, total }
 */
export async function accrueFees(db, accountIds, from, to, user = null) {
  checkPeriod(from, to);
  return inTx(db, async (tx) => {
    const accounts = (await loadAccounts(tx, accountIds ?? [])).filter((a) => a.inception_date && a.status !== 'pending' && a.inception_date <= to && !(a.closed_date && a.closed_date < from));
    const ids = accounts.map((a) => a.id);
    const inEffect = await templatesInEffect(tx, ids, to);
    const templates = await loadTemplates(tx, [...new Set([...inEffect.values()].filter(Boolean))]);
    const work = accounts.map((account) => ({ account, template: templates.get(inEffect.get(account.id)) }))
      .filter((w) => w.template && w.template.approval_status === 'approved' && w.template.active && w.template.charge_at === 'end' && w.template.valid_from <= to);
    const workIds = work.map((w) => w.account.id);
    if (workIds.length) await rebuildDaily(tx, workIds, from, to);
    const daily = await loadDaily(tx, workIds, from, to);
    const { byClass, cashClass } = await loadByAssetClass(tx, work.filter((w) => w.template.rate_level === 'asset_class').map((w) => w.account.id), from, to);
    const holidays = await holidaysBetween(tx, workIds, from, to);
    const excluded = await excludedValues(tx, workIds, from, to);
    // The days each account accrues on (open, not in a fee holiday) with the value charged on, and the
    // combined value of each family whose template finds its slab on family assets.
    const basisDays = new Map();
    const familyDay = new Map();
    for (const { account, template } of work) {
      const off = holidays.get(account.id) ?? [];
      const rows = feeBasisRows(daily.get(account.id) ?? [], { template, classDays: byClass.get(account.id), excluded: excluded.get(account.id), cashClass })
        .filter((day) => !(day.date < account.inception_date || (account.closed_date && day.date > account.closed_date)) && !off.some((h) => day.date >= h.from && day.date <= h.to));
      basisDays.set(account.id, rows);
      const key = familyKey(account, template);
      if (key) for (const day of rows) familyDay.set(`${key}|${day.date}`, (familyDay.get(`${key}|${day.date}`) ?? ZERO).plus(Decimal.max(ZERO, day.value)));
    }

    const cols = { account: [], date: [], amount: [], template: [], basis: [] };
    let total = ZERO;
    for (const { account, template } of work) {
      const slabs = template.slabs.filter((s) => s.component === 'management');
      const generic = slabs.filter((s) => !s.asset_class_id);
      const key = familyKey(account, template);
      for (const day of basisDays.get(account.id)) {
        const yearDays = String(template.day_basis) === 'actual' && isLeapYear(Number(day.date.slice(0, 4))) ? 366 : 365;
        let annual = ZERO;
        if (template.rate_level === 'asset_class') {
          for (const [classId, value] of Object.entries(day.by_asset_class)) {
            const own = slabs.filter((s) => String(s.asset_class_id) === String(classId));
            annual = annual.plus(applySlabs(value, own.length ? own : generic, template.slab_mode).amount);
          }
        } else if (key) {
          // The fee on the family's combined value of the day, shared out by this account's part of it.
          const whole = familyDay.get(`${key}|${day.date}`);
          if (whole.gt(0) && day.value.gt(0)) annual = applySlabs(whole, generic, template.slab_mode).amount.times(day.value).div(whole);
        } else annual = applySlabs(day.value, generic, template.slab_mode).amount;
        if (D(template.max_annual ?? 0).gt(0)) annual = Decimal.min(annual, D(template.max_annual));
        const amount = annual.plus(D(template.fixed_annual)).div(yearDays).toDecimalPlaces(4);
        total = total.plus(amount);
        cols.account.push(account.id); cols.date.push(day.date); cols.amount.push(amount.toFixed(4)); cols.template.push(template.id); cols.basis.push(s4(day.value));
      }
    }
    // Days in the range that no longer accrue (template removed, account closed) are cleared.
    if (ids.length) {
      await tx.query(`
        delete from income_accrual ia using fee_accrual fa
        where fa.income_accrual_id = ia.id and ia.settled_txn_id is null and fa.account_id = any($1) and fa.component = 'management' and fa.date between $2 and $3
          and not exists (select 1 from unnest($4::bigint[], $5::date[]) as k(account_id, date) where k.account_id = fa.account_id and k.date = fa.date)`,
      [ids, from, to, cols.account, cols.date]);
      await tx.query(`
        delete from fee_accrual fa where fa.account_id = any($1) and fa.component = 'management' and fa.date between $2 and $3
          and not exists (select 1 from unnest($4::bigint[], $5::date[]) as k(account_id, date) where k.account_id = fa.account_id and k.date = fa.date)`,
      [ids, from, to, cols.account, cols.date]);
    }
    if (cols.account.length) {
      await tx.query(`
        insert into fee_accrual (account_id, date, component, amount, fee_template_id, basis_amount, created_by, updated_by)
        select a, d, 'management', m, t, b, $6, $6 from unnest($1::bigint[], $2::date[], $3::numeric[], $4::bigint[], $5::numeric[]) as u(a, d, m, t, b)
        on conflict (account_id, date, component) do update
          set amount = excluded.amount, fee_template_id = excluded.fee_template_id, basis_amount = excluded.basis_amount, updated_by = excluded.updated_by, updated_at = now()`,
      [cols.account, cols.date, cols.amount, cols.template, cols.basis, user?.id ?? null]);
      if (await getParam(tx, 'fees_accrual_in_valuation', true)) {
        await tx.query(`
          update income_accrual ia set amount = fa.amount, updated_at = now() from fee_accrual fa
          where fa.income_accrual_id = ia.id and ia.settled_txn_id is null and fa.account_id = any($1) and fa.component = 'management' and fa.date between $2 and $3`, [workIds, from, to]);
        // New mirror rows, except for days a posted invoice already covers. A day that already has
        // an expense accrual from elsewhere is left alone (one expense row per account and day).
        await tx.query(`
          with added as (
            insert into income_accrual (account_id, security_id, date, kind, amount, created_by, updated_by)
            select fa.account_id, null, fa.date, 'expense', fa.amount, $4, $4 from fee_accrual fa
            where fa.account_id = any($1) and fa.component = 'management' and fa.date between $2 and $3 and fa.income_accrual_id is null and fa.amount <> 0
              and not exists (select 1 from invoice i join invoice_line l on l.invoice_id = i.id
                              where i.account_id = fa.account_id and i.status = 'posted' and l.component = 'management' and fa.date between i.period_from and i.period_to)
            on conflict do nothing returning id, account_id, date)
          update fee_accrual fa set income_accrual_id = added.id from added
          where fa.account_id = added.account_id and fa.date = added.date and fa.component = 'management'`, [workIds, from, to, user?.id ?? null]);
      }
    }
    const summary = { accounts: work.length, days: daysBetween(from, to) + 1, rows: cols.account.length, total: s4(total) };
    const job = await insert(tx, 'job_run', {
      job: 'fee_accrual', business_date: to, params: JSON.stringify({ from, to, accounts: ids.length }), status: 'done', finished_at: new Date(),
      summary: JSON.stringify(summary), created_by: user?.id ?? null, updated_by: user?.id ?? null,
    });
    await audit(tx, user, 'fee_accrual', job.id, 'accrue', null, { from, to, account_ids: ids.slice(0, 500), ...summary });
    return summary;
  });
}

const UNBILLED = `not exists (select 1 from invoice i join invoice_line l on l.invoice_id = i.id
  where i.account_id = fa.account_id and i.status = 'posted' and l.component = fa.component and fa.date between i.period_from and i.period_to)`;

/**
 * Fees accrued and not yet billed in a posted invoice, per account, up to a date.
 * @returns [{ account_id, account_code, account_name, fee_template_name, from, to, days, accrued }]
 */
export async function accruedFees(db, accountIds, asOf) {
  return many(db, `
    select fa.account_id, a.code as account_code, a.name as account_name, max(t.name) as fee_template_name,
      min(fa.date) as "from", max(fa.date) as "to", count(*)::int as days, sum(fa.amount) as accrued
    from fee_accrual fa join account a on a.id = fa.account_id left join fee_template t on t.id = fa.fee_template_id
    where fa.account_id = any($1) and fa.date <= $2 and ${UNBILLED}
    group by fa.account_id, a.code, a.name order by a.code`, [accountIds, asOf]);
}

/** Accrual rows (one per account and day) for a range, with a `billed` flag. */
export async function listAccruals(db, accountIds, from, to) {
  return many(db, `
    select fa.id, fa.account_id, a.code as account_code, a.name as account_name, fa.date, fa.component, fa.basis_amount, fa.amount, not (${UNBILLED}) as billed
    from fee_accrual fa join account a on a.id = fa.account_id
    where fa.account_id = any($1) and fa.date between $2 and $3 order by a.code, fa.date`, [accountIds, from, to]);
}

// ---- fees due ----

/**
 * Posted invoices not covered by cash. Posting an invoice takes the money from the account's
 * bank at once, so an invoice is "due" only as far as that left the account overdrawn: the
 * shortfall (cash below zero as of the date) is set against the account's posted invoices,
 * newest first. Aged by days from the day the invoice was posted.
 * @returns { as_of, rows: [{ invoice_id, number, account_id, account_code, account_name, invoice_date, posted_on, total, credited, due, days, bucket }], totals }
 */
export async function feesDue(db, asOf, accountIds = null) {
  if (!isDate(asOf)) throw badRequest('as_of must be a date (YYYY-MM-DD)', [{ path: 'as_of', message: 'Not a date' }]);
  const invoices = await many(db, `
    select i.id as invoice_id, i.number, i.account_id, a.code as account_code, a.name as account_name, i.invoice_date, i.posted_at::date::text as posted_on, i.total,
      coalesce((select sum(c.total) from credit_note c where c.invoice_id = i.id and c.date <= $1), 0) as credited
    from invoice i join account a on a.id = i.account_id
    where i.status = 'posted' and i.invoice_date <= $1 and ($2::bigint[] is null or i.account_id = any($2))
    order by i.account_id, i.invoice_date desc, i.id desc`, [asOf, accountIds]);
  const ids = [...new Set(invoices.map((i) => i.account_id))];
  const cash = new Map((ids.length ? await cashBalance(db, ids, asOf) : []).map((c) => [c.account_id, D(c.balance)]));
  const shortfall = new Map(ids.map((id) => [id, Decimal.max(ZERO, (cash.get(id) ?? ZERO).neg())]));
  const totals = { '0-30': ZERO, '31-60': ZERO, '61-90': ZERO, '90+': ZERO, total: ZERO };
  const rows = [];
  for (const inv of invoices) {
    const left = shortfall.get(inv.account_id);
    const open = Decimal.max(ZERO, D(inv.total).minus(D(inv.credited)));
    const due = Decimal.min(left, open);
    if (due.lte(0)) continue;
    shortfall.set(inv.account_id, left.minus(due));
    const days = Math.max(0, daysBetween(inv.posted_on > asOf ? asOf : inv.posted_on, asOf));
    const bucket = ageingBucket(days);
    totals[bucket] = totals[bucket].plus(due);
    totals.total = totals.total.plus(due);
    rows.push({ ...inv, total: s4(inv.total), credited: s4(inv.credited), due: s4(due), days, bucket, cash: s4(cash.get(inv.account_id) ?? 0) });
  }
  rows.sort((a, b) => b.days - a.days || a.account_code.localeCompare(b.account_code));
  return { as_of: asOf, rows, totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, s4(v)])) };
}

// ---- distributor shares ----

/**
 * Distributor share of posted invoices dated from..to, by distributor. Credit notes reduce the
 * share in proportion to the fee credited.
 * @returns { from, to, rows: [{ distributor_id, distributor_code, distributor_name, invoices, accounts, fees, credited, share }], invoices: [...], totals }
 */
export async function distributorShares(db, from, to, accountIds = null) {
  checkRange(from, to);
  const invoices = await many(db, `
    select i.id as invoice_id, i.number, i.invoice_date, i.account_id, a.code as account_code, a.name as account_name, i.distributor_id,
      d.code as distributor_code, d.name as distributor_name, i.subtotal as fees, i.credited,
      case when i.subtotal > 0 then round(i.distributor_share * (i.subtotal - i.credited) / i.subtotal, 2) else 0 end as share
    from invoice i join account a on a.id = i.account_id join distributor d on d.id = i.distributor_id
    where i.status = 'posted' and i.invoice_date between $1 and $2 and i.distributor_share > 0 and ($3::bigint[] is null or i.account_id = any($3))
    order by d.name, i.invoice_date, i.id`, [from, to, accountIds]);
  const groups = new Map();
  for (const inv of invoices) {
    if (!groups.has(inv.distributor_id)) groups.set(inv.distributor_id, { distributor_id: inv.distributor_id, distributor_code: inv.distributor_code, distributor_name: inv.distributor_name, invoices: 0, accounts: new Set(), fees: ZERO, credited: ZERO, share: ZERO });
    const g = groups.get(inv.distributor_id);
    g.invoices += 1;
    g.accounts.add(inv.account_id);
    for (const k of ['fees', 'credited', 'share']) g[k] = g[k].plus(D(inv[k]));
  }
  const rows = [...groups.values()].map((g) => ({ ...g, accounts: g.accounts.size, fees: s4(g.fees), credited: s4(g.credited), share: s4(g.share) }));
  return { from, to, rows, invoices, totals: { fees: s4(sumOf(rows, 'fees')), credited: s4(sumOf(rows, 'credited')), share: s4(sumOf(rows, 'share')) } };
}

function checkRange(from, to) {
  const details = [['from', from], ['to', to]].filter(([, v]) => !isDate(v)).map(([path]) => ({ path, message: 'Required date (YYYY-MM-DD)' }));
  if (details.length) throw badRequest('Give a from and a to date', details);
  if (from > to) throw badRequest('from must not be after to', [{ path: 'from', message: 'After to' }]);
}

/** What the account page shows: the template in effect, assignments, accrued fees, recent invoices and the high-water mark. */
export async function accountFeeSummary(db, accountId, asOf) {
  const account = await one(db, 'select id, code, name, fee_template_id, inception_date from account where id = $1', [accountId]);
  if (!account) throw notFound('Account');
  const templateId = (await templatesInEffect(db, [accountId], asOf)).get(accountId);
  const template = templateId ? await one(db, 'select id, name, valid_from, frequency, charge_at, valuation_basis, approval_status, active from fee_template where id = $1', [templateId]) : null;
  const assignments = await many(db, `
    select x.id, x.fee_template_id, t.name as fee_template_name, x.valid_from from account_fee_assignment x join fee_template t on t.id = x.fee_template_id
    where x.account_id = $1 order by x.valid_from desc, x.id desc`, [accountId]);
  const [accrued] = await accruedFees(db, [accountId], asOf);
  const invoices = await many(db, `${INVOICE_SELECT} where i.account_id = $1 and i.status <> 'cancelled' order by i.invoice_date desc, i.id desc limit 8`, [accountId]);
  const mark = await one(db, 'select date, value_per_unit, fees_charged, fees_charged_per_unit, note from high_water_mark where account_id = $1 order by date desc, id desc limit 1', [accountId]);
  return {
    as_of: asOf, account_id: accountId, template, assignments,
    accrued: accrued ? { amount: s4(accrued.accrued), from: accrued.from, to: accrued.to, days: accrued.days } : { amount: '0.0000', from: null, to: null, days: 0 },
    invoices, high_water_mark: mark,
  };
}

