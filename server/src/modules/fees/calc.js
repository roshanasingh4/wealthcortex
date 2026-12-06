// Pure fee calculators. No database access: the service loads the inputs and stores the results.
// All amounts are Decimal inside and decimal strings in the results. Fee amounts are rounded to
// 2 decimals (paise), half up, line by line; tax is rounded once on the invoice subtotal.

import { addDays, addMonths, daysBetween, fyStart, isLeapYear, monthEnd } from '../../lib/dates.js';
import { D, Decimal, ZERO } from '../../lib/money.js';

export const COMPONENTS = ['management', 'performance', 'entry_load', 'exit_load'];
export const UNIT_BASE = 100;

const r2 = (v) => D(v).toDecimalPlaces(2);
const s2 = (v) => r2(v).toFixed(2);
const s4 = (v) => D(v).toDecimalPlaces(4).toFixed(4);
const s6 = (v) => D(v).toDecimalPlaces(6).toFixed(6);
const s10 = (v) => D(v).toDecimalPlaces(10).toFixed(10);
const maxDate = (a, b) => (a > b ? a : b);
const minDate = (a, b) => (a < b ? a : b);
const sortSlabs = (slabs) => [...slabs].sort((a, b) => D(a.from_value).cmp(D(b.from_value)));

/**
 * Fraction of a year covered by from..to (both included).
 * '365': days / 365. 'actual': days falling in a leap year / 366 plus the other days / 365.
 */
export function dayFraction(from, to, dayBasis = '365') {
  if (from > to) return ZERO;
  if (String(dayBasis) !== 'actual') return D(daysBetween(from, to) + 1).div(365);
  let fraction = ZERO;
  for (let year = Number(from.slice(0, 4)); year <= Number(to.slice(0, 4)); year += 1) {
    const start = maxDate(from, `${year}-01-01`);
    const end = minDate(to, `${year}-12-31`);
    fraction = fraction.plus(D(daysBetween(start, end) + 1).div(isLeapYear(year) ? 366 : 365));
  }
  return fraction;
}

/**
 * Apply slabs to a value.
 * stepped: each tranche of the value is charged at the rate of the slab it lies in.
 * flat: the whole value is charged at the rate of the slab the value falls in (from included, to excluded).
 * A slab without to_value is open ended.
 * @returns { amount: Decimal (value x rate, not pro-rated), tranches: [{ from_value, to_value, rate_pct, portion, amount, distributor_share_pct }] }
 */
export function applySlabs(value, slabs, mode = 'stepped') {
  const v = D(value);
  const tranches = [];
  if (v.lte(0)) return { amount: ZERO, tranches };
  const sorted = sortSlabs(slabs);
  if (mode === 'flat') {
    const slab = sorted.find((s) => v.gte(D(s.from_value)) && (s.to_value === null || s.to_value === undefined || v.lt(D(s.to_value))));
    if (slab) tranches.push({ slab, portion: v });
  } else {
    for (const slab of sorted) {
      const from = D(slab.from_value);
      const top = slab.to_value === null || slab.to_value === undefined ? v : Decimal.min(v, D(slab.to_value));
      if (top.gt(from)) tranches.push({ slab, portion: top.minus(from) });
    }
  }
  const out = tranches.map(({ slab, portion }) => ({
    from_value: D(slab.from_value).toString(),
    to_value: slab.to_value === null || slab.to_value === undefined ? null : D(slab.to_value).toString(),
    rate_pct: D(slab.rate_pct).toString(),
    portion,
    amount: portion.times(D(slab.rate_pct)).div(100),
    distributor_share_pct: slab.distributor_share_pct ?? null,
  }));
  return { amount: out.reduce((a, t) => a.plus(t.amount), ZERO), tranches: out };
}

/** The share percent that applies: the slab's own, else the account's, else the distributor's default, else 0. */
export function sharePct(slabShare, accountShare, distributorDefault) {
  for (const v of [slabShare, accountShare, distributorDefault]) if (v !== null && v !== undefined && v !== '') return D(v);
  return ZERO;
}

/** Distributor share of a fee amount, rounded to 2 decimals. */
export const distributorShare = (amount, slabShare, accountShare, distributorDefault) => r2(D(amount).times(sharePct(slabShare, accountShare, distributorDefault)).div(100));

/** GST (or any tax) on a subtotal, rounded to 2 decimals. */
export const taxOn = (subtotal, ratePct) => r2(D(subtotal).times(D(ratePct)).div(100));

/**
 * The value a management fee is charged on.
 * @param values [{ date, value }] one row per day; may include the day before `from` (the opening value)
 * @param basis  average_daily | period_end | period_start | average_month_end
 * @param from,to the days charged (already clipped to inception and closure)
 * @returns { basis: Decimal, points: [{ date, value }] } points are the values that went into it
 */
export function valuationBasis(values, basis, from, to) {
  const inWindow = values.filter((r) => r.date >= from && r.date <= to).sort((a, b) => (a.date < b.date ? -1 : 1));
  const mean = (rows) => (rows.length ? rows.reduce((a, r) => a.plus(D(r.value)), ZERO).div(rows.length) : ZERO);
  let points;
  switch (basis) {
    case 'period_end':
      points = inWindow.slice(-1);
      break;
    case 'period_start': {
      // Opening value: the close of the day before the period, or the first day's value for an
      // account that started inside the period (the day before has nothing in it).
      const opening = values.find((r) => r.date === addDays(from, -1));
      points = opening && D(opening.value).gt(0) ? [opening] : inWindow.slice(0, 1);
      break;
    }
    case 'average_month_end':
      points = inWindow.filter((r) => r.date === monthEnd(r.date) || r.date === to);
      break;
    case 'average_daily':
    default:
      points = inWindow;
  }
  return { basis: mean(points), points: points.map((p) => ({ date: p.date, value: s4(p.value) })) };
}

