// What each kind of corporate action needs on the form, and what it does in plain language.

import { formatDate, formatMoney } from '../../lib/format.js';

export const KINDS = [
  { value: 'dividend', label: 'Cash dividend' },
  { value: 'bonus', label: 'Bonus issue' },
  { value: 'split', label: 'Split or consolidation' },
  { value: 'merger', label: 'Merger' },
  { value: 'demerger', label: 'Demerger (spin-off)' },
  { value: 'rights', label: 'Rights entitlement' },
  { value: 'name_change', label: 'Name change' },
  { value: 'fund_dividend', label: 'Fund dividend' },
  { value: 'capital_reduction', label: 'Capital reduction' },
  { value: 'cost_reduction', label: 'Cost reduction' },
  { value: 'redemption', label: 'Redemption or maturity' },
  { value: 'coupon', label: 'Coupon' },
];

export const STATUSES = [
  { value: 'draft', label: 'Draft' },
  { value: 'approved', label: 'Approved' },
  { value: 'applied', label: 'Applied' },
  { value: 'reversed', label: 'Reversed' },
];

export const kindLabel = (kind) => KINDS.find((k) => k.value === kind)?.label || '';

const FRACTIONS = ['fraction_handling', 'fraction_rate'];
const RATIO = ['ratio_new', 'ratio_old'];

/** Fields shown for a kind, in form order. `security_id`, `kind` and `notes` are always shown. */
export const FIELDS_BY_KIND = {
  dividend: ['ex_date', 'record_date', 'payment_date', 'rate', 'rate_is_percent', 'tds_rate', 'tds_threshold', 'tds_rate_non_resident', 'taxable'],
  bonus: ['ex_date', 'record_date', 'effective_date', ...RATIO, ...FRACTIONS],
  split: ['ex_date', 'record_date', 'effective_date', 'ratio_old', 'ratio_new', ...FRACTIONS],
  merger: ['new_security_id', 'ex_date', 'record_date', 'effective_date', 'ratio_old', 'ratio_new', ...FRACTIONS],
  demerger: ['new_security_id', 'ex_date', 'record_date', 'effective_date', ...RATIO, 'cost_split_pct', ...FRACTIONS],
  rights: ['ex_date', 'record_date', ...RATIO],
  name_change: ['effective_date', 'new_name', 'new_code', 'new_isin'],
  fund_dividend: ['ex_date', 'record_date', 'payment_date', 'rate', 'payout_option', 'reinvest_price', 'tds_rate', 'tds_threshold', 'tds_rate_non_resident', 'taxable'],
  capital_reduction: ['ex_date', 'record_date', 'effective_date', 'payment_date', 'rate', 'rate_is_percent'],
  cost_reduction: ['ex_date', 'record_date', 'effective_date', 'payment_date', 'rate', 'rate_is_percent'],
  redemption: ['ex_date', 'record_date', 'payment_date', 'rate', 'rate_is_percent', 'redemption_pct', 'include_accrued'],
  coupon: ['ex_date', 'record_date', 'payment_date', 'rate', 'rate_is_percent', 'tds_rate', 'tds_threshold', 'tds_rate_non_resident'],
};

/** Every column the form can send; those not shown for the chosen kind are sent as null so a change of kind leaves nothing behind. */
export const SERVER_FIELDS = ['ex_date', 'record_date', 'effective_date', 'payment_date', 'ratio_old', 'ratio_new', 'rate', 'rate_is_percent', 'new_security_id',
  'cost_split_pct', 'taxable', 'tds_rate', 'tds_threshold', 'tds_rate_non_resident', 'fraction_handling', 'fraction_rate', 'payout_option', 'reinvest_price', 'redemption_pct', 'include_accrued'];

const RATIO_LABELS = {
  bonus: { ratio_new: 'Bonus shares', ratio_old: 'For every shares held' },
  rights: { ratio_new: 'Rights shares offered', ratio_old: 'For every shares held' },
  demerger: { ratio_new: 'New shares received', ratio_old: 'For every shares held' },
  split: { ratio_old: 'Old shares', ratio_new: 'Become new shares' },
  merger: { ratio_old: 'Old shares given up', ratio_new: 'New shares received' },
};
const RATE_LABELS = {
  dividend: 'Dividend per share', fund_dividend: 'Dividend per unit', capital_reduction: 'Cash returned per share', cost_reduction: 'Cash returned per share',
  redemption: 'Redemption price per unit', coupon: 'Coupon per unit',
};
const RATE_HELP = {
  redemption: 'Leave empty to redeem at the security\'s redemption or face value.',
  coupon: 'Leave empty to use the security\'s face value, coupon rate and frequency.',
};
const REQUIRED = {
  dividend: ['rate'], fund_dividend: ['rate'], capital_reduction: ['rate'], cost_reduction: ['rate'],
  bonus: RATIO, split: RATIO, rights: RATIO, merger: [...RATIO, 'new_security_id'], demerger: [...RATIO, 'new_security_id', 'cost_split_pct'],
  name_change: ['effective_date'],
};