/**
 * The daily values a management fee is charged on, after what the template and the account leave out.
 * excludeCash: cash, margin and application money are taken off (a negative balance is added back, so the
 * basis is the investments alone). Each excluded holding is taken off at its value of the day, from the
 * portfolio value and from its asset class.
 * @param rows [{ date, value, cash (cash + margin + application money), by_asset_class, excluded: [{ asset_class_id, value }] }]
 * @returns [{ date, value: Decimal, by_asset_class, excluded_value: Decimal }]
 */
export function basisValues(rows, { excludeCash = false, cashClassId = null } = {}) {
  return rows.map((row) => {
    const byClass = { ...(row.by_asset_class ?? {}) };
    let value = D(row.value);
    let left = ZERO;
    const take = (classId, amount) => {
      value = value.minus(amount);
      left = left.plus(amount);
      if (classId !== null && classId !== undefined && byClass[classId] !== undefined) byClass[classId] = D(byClass[classId]).minus(amount);
    };
    if (excludeCash) take(cashClassId, D(row.cash ?? 0));
    for (const x of row.excluded ?? []) take(x.asset_class_id, D(x.value));
    return { date: row.date, value, by_asset_class: byClass, excluded_value: left };
  });
}

/** The days from..to (both included) less the fee holidays [{ from, to }]: ranges in date order. */
export function chargedSegments(from, to, holidays = []) {
  let segments = from > to ? [] : [{ from, to }];
  for (const h of holidays ?? []) {
    const next = [];
    for (const s of segments) {
      if (h.to < s.from || h.from > s.to) {
        next.push(s);
        continue;
      }
      if (h.from > s.from) next.push({ from: s.from, to: addDays(h.from, -1) });
      if (h.to < s.to) next.push({ from: addDays(h.to, 1), to: s.to });
    }
    segments = next;
  }
  return segments;
}

/**
 * When and on what a management fee is charged: the window from max(period start, inception) to
 * min(period end, closure), the days in it outside a fee holiday, their year fraction, and the rows the
 * basis is read from (an average of daily values leaves the holiday days out; the other bases are values
 * on fixed dates and stay as they are).
 */
function chargeTerms(input) {
  const { template, period_from, period_to } = input;
  const chargeFrom = input.inception_date ? maxDate(period_from, input.inception_date) : period_from;
  const chargeTo = input.closed_date ? minDate(period_to, input.closed_date) : period_to;
  const segments = chargedSegments(chargeFrom, chargeTo, input.holidays);
  const windowDays = chargeFrom > chargeTo ? 0 : daysBetween(chargeFrom, chargeTo) + 1;
  const days = segments.reduce((n, s) => n + daysBetween(s.from, s.to) + 1, 0);
  const fraction = segments.reduce((f, s) => f.plus(dayFraction(s.from, s.to, template.day_basis)), ZERO);
  const basisKind = template.charge_at === 'begin' ? 'period_start' : template.valuation_basis;
  const rows = (values) => (days < windowDays && basisKind === 'average_daily' ? values.filter((r) => segments.some((s) => r.date >= s.from && r.date <= s.to)) : values);
  return { chargeFrom, chargeTo, segments, windowDays, days, fraction, basisKind, rows };
}

/**
 * Management fees of the accounts of one family on one template whose slabs work on the family's
 * combined assets (template.aggregate_family, portfolio rate level).
 *
 *   B   = sum of the accounts' own bases (each on its own days charged; a negative basis counts as 0)
 *   A   = slabs(B), the fee for a year on the combined basis (stepped or flat as the template says)
 *   fee of account i = A x basis i / B x its own year fraction, rounded to 2 decimals
 * The rounded fees are made to add up to round(sum of the unrounded fees): the difference (a paisa or
 * two) goes on the account with the largest basis, the first of them when several are equal.
 * Minimum, maximum and fixed charge are then applied account by account, as without aggregation.
 *
 * @param inputs managementFee inputs, one per account, all on the same template
 * @returns one managementFee result per input, in the same order
 */
export function familyManagementFees(inputs) {
  const terms = inputs.map(chargeTerms);
  const bases = inputs.map((input, i) => {
    if (!terms[i].days) return ZERO;
    return Decimal.max(ZERO, valuationBasis(terms[i].rows(input.values), terms[i].basisKind, terms[i].chargeFrom, terms[i].chargeTo).basis);
  });
  const total = bases.reduce((a, b) => a.plus(b), ZERO);
  if (total.lte(0)) return inputs.map((input) => managementFee(input));
  const template = inputs[0].template;
  const generic = (inputs[0].slabs ?? []).filter((s) => s.asset_class_id === null || s.asset_class_id === undefined);
  const annual = applySlabs(total, generic, template.slab_mode).amount;
  const exact = bases.map((b, i) => annual.times(b.div(total)).times(terms[i].fraction));
  const difference = r2(exact.reduce((a, b) => a.plus(b), ZERO)).minus(exact.reduce((a, b) => a.plus(r2(b)), ZERO));
  let largest = 0;
  bases.forEach((b, i) => { if (b.gt(bases[largest])) largest = i; });
  const accounts = bases.filter((b) => b.gt(0)).length;
  return inputs.map((input, i) => managementFee({ ...input, family: { basis: total, accounts, rounding_adjustment: i === largest ? difference : ZERO } }));
}

/**
 * Management fee of one account for one period.
 *
 * fee = slabs(basis) x days / day basis, per portfolio or per asset class, then
 *   + top-up to the pro-rated minimum annual fee (compared with the slab fee only)
 *   + pro-rated fixed annual charge.
 * days run from max(period_from, inception_date) to min(period_to, closed_date), both included.
 * charge_at = 'begin' (advance) always uses the period-start basis.
 *
 * @param input {
 *   template: { valuation_basis, rate_level, charge_at, slab_mode, min_annual, fixed_annual, day_basis },
 *   slabs: management slabs [{ asset_class_id, from_value, to_value, rate_pct, distributor_share_pct }],
 *   period_from, period_to, inception_date, closed_date,
 *   values: [{ date, value, by_asset_class: { <asset_class_id>: value } }],
 *   asset_classes: { <id>: name } (labels for asset-class lines),
 *   account_share_pct, distributor_default_pct,
 *   holidays: [{ from, to }] fee holidays: days inside one are not charged (optional),
 *   family: { basis, accounts, rounding_adjustment } set by familyManagementFees (optional),
 * }
 * template.max_annual (optional) caps the fee from the slabs: a negative "Reduction to the maximum fee" line.
 * @returns { charge_from, charge_to, days, day_fraction, basis, lines, subtotal, distributor_share, notes }
 */
export function managementFee(input) {
  const { template } = input;
  const slabs = input.slabs ?? [];
  const notes = [];
  const { chargeFrom, chargeTo, windowDays, days, fraction, basisKind, rows } = chargeTerms(input);
  const empty = { charge_from: chargeFrom, charge_to: chargeTo, days: 0, day_fraction: '0', basis: '0.0000', lines: [], subtotal: '0.00', distributor_share: '0.00', notes };
  if (chargeFrom > chargeTo) {
    notes.push('The account was not open during this period');
    return empty;
  }
  const holidayDays = windowDays - days;
  if (!days) {
    notes.push('The whole period is a fee holiday: no management fee is charged');
    return empty;
  }
  if (holidayDays > 0) notes.push(`Fee holiday: ${holidayDays} of the ${windowDays} days are not charged`);
  const holidayNote = holidayDays > 0 ? ` (fee holiday: ${holidayDays} ${holidayDays === 1 ? 'day' : 'days'} not charged)` : '';
  const share = (slabShare) => sharePct(slabShare, input.account_share_pct, input.distributor_default_pct);
  const lines = [];
  let totalBasis = ZERO;
  let slabFee = ZERO;
  // Slabs on the family's combined basis: only for a template charged on the whole portfolio.
  const family = input.family && template.rate_level !== 'asset_class' && D(input.family.basis).gt(0) ? input.family : null;

  const addLine = (label, values, lineSlabs, assetClassId) => {
    const { basis, points } = valuationBasis(rows(values), basisKind, chargeFrom, chargeTo);
    let { amount: annual, tranches } = applySlabs(family ? family.basis : basis, lineSlabs, template.slab_mode);
    if (family) {
      // The fee on the combined basis, shared out by this account's part of it.
      const part = Decimal.max(ZERO, basis).div(D(family.basis));
      annual = annual.times(part);
      tranches = tranches.map((t) => ({ ...t, portion: t.portion.times(part), amount: t.amount.times(part) }));
    }
    totalBasis = totalBasis.plus(basis);
    if (basis.lte(0) || !tranches.length) return;
    const amount = r2(annual.times(fraction)).plus(D(family?.rounding_adjustment ?? 0));
    let lineShare = ZERO;
    const detailTranches = tranches.map((t) => {
      const fee = t.amount.times(fraction);
      const pct = share(t.distributor_share_pct);
      lineShare = lineShare.plus(fee.times(pct).div(100));
      return {
        from_value: t.from_value, to_value: t.to_value, rate_pct: t.rate_pct, portion: s4(t.portion),
        annual_fee: s4(t.amount), fee: s4(fee), distributor_share_pct: pct.toString(),
      };
    });
    slabFee = slabFee.plus(amount);
    lines.push({
      component: 'management',
      description: `${label}${holidayNote}`,
      basis_amount: s4(basis),
      rate_pct: s6(annual.div(basis).times(100)),
      days,
      amount: s2(amount),
      distributor_share: s2(lineShare),
      detail: {
        kind: 'slab_fee', valuation_basis: basisKind, slab_mode: template.slab_mode, asset_class_id: assetClassId ?? null,
        day_basis: String(template.day_basis), day_fraction: s10(fraction), annual_fee: s4(annual), tranches: detailTranches,
        basis_points: points.length > 12 ? { count: points.length, first: points[0], last: points[points.length - 1] } : points,
        formula: `${s4(annual)} a year x ${days} days / ${String(template.day_basis) === 'actual' ? 'actual days in the year' : '365'}`,
        ...(holidayDays > 0 ? { holiday_days: holidayDays, period_days: windowDays } : {}),
        ...(family ? { family: {
          basis: s4(family.basis), accounts: family.accounts ?? null, share_pct: s6(Decimal.max(ZERO, basis).div(D(family.basis)).times(100)),
          rounding_adjustment: s2(family.rounding_adjustment ?? 0),
        } } : {}),
      },
    });
  };

  const basisLabel = { average_daily: 'average daily value', period_end: 'period-end value', period_start: 'opening value', average_month_end: 'average month-end value' }[basisKind];
  if (template.rate_level === 'asset_class') {
    const classIds = new Set();
    for (const v of input.values) for (const id of Object.keys(v.by_asset_class ?? {})) classIds.add(String(id));
    const generic = slabs.filter((s) => s.asset_class_id === null || s.asset_class_id === undefined);
    for (const id of [...classIds].sort((a, b) => Number(a) - Number(b))) {
      const own = slabs.filter((s) => String(s.asset_class_id) === id);
      const series = input.values.map((v) => ({ date: v.date, value: v.by_asset_class?.[id] ?? 0 }));
      const name = input.asset_classes?.[id] ?? `Asset class ${id}`;
      addLine(`Management fee on ${basisLabel}: ${name}`, series, own.length ? own : generic, Number(id));
    }
  } else {
    addLine(`Management fee on ${basisLabel}`, input.values, slabs.filter((s) => s.asset_class_id === null || s.asset_class_id === undefined));
  }

  const minimum = r2(D(template.min_annual).times(fraction));
  if (minimum.gt(slabFee)) {
    const topUp = minimum.minus(slabFee);
    lines.push({
      component: 'management', description: 'Top-up to the minimum fee', basis_amount: s4(template.min_annual), rate_pct: null, days,
      amount: s2(topUp), distributor_share: s2(topUp.times(share(null)).div(100)),
      detail: { kind: 'minimum', min_annual: s4(template.min_annual), minimum_for_period: s2(minimum), slab_fee: s2(slabFee), day_fraction: s10(fraction),
        formula: `minimum ${s4(template.min_annual)} a year x ${days} days = ${s2(minimum)}, less the fee of ${s2(slabFee)}` },
    });
  }
  // Maximum fee: like the minimum it is pro-rated and compared with the fee from the slabs only.
  // Empty or zero means no cap. When it bites there is no top-up (the template keeps minimum <= maximum).
  const maximum = D(template.max_annual ?? 0).gt(0) ? r2(D(template.max_annual).times(fraction)) : null;
  if (maximum && slabFee.gt(maximum)) {
    const cut = slabFee.minus(maximum);
    const slabShare = lines.reduce((a, l) => a.plus(D(l.distributor_share)), ZERO);
    lines.push({
      component: 'management', description: 'Reduction to the maximum fee', basis_amount: s4(template.max_annual), rate_pct: null, days,
      amount: s2(cut.neg()), distributor_share: s2(slabShare.times(cut).div(slabFee).neg()),
      detail: { kind: 'cap', max_annual: s4(template.max_annual), maximum_for_period: s2(maximum), slab_fee: s2(slabFee), day_fraction: s10(fraction),
        formula: `maximum ${s4(template.max_annual)} a year x ${days} days = ${s2(maximum)}, against the fee of ${s2(slabFee)}` },
    });
  }
  const fixed = r2(D(template.fixed_annual).times(fraction));
  if (fixed.gt(0)) {
    lines.push({
      component: 'management', description: 'Fixed annual charge', basis_amount: s4(template.fixed_annual), rate_pct: null, days,
      amount: s2(fixed), distributor_share: s2(fixed.times(share(null)).div(100)),
      detail: { kind: 'fixed', fixed_annual: s4(template.fixed_annual), day_fraction: s10(fraction), formula: `${s4(template.fixed_annual)} a year x ${days} days` },
    });
  }
  return {
    charge_from: chargeFrom, charge_to: chargeTo, days, day_fraction: s10(fraction), basis: s4(totalBasis), lines,
    subtotal: s2(lines.reduce((a, l) => a.plus(D(l.amount)), ZERO)),
    distributor_share: s2(lines.reduce((a, l) => a.plus(D(l.distributor_share)), ZERO)),
    notes,
  };
}