const BASE = {
  ex_date: { label: 'Ex-date', type: 'date', help: 'Holders at the close of the day before are entitled.' },
  record_date: { label: 'Record date', type: 'date', help: 'Used when there is no ex-date.' },
  effective_date: { label: 'Effective date', type: 'date', help: 'The date the change is posted. Defaults to the ex-date.' },
  payment_date: { label: 'Payment date', type: 'date', help: 'The date the cash is received.' },
  ratio_old: { label: 'Ratio: held', type: 'decimal' },
  ratio_new: { label: 'Ratio: received', type: 'decimal' },
  rate: { label: 'Rate', type: 'decimal' },
  rate_is_percent: { label: 'The rate is a percent of face value', type: 'boolean' },
  new_security_id: { label: 'New security', type: 'security' },
  cost_split_pct: { label: 'Cost moved to the new security, percent', type: 'decimal', help: 'The share of each lot\'s cost that moves to the new shares.' },
  taxable: { label: 'Taxable in the holder\'s hands', type: 'boolean' },
  tds_rate: { label: 'Tax deducted at source, percent', type: 'decimal', help: 'Leave empty when no tax is deducted.' },
  tds_threshold: { label: 'No tax up to this amount per account', type: 'decimal', help: 'A resident account whose amount is at or below this is paid in full. Above it, tax is deducted on the whole amount.' },
  tds_rate_non_resident: { label: 'Tax for non-resident accounts, percent', type: 'decimal', help: 'Applies whatever the amount. Leave empty to treat every account alike.' },
  fraction_handling: { label: 'Fractions of a share', type: 'select', options: [{ value: 'drop', label: 'Dropped' }, { value: 'cash', label: 'Paid in cash' }] },
  fraction_rate: { label: 'Cash per whole share for fractions', type: 'decimal', when: (v) => v.fraction_handling === 'cash', required: true },
  payout_option: { label: 'Paid out or reinvested', type: 'select', placeholder: 'As the fund is set up',
    options: [{ value: 'payout', label: 'Paid out in cash' }, { value: 'reinvest', label: 'Reinvested in units' }] },
  reinvest_price: { label: 'Reinvestment NAV', type: 'decimal', when: (v) => v.payout_option !== 'payout', help: 'Needed when the dividend is reinvested.' },
  redemption_pct: { label: 'Percent of the holding redeemed', type: 'decimal', help: 'Leave empty to redeem all of it.' },
  include_accrued: { label: 'Pay the interest accrued and not yet received with it', type: 'boolean' },
  new_name: { label: 'New name', type: 'text' },
  new_code: { label: 'New code', type: 'text' },
  new_isin: { label: 'New ISIN', type: 'text' },
};

/** The fields to show for a kind given the values so far: [{ name, label, type, help, required, options, placeholder }]. */
export function fieldsFor(kind, values = {}) {
  return (FIELDS_BY_KIND[kind] || [])
    .map((name) => {
      const def = BASE[name];
      const label = RATIO_LABELS[kind]?.[name] || (name === 'rate' ? RATE_LABELS[kind] : null) || def.label;
      const help = name === 'rate' ? RATE_HELP[kind] : def.help;
      return { ...def, name, label, help, required: Boolean(def.required) || (REQUIRED[kind] || []).includes(name) };
    })
    .filter((f) => !f.when || f.when(values));
}

const has = (v) => v !== null && v !== undefined && v !== '';

/** '2.000000' -> '2', '2.50' -> '2.5'. Not for money. */
export function plainNumber(v) {
  if (!has(v)) return '';
  const s = String(v).trim();
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}

const isOne = (v) => plainNumber(v) === '1';
const count = (v, noun) => `${plainNumber(v)} ${noun}${isOne(v) ? '' : 's'}`;