/**
 * Time-weighted unit value of an account from its daily values.
 *
 * For each day: money coming in is taken to be there from the start of the day, money going out
 * leaves at the end of the day:
 *   flow >= 0:  return = value / (previous value + flow) - 1
 *   flow <  0:  return = (value - flow) / previous value - 1
 * With beforeExpenses the day's expenses are added back to the value (a gross-of-fees return).
 * unit value = previous unit value x (1 + return), starting at `base` (100) before the first day.
 *
 * @param rows [{ date, value, flow, expenses }] in date order, one per day from the first day of the account
 * @returns [{ date, value, flow, daily_return, unit_value }] (Decimals except date)
 */
export function unitValueSeries(rows, { beforeExpenses = false, base = UNIT_BASE } = {}) {
  let previous = ZERO;
  let unit = D(base);
  return rows.map((row) => {
    const flow = D(row.flow);
    const value = D(row.value);
    const gross = beforeExpenses ? value.plus(D(row.expenses)) : value;
    let ret = ZERO;
    if (flow.gte(0)) {
      const start = previous.plus(flow);
      if (start.gt(0)) ret = gross.div(start).minus(1);
    } else if (previous.gt(0)) ret = gross.minus(flow).div(previous).minus(1);
    unit = unit.times(ret.plus(1));
    previous = value;
    return { date: row.date, value, flow, daily_return: ret, unit_value: unit };
  });
}

/**
 * First day of the performance period that ends on the charge date `to`: 1 April of that financial year for
 * `annual`, the first day of the quarter for `quarterly`, the anniversary a year earlier for `on_anniversary`.
 * A performance fee measures the return and the hurdle over this whole period, so a run that starts later than
 * this (for an account that already existed) must not charge it.
 */
export function performancePeriodStart(to, chargeFrequency) {
  if (chargeFrequency === 'annual') return fyStart(to);
  if (chargeFrequency === 'quarterly') return `${addMonths(to, -2).slice(0, 8)}01`;
  return addMonths(addDays(to, 1), -12);
}

/** Whether `date` is a date on which a performance fee may be charged for an account. */
export function isChargeDate(date, chargeFrequency, inceptionDate) {
  if (date !== monthEnd(date) && chargeFrequency !== 'on_anniversary') return false;
  const month = Number(date.slice(5, 7));
  if (chargeFrequency === 'annual') return month === 3; // Indian financial year end
  if (chargeFrequency === 'quarterly') return month % 3 === 0;
  if (!inceptionDate) return false;
  // on_anniversary: the day before the same day of a later year
  for (let n = 1; n <= 100; n += 1) {
    const anniversary = addDays(addMonths(inceptionDate, 12 * n), -1);
    if (anniversary === date) return true;
    if (anniversary > date) return false;
  }
  return false;
}

/**
 * Performance fee of one account for one period, on the time-weighted unit value.
 *
 * Why unit values: deposits and withdrawals change the value of a portfolio without being profit.
 * The unit value (see unitValueSeries) moves only with investment return, and
 * units = value / unit value moves only with capital flows, so "value adjusted for flows" is
 * simply units x a unit-value level.
 *
 *   U        = closing value / closing unit value                 (units at the period end)
 *   HWM base = high-water mark per unit x U                        (if a high-water mark applies)
 *   hurdle base = opening unit value x (1 + hurdle for the period) x U
 *       fixed hurdle: hurdle for the period = annual rate x days / day basis
 *       benchmark:    the benchmark's return over the period
 *       none:         no hurdle base when a high-water mark applies, else the opening unit value
 *   threshold T = max(HWM, opening unit value x (1 + hurdle)) per unit
 *   excess per unit X = max(0, closing unit value - T)
 *   fee = slabs(X / T in percent) x T / 100 x U
 *       (with one open slab at rate r this is r x max(0, closing value - max(HWM base, hurdle base)))
 * catch_up: once the threshold is passed, the fee is taken on the whole gain above the larger of
 * the high-water mark and the opening unit value, not only on the part above the hurdle.
 * pending_deduction (management fee and tax charged at the same period end but not posted yet)
 * is taken off the closing value first unless the terms say before_expenses.
 *
 * High-water mark afterwards:
 *   hwm_reset 'on_charge': when a fee is charged the mark moves to the unit value after the fee
 *       (and its tax) has left the account; with before_expenses it moves to the closing unit value.
 *       No fee, no change, so a drawdown has to be recovered first.
 *   hwm_reset 'never': the mark stays where it is; the fee is the fee on the whole gain above it
 *       less the performance fee already charged against it. What was already charged is kept PER
 *       UNIT (fees_charged_per_unit), not as an amount, for the same reason the mark is per unit:
 *       a deposit adds units that come in at the level already charged (they owe nothing for a
 *       gain that was billed before they arrived) and a withdrawal takes its share of the fees
 *       paid with it. fee = max(0, fee per unit on the whole gain - fee per unit already charged) x U,
 *       and afterwards the per-unit figure is the larger of the two.
 *
 * Partial withdrawals (crystallize_proportionally): on the day of a withdrawal W the fee accrued
 * so far crystallizes on the units that leave: fee = slabs(X_d / T_d) x T_d / 100 x W / unit value_d,
 * with the hurdle pro-rated to that day. The period-end fee is on the remaining units only.
 * With hwm_reset 'never' the fee per unit already charged is taken off the crystallized fee too;
 * the units that leave take their fee with them, so a crystallized fee does not change the
 * per-unit figure of the units that stay.
 *
 * @param input {
 *   terms, slabs (performance slabs over excess return in percent), slab_mode, day_basis, tax_rate_pct,
 *   period_from, period_to, inception_date,
 *   opening_unit_value, closing_unit_value, closing_value,
 *   hwm: { value_per_unit, fees_charged_per_unit, fees_charged (running total, information only) } | null,
 *   benchmark_return: fraction | null,
 *   withdrawals: [{ date, amount (positive), unit_value }],
 *   pending_deduction, account_share_pct, distributor_default_pct,
 * }
 * @returns { lines, subtotal, distributor_share, hwm_before, hwm_after, detail, notes }
 */