function fractions(v) {
  if (v.fraction_handling === 'cash') {
    return has(v.fraction_rate) ? `Fractions of a share are paid in cash at ${formatMoney(v.fraction_rate)} a share.` : 'Fractions of a share are paid in cash.';
  }
  return 'Fractions of a share are dropped.';
}

function tax(v) {
  const parts = [];
  if (has(v.tds_rate) && plainNumber(v.tds_rate) !== '0') {
    const spared = has(v.tds_threshold) && plainNumber(v.tds_threshold) !== '0' ? ` from accounts receiving more than ${plainNumber(v.tds_threshold)}` : '';
    parts.push(` Tax of ${plainNumber(v.tds_rate)}% is deducted${spared} and posted as a separate transaction.`);
  }
  if (has(v.tds_rate_non_resident)) parts.push(` Non-resident accounts are taxed at ${plainNumber(v.tds_rate_non_resident)}%.`);
  return parts.join('');
}

function perUnit(v, unit) {
  return v.rate_is_percent ? `${plainNumber(v.rate)}% of face value a ${unit}` : `${formatMoney(v.rate)} a ${unit}`;
}

function paidOn(v) {
  return has(v.payment_date) ? `, paid on ${formatDate(v.payment_date)}` : '';
}

/**
 * What applying the action will do, in a sentence or two an operator can check against the announcement.
 * `names` may give { security, newSecurity } labels. Returns a prompt for what is missing when it cannot say yet.
 */
export function explain(v, names = {}) {
  const other = names.newSecurity || 'the new security';
  const ratio = has(v.ratio_old) && has(v.ratio_new);
  switch (v.kind) {
    case 'dividend':
      if (!has(v.rate)) return 'Enter the dividend per share to see what each holder receives.';
      return `Each holder receives ${perUnit(v, 'share')} on the shares held at the close of the day before the ex-date${paidOn(v)}. Holdings and cost are unchanged.${tax(v)}`;
    case 'bonus':
      if (!ratio) return 'Enter the ratio to see what each holder receives.';
      return `Each holder receives ${count(v.ratio_new, 'bonus share')} for every ${plainNumber(v.ratio_old)} held. Cost of the original shares is unchanged; bonus shares come in at zero cost and keep the acquisition date of the shares they were issued on. ${fractions(v)}`;
    case 'split': {
      if (!ratio) return 'Enter the ratio to see what happens to each holding.';
      const consolidation = Number(v.ratio_new) < Number(v.ratio_old);
      return `Every ${count(v.ratio_old, 'share')} ${isOne(v.ratio_old) ? 'becomes' : 'become'} ${plainNumber(v.ratio_new)}. Each lot's quantity is ${consolidation ? 'reduced' : 'multiplied'} and its cost per share ${consolidation ? 'raised' : 'divided'} to match, so total cost and acquisition dates are unchanged.${consolidation ? ` ${fractions(v)}` : ''}`;
    }
    case 'merger':
      if (!ratio) return 'Enter the ratio and the new security to see what each holder receives.';
      return `Every ${count(v.ratio_old, 'share')} held ${isOne(v.ratio_old) ? 'is' : 'are'} exchanged for ${plainNumber(v.ratio_new)} of ${other}. The cost and acquisition date of each lot carry over to the new shares. ${fractions(v)}`;
    case 'demerger':
      if (!ratio) return 'Enter the ratio and the new security to see what each holder receives.';
      return `Holders keep their shares and receive ${count(v.ratio_new, 'share')} of ${other} for every ${plainNumber(v.ratio_old)} held. ${has(v.cost_split_pct) ? `${plainNumber(v.cost_split_pct)}% of the cost of each lot moves to the new shares; the rest stays with the original holding.` : 'Enter the percent of cost that moves to the new shares.'} Acquisition dates carry over. ${fractions(v)}`;
    case 'rights':
      if (!ratio) return 'Enter the ratio to see what each holder is entitled to.';
      return `Each holder may subscribe for ${count(v.ratio_new, 'share')} for every ${plainNumber(v.ratio_old)} held. Applying this records the entitlement only; enter the subscription as an IPO or rights application and allotment.`;
    case 'name_change': {
      const parts = [has(v.new_name) && `named ${v.new_name}`, has(v.new_code) && `given the code ${v.new_code}`, has(v.new_isin) && `given the ISIN ${String(v.new_isin).toUpperCase()}`].filter(Boolean);
      if (!parts.length) return 'Enter the new name, code or ISIN.';
      return `The security is ${parts.join(' and ')}. No transactions are posted and holdings are unchanged.`;
    }
    case 'fund_dividend':
      if (!has(v.rate)) return 'Enter the dividend per unit to see what each holder receives.';
      if (v.payout_option === 'reinvest') {
        return `The dividend of ${perUnit(v, 'unit')} is reinvested in new units${has(v.reinvest_price) ? ` at a NAV of ${formatMoney(v.reinvest_price, { decimals: 4 })}` : ''}. The new units cost what was reinvested; no cash is received.`;
      }
      if (v.payout_option === 'payout') return `Each holder receives ${perUnit(v, 'unit')} in cash${paidOn(v)}. Units and cost are unchanged.${tax(v)}`;
      return `Each holder receives ${perUnit(v, 'unit')}: in cash for a payout fund, or as new units at the reinvestment NAV for a reinvestment fund.${tax(v)}`;
    case 'capital_reduction':
    case 'cost_reduction':
      if (!has(v.rate)) return 'Enter the cash returned per share to see what happens to each holding.';
      return `Each holder receives ${perUnit(v, 'share')} in cash. The cash reduces the cost of each lot, never below zero; anything received above a lot's cost is a realized gain. Quantities and acquisition dates are unchanged.`;
    case 'redemption': {
      const how = has(v.redemption_pct) && plainNumber(v.redemption_pct) !== '100' ? `${plainNumber(v.redemption_pct)}% of each holding is` : 'The whole holding is';
      const price = has(v.rate) ? perUnit(v, 'unit') : 'the security\'s redemption or face value';
      return `${how} redeemed at ${price}. The lots redeemed are closed and the difference from their cost is a realized gain or loss.${v.include_accrued ? ' Interest accrued and not yet received is paid with it.' : ''}`;
    }
    case 'coupon':
      return `Each holder receives interest of ${has(v.rate) ? perUnit(v, 'unit') : 'face value × coupon rate ÷ payments a year on each unit held'}${paidOn(v)}. Interest accrued up to that date is settled.${tax(v)}`;
    default:
      return 'Choose a kind to see what will happen.';
  }
}