export function performanceFee(input) {
  const { terms, period_from, period_to } = input;
  const slabs = input.slabs ?? [];
  const mode = input.slab_mode ?? 'stepped';
  const notes = [];
  const none = (note, detail = {}) => {
    if (note) notes.push(note);
    return { lines: [], subtotal: '0.00', distributor_share: '0.00', hwm_before: input.hwm ? s10(input.hwm.value_per_unit) : null, hwm_after: null, detail, notes };
  };
  if (!slabs.length) return none('The template has no performance fee slabs');
  if (input.inception_date && terms.first_charge_after_months > 0) {
    const firstCharge = addMonths(input.inception_date, terms.first_charge_after_months);
    if (period_to < addDays(firstCharge, -1)) return none(`No performance fee before ${firstCharge}: the first charge is ${terms.first_charge_after_months} months after the account started`, { first_charge_on: firstCharge });
  }
  const closingValue = D(input.closing_value);
  const openUnit = D(input.opening_unit_value);
  let closeUnit = D(input.closing_unit_value);
  if (closingValue.lte(0) || closeUnit.lte(0) || openUnit.lte(0)) return none('The account has no value at the period end');

  const pending = terms.before_expenses ? ZERO : D(input.pending_deduction);
  let endValue = closingValue;
  if (pending.gt(0)) {
    endValue = closingValue.minus(pending);
    closeUnit = closeUnit.times(endValue).div(closingValue);
  }
  // Fees pending on the same invoice can take up the whole closing value: nothing is left to charge on.
  const nothingLeft = endValue.lte(0);
  if (nothingLeft) closeUnit = ZERO;
  const units = nothingLeft ? ZERO : endValue.div(closeUnit);

  const useHwm = !!terms.high_water_mark;
  const hwm = useHwm ? D(input.hwm?.value_per_unit ?? UNIT_BASE) : null;
  const neverResets = useHwm && terms.hwm_reset === 'never';
  // Performance fee already charged against the mark, per unit (only when the mark never resets).
  const chargedPerUnit = neverResets ? Decimal.max(ZERO, D(input.hwm?.fees_charged_per_unit)) : ZERO;
  const chargedTotal = neverResets ? D(input.hwm?.fees_charged) : ZERO;
  const chargeFrom = input.inception_date ? maxDate(period_from, input.inception_date) : period_from;

  let hurdleMissing = false;
  const hurdleFactor = (date) => {
    if (terms.hurdle_type === 'fixed') return D(1).plus(D(terms.hurdle_rate_pct).div(100).times(dayFraction(chargeFrom, date, input.day_basis)));
    if (terms.hurdle_type === 'benchmark') {
      if (input.benchmark_return === null || input.benchmark_return === undefined) {
        hurdleMissing = true;
        return D(1);
      }
      // Inside the period (crystallization) the benchmark return is spread evenly over the days.
      const whole = daysBetween(chargeFrom, period_to) + 1;
      const part = daysBetween(chargeFrom, date) + 1;
      return D(1).plus(D(input.benchmark_return).times(part).div(whole));
    }
    return D(1);
  };
  const thresholdAt = (date) => {
    const hurdleUnit = terms.hurdle_type === 'none' && useHwm ? null : openUnit.times(hurdleFactor(date));
    const floor = useHwm ? Decimal.max(hwm, terms.hurdle_type === 'none' ? hwm : openUnit) : openUnit;
    const threshold = hurdleUnit === null ? hwm : (useHwm ? Decimal.max(hwm, hurdleUnit) : hurdleUnit);
    return { threshold, hurdleUnit, floor };
  };
  const share = (slabShare) => sharePct(slabShare, input.account_share_pct, input.distributor_default_pct);

  /** Fee on `feeUnits` units when the unit value is `unit` on `date`. */
  const feeAt = (date, unit, feeUnits) => {
    const { threshold, hurdleUnit, floor } = thresholdAt(date);
    if (unit.lte(threshold)) return { fee: ZERO, share: ZERO, threshold, hurdleUnit, excessPct: ZERO, tranches: [], base: threshold };
    const base = terms.catch_up ? floor : threshold;
    const excessPct = unit.minus(base).div(base).times(100);
    const { tranches } = applySlabs(excessPct, slabs, mode);
    let fee = ZERO;
    let shareAmount = ZERO;
    const detail = tranches.map((t) => {
      // t.amount is rate x excess-return points / 100, i.e. a percent of the base per unit
      const part = t.amount.div(100).times(base).times(feeUnits);
      fee = fee.plus(part);
      shareAmount = shareAmount.plus(part.times(share(t.distributor_share_pct)).div(100));
      return { from_value: t.from_value, to_value: t.to_value, rate_pct: t.rate_pct, excess_return_pct: s6(t.portion), fee: s4(part) };
    });
    return { fee, share: shareAmount, threshold, hurdleUnit, excessPct, tranches: detail, base };
  };

  const lines = [];
  let crystallized = ZERO;
  if (terms.partial_withdrawal === 'crystallize_proportionally') {
    for (const w of input.withdrawals ?? []) {
      if (w.date < chargeFrom || w.date > period_to || D(w.amount).lte(0) || D(w.unit_value).lte(0)) continue;
      const unit = D(w.unit_value);
      const leaving = D(w.amount).div(unit);
      const res = feeAt(w.date, unit, leaving);
      // Whatever was already charged on these units against a mark that never resets is not charged again.
      const covered = Decimal.min(res.fee, chargedPerUnit.times(leaving));
      const amount = r2(res.fee.minus(covered));
      if (amount.lte(0)) continue;
      if (covered.gt(0)) res.share = res.share.times(res.fee.minus(covered)).div(res.fee);
      crystallized = crystallized.plus(amount);
      lines.push({
        component: 'performance', description: `Performance fee crystallized on the withdrawal of ${w.date}`,
        basis_amount: s4(unit.minus(res.base).times(leaving)), rate_pct: s6(amount.div(unit.minus(res.base).times(leaving)).times(100)),
        days: daysBetween(chargeFrom, w.date) + 1, amount: s2(amount), distributor_share: s2(res.share),
        detail: {
          kind: 'crystallized', date: w.date, withdrawn: s4(w.amount), unit_value: s10(unit), units_withdrawn: s6(leaving),
          threshold_per_unit: s10(res.threshold), excess_return_pct: s6(res.excessPct), tranches: res.tranches,
          already_charged_against_mark: s2(covered),
          formula: neverResets
            ? '(fee accrued per unit on the withdrawal date - fee per unit already charged against the mark) x units withdrawn'
            : 'fee accrued per unit on the withdrawal date x units withdrawn',
        },
      });
    }
  }

  const end = feeAt(period_to, closeUnit, units);
  let fee = end.fee;
  let offset = ZERO;
  if (chargedPerUnit.gt(0)) {
    offset = Decimal.min(fee, chargedPerUnit.times(units));
    fee = fee.minus(offset);
  }
  const amount = r2(fee);
  const excessValue = Decimal.max(ZERO, closeUnit.minus(end.base)).times(units);
  const detail = {
    kind: 'performance', opening_unit_value: s10(openUnit), closing_unit_value: s10(closeUnit), closing_value: s4(closingValue),
    pending_deduction: s2(pending), value_charged_on: s4(endValue), units: s6(units),
    high_water_mark: useHwm ? s10(hwm) : null, hwm_base: useHwm ? s4(hwm.times(units)) : null,
    hurdle_type: terms.hurdle_type, hurdle_rate_pct: terms.hurdle_type === 'fixed' ? D(terms.hurdle_rate_pct).toString() : null,
    benchmark_return_pct: terms.hurdle_type === 'benchmark' && !hurdleMissing ? s6(D(input.benchmark_return).times(100)) : null,
    hurdle_per_unit: end.hurdleUnit ? s10(end.hurdleUnit) : null, hurdle_base: end.hurdleUnit ? s4(end.hurdleUnit.times(units)) : null,
    threshold_per_unit: s10(end.threshold), threshold_value: s4(end.threshold.times(units)),
    excess_return_pct: s6(end.excessPct), excess_value: s4(excessValue), catch_up: !!terms.catch_up, tranches: end.tranches,
    already_charged_against_mark: s2(offset), already_charged_per_unit: neverResets ? s10(chargedPerUnit) : null,
    formula: 'slab rate x max(0, value - max(high-water mark base, hurdle base)), all on the units held at the period end',
  };
  if (hurdleMissing) notes.push('The benchmark has no values for this period, so no hurdle was applied');
  if (amount.gt(0)) {
    lines.push({
      component: 'performance', description: 'Performance fee on the gain above the threshold',
      basis_amount: s4(excessValue), rate_pct: excessValue.gt(0) ? s6(amount.div(excessValue).times(100)) : null,
      days: daysBetween(chargeFrom, period_to) + 1, amount: s2(amount),
      distributor_share: s2(end.fee.gt(0) ? end.share.times(fee).div(end.fee) : ZERO), detail,
    });
  } else if (nothingLeft) {
    notes.push('No performance fee at the period end: the other fees on this invoice take up the whole closing value');
  } else if (!lines.length) {
    notes.push(closeUnit.lte(end.threshold)
      ? `No performance fee: the unit value ${closeUnit.toFixed(4)} is not above the threshold ${end.threshold.toFixed(4)}`
      : 'No performance fee: fees already charged against the high-water mark cover the gain');
  }

  const subtotal = lines.reduce((a, l) => a.plus(D(l.amount)), ZERO);
  let hwmAfter = null;
  if (useHwm) {
    if (terms.hwm_reset === 'never') {
      // Per unit: the level now charged on the units that stay. The total is a running figure for display.
      const perUnitAfter = amount.gt(0) ? Decimal.max(chargedPerUnit, end.fee.div(units)) : chargedPerUnit;
      hwmAfter = { value_per_unit: s10(hwm), fees_charged: s4(chargedTotal.plus(subtotal)), fees_charged_per_unit: s10(perUnitAfter), moved: false };
    } else if (amount.gt(0)) {
      const leaving = terms.before_expenses ? ZERO : amount.plus(taxOn(amount, input.tax_rate_pct ?? 0));
      const after = terms.before_expenses ? closeUnit : closeUnit.times(endValue.minus(leaving)).div(endValue);
      hwmAfter = { value_per_unit: s10(Decimal.max(hwm, after)), fees_charged: '0.0000', fees_charged_per_unit: '0.0000000000', moved: true };
    } else hwmAfter = { value_per_unit: s10(hwm), fees_charged: '0.0000', fees_charged_per_unit: '0.0000000000', moved: false };
  }
  return {
    lines, subtotal: s2(subtotal), distributor_share: s2(lines.reduce((a, l) => a.plus(D(l.distributor_share)), ZERO)),
    hwm_before: useHwm ? s10(hwm) : null, hwm_after: hwmAfter, detail, notes,
  };
}

/** The slab a value falls in (from included, to excluded), or null. */
export function slabFor(value, slabs) {
  const v = D(value);
  return sortSlabs(slabs).find((s) => v.gte(D(s.from_value)) && (s.to_value === null || s.to_value === undefined || v.lt(D(s.to_value)))) ?? null;
}

/**
 * Entry load: each deposit in the period x the rate of the slab its amount falls in.
 * @param input { deposits: [{ date, amount }], slabs, period_from, period_to, account_share_pct, distributor_default_pct }
 */
export function entryLoad(input) {
  const lines = [];
  for (const d of input.deposits ?? []) {
    if (d.date < input.period_from || d.date > input.period_to || D(d.amount).lte(0)) continue;
    const slab = slabFor(d.amount, input.slabs ?? []);
    if (!slab || D(slab.rate_pct).isZero()) continue;
    const amount = r2(D(d.amount).times(D(slab.rate_pct)).div(100));
    if (amount.lte(0)) continue;
    lines.push({
      component: 'entry_load', description: `Entry load on the deposit of ${d.date}`, basis_amount: s4(d.amount), rate_pct: s6(slab.rate_pct), days: null,
      amount: s2(amount), distributor_share: s2(distributorShare(amount, slab.distributor_share_pct, input.account_share_pct, input.distributor_default_pct)),
      detail: { kind: 'entry_load', date: d.date, deposit: s4(d.amount), formula: `${s4(d.amount)} x ${D(slab.rate_pct).toString()}%` },
    });
  }
  return finishLoad(lines);
}