/** One short phrase for the list: the ratio or the rate. */
export function termsSummary(row) {
  if (has(row.ratio_old) && has(row.ratio_new)) {
    return ['split', 'merger'].includes(row.kind) ? `${plainNumber(row.ratio_old)} become ${plainNumber(row.ratio_new)}` : `${plainNumber(row.ratio_new)} for ${plainNumber(row.ratio_old)}`;
  }
  if (has(row.rate)) return row.rate_is_percent ? `${plainNumber(row.rate)}% of face value` : `${formatMoney(row.rate)} a unit`;
  if (row.kind === 'name_change') return row.payload?.name || row.payload?.code || '';
  return '';
}

/** Form values from a stored row (or blanks for a new one). */
export function valuesFromRow(row) {
  const v = { kind: row?.kind || '', security_id: row?.security_id ?? null, notes: row?.notes || '' };
  for (const name of SERVER_FIELDS) {
    const def = BASE[name];
    if (def.type === 'boolean') v[name] = row ? Boolean(row[name]) : name === 'taxable';
    else if (def.type === 'security') v[name] = row?.[name] ?? null;
    else if (def.type === 'decimal') v[name] = row && has(row[name]) ? plainNumber(row[name]) : '';
    else v[name] = row?.[name] ?? '';
  }
  if (!v.fraction_handling) v.fraction_handling = 'drop';
  v.new_name = row?.payload?.name || '';
  v.new_code = row?.payload?.code || '';
  v.new_isin = row?.payload?.isin || '';
  return v;
}

/** The request body: only what the chosen kind uses; everything else is cleared. */
export function payloadFromValues(v) {
  const shown = new Set(fieldsFor(v.kind, v).map((f) => f.name));
  const body = { security_id: v.security_id, kind: v.kind, notes: has(v.notes) ? v.notes : null };
  for (const name of SERVER_FIELDS) {
    const def = BASE[name];
    if (def.type === 'boolean') body[name] = shown.has(name) ? Boolean(v[name]) : name === 'taxable';
    else body[name] = shown.has(name) && has(v[name]) ? v[name] : null;
  }
  if (!body.fraction_handling) body.fraction_handling = 'drop';
  body.payload = v.kind === 'name_change'
    ? Object.fromEntries([['name', v.new_name], ['code', v.new_code], ['isin', v.new_isin]].filter(([, value]) => has(value)).map(([k, value]) => [k, String(value).trim()]))
    : {};
  return body;
}