/**
 * Exit load: withdrawals are matched to capital contributions first in, first out; each matched
 * part is charged at the rate of the slab its holding period (days from contribution to
 * withdrawal) falls in. Money withdrawn beyond everything contributed (gains) is treated as held
 * since the first contribution. Withdrawals before the period use up contributions but are not charged.
 * @param input { contributions: [{ date, amount }], withdrawals: [{ date, amount }], slabs (from/to in days), period_from, period_to, ... }
 */
export function exitLoad(input) {
  const queue = [...(input.contributions ?? [])].filter((c) => D(c.amount).gt(0)).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .map((c) => ({ date: c.date, left: D(c.amount) }));
  const first = queue[0]?.date ?? null;
  const withdrawals = [...(input.withdrawals ?? [])].filter((w) => D(w.amount).gt(0)).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const lines = [];
  for (const w of withdrawals) {
    if (w.date > input.period_to) break;
    let left = D(w.amount);
    const parts = [];
    for (const c of queue) {
      if (left.lte(0)) break;
      if (c.left.lte(0) || c.date > w.date) continue;
      const take = Decimal.min(left, c.left);
      c.left = c.left.minus(take);
      left = left.minus(take);
      parts.push({ contributed_on: c.date, amount: take });
    }
    if (left.gt(0)) parts.push({ contributed_on: first ?? w.date, amount: left, beyond_contributions: true });
    if (w.date < input.period_from) continue;
    let amount = ZERO;
    let share = ZERO;
    const detailParts = parts.map((p) => {
      const days = daysBetween(p.contributed_on, w.date);
      const slab = slabFor(days, input.slabs ?? []);
      const rate = slab ? D(slab.rate_pct) : ZERO;
      const load = p.amount.times(rate).div(100);
      amount = amount.plus(load);
      share = share.plus(load.times(sharePct(slab?.distributor_share_pct, input.account_share_pct, input.distributor_default_pct)).div(100));
      return { contributed_on: p.contributed_on, amount: s4(p.amount), days_held: days, rate_pct: rate.toString(), load: s4(load), beyond_contributions: !!p.beyond_contributions };
    });
    if (r2(amount).lte(0)) continue;
    lines.push({
      component: 'exit_load', description: `Exit load on the withdrawal of ${w.date}`, basis_amount: s4(w.amount),
      rate_pct: s6(amount.div(D(w.amount)).times(100)), days: null, amount: s2(amount), distributor_share: s2(share),
      detail: { kind: 'exit_load', date: w.date, withdrawn: s4(w.amount), parts: detailParts, formula: 'each part withdrawn x the rate for the days it was held, oldest money first' },
    });
  }
  return finishLoad(lines);
}

function finishLoad(lines) {
  return {
    lines,
    subtotal: s2(lines.reduce((a, l) => a.plus(D(l.amount)), ZERO)),
    distributor_share: s2(lines.reduce((a, l) => a.plus(D(l.distributor_share)), ZERO)),
  };
}

/** Subtotal, tax and total of a set of invoice lines. */
export function invoiceTotals(lines, taxRatePct) {
  const subtotal = lines.reduce((a, l) => a.plus(D(l.amount)), ZERO);
  const tax = taxOn(subtotal, taxRatePct);
  return {
    subtotal: s2(subtotal), tax: s2(tax), total: s2(subtotal.plus(tax)),
    distributor_share: s2(lines.reduce((a, l) => a.plus(D(l.distributor_share)), ZERO)),
  };
}

/** Indian financial year label of a date: '2025-03-31' -> '2024-25'. */
export function financialYear(date) {
  const y = Number(date.slice(0, 4));
  const start = date.slice(5) >= '04-01' ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen',
  'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const below100 = (n) => (n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? `-${ONES[n % 10]}` : ''}`);
const below1000 = (n) => [n >= 100 ? `${ONES[Math.floor(n / 100)]} hundred` : '', n % 100 ? below100(n % 100) : ''].filter(Boolean).join(' ');

/** A whole number in words with Indian grouping (thousand, lakh, crore). */
export function numberInWords(value) {
  let n = BigInt(D(value).toDecimalPlaces(0, Decimal.ROUND_DOWN).toFixed(0));
  if (n === 0n) return 'zero';
  const parts = [];
  const crore = n / 10000000n;
  n %= 10000000n;
  if (crore > 0n) parts.push(`${numberInWords(crore.toString())} crore`);
  const lakh = Number(n / 100000n);
  const thousand = Number((n % 100000n) / 1000n);
  const rest = Number(n % 1000n);
  if (lakh) parts.push(`${below100(lakh)} lakh`);
  if (thousand) parts.push(`${below100(thousand)} thousand`);
  if (rest) parts.push(below1000(rest));
  return parts.join(' ');
}

/** 'Rupees one lakh twenty-three thousand four hundred fifty-six and paise seventy-eight only'. */
export function amountInWords(value, { major = 'Rupees', minor = 'paise' } = {}) {
  const v = D(value).abs().toDecimalPlaces(2);
  const whole = v.floor();
  const fraction = v.minus(whole).times(100).toNumber();
  const words = `${major} ${numberInWords(whole)}${fraction ? ` and ${minor} ${below100(fraction)}` : ''} only`;
  return words;
}
