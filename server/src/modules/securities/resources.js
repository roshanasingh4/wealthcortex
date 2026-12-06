// Security master, classification, ratings, prices and benchmarks as CRUD resources.
import { insert, one } from '../../db.js';
import { badRequest, rule } from '../../http.js';
import { addDays, today } from '../../lib/dates.js';
import { D } from '../../lib/money.js';

const text = (name, label, extra = {}) => ({ name, label, type: 'text', ...extra });
const dec = (name, label, extra = {}) => ({ name, label, type: 'decimal', ...extra });
const date = (name, label, extra = {}) => ({ name, label, type: 'date', ...extra });
const ref = (name, label, resource, extra = {}) => ({ name, label, type: 'ref', resource, ...extra });
const opts = (...values) => values.map((v) => (Array.isArray(v) ? { value: v[0], label: v[1] } : { value: v, label: v }));
const code = text('code', 'Code', { required: true, unique: true });
const name = text('name', 'Name', { required: true });
const active = { name: 'active', label: 'Active', type: 'boolean', default: true };

export const FAMILIES = opts(
  ['equity', 'Equity'], ['fund', 'Fund'], ['debt', 'Debt'], ['deposit', 'Deposit'], ['discounted', 'Discounted paper'],
  ['future', 'Future'], ['option', 'Option'], ['cash', 'Cash'], ['other', 'Other'],
);

/** Collects field problems and throws one 400 with all of them. */
function checker() {
  const details = [];
  return {
    add: (path, message) => details.push({ path, message }),
    need: (row, path, message = 'Required') => {
      if (row[path] === null || row[path] === undefined || row[path] === '') details.push({ path, message });
    },
    done: (message = 'Some fields are not valid') => {
      if (details.length) throw badRequest(message, details);
    },
  };
}

const merged = (data, existing) => ({ ...(existing || {}), ...data });
const has = (v) => v !== null && v !== undefined && v !== '';
const positive = (v) => has(v) && D(v).gt(0);

/** The shape of an ISIN: a two-letter prefix, nine letters or digits, and a check digit. */
export const ISIN_SHAPE = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
export const LISTING_STATUSES = opts(['listed', 'Listed'], ['unlisted', 'Unlisted'], ['suspended', 'Trading suspended'], ['delisted', 'Delisted']);
/** The identifiers whose earlier values are kept so that old files and searches still find the security. */
export const TRACKED_IDENTIFIERS = ['code', 'isin', 'name'];

/**
 * Keep the identifiers a security had before a change. `previous` and `changes` are objects keyed by `code`,
 * `isin` or `name`; a key is recorded when both are given and differ. `validUntil` is the last day the old value
 * was in use (default: yesterday).
 * @returns the rows written
 */
export async function recordIdentifierChange(db, securityId, previous, changes, { user = null, validUntil = addDays(today(), -1), note = null } = {}) {
  const written = [];
  for (const kind of TRACKED_IDENTIFIERS) {
    const before = previous?.[kind];
    if (!has(before) || changes?.[kind] === undefined || String(changes[kind] ?? '') === String(before)) continue;
    written.push(await insert(db, 'security_identifier_history', {
      security_id: securityId, kind, value: String(before), valid_until: validUntil, note, created_by: user?.id ?? null, updated_by: user?.id ?? null,
    }));
  }
  return written;
}

/** Cross-field rules for a security, by the family of its type. Exported for tests and imports. */
export async function validateSecurity(db, data, { existing } = {}) {
  const row = merged(data, existing);
  const c = checker();
  if (typeof data.isin === 'string') data.isin = data.isin.trim().toUpperCase() || null;
  if (has(data.isin) && !ISIN_SHAPE.test(data.isin)) c.add('isin', 'An ISIN is twelve characters: two letters, nine letters or digits and a final digit');
  if (has(row.settlement_days) && (!Number.isInteger(Number(row.settlement_days)) || Number(row.settlement_days) < 0 || Number(row.settlement_days) > 30)) {
    c.add('settlement_days', 'Must be a whole number of days from 0 to 30');
  }
  if (has(row.listing_status_date) && row.listing_status_date > today()) c.add('listing_status_date', 'Cannot be in the future');
  // A change of status with no date given took effect today.
  if (existing && has(data.listing_status) && data.listing_status !== existing.listing_status && !has(data.listing_status_date)) data.listing_status_date = today();

  const type = await one(db, 'select id, family from security_type where id = $1', [row.security_type_id]);
  if (!type) {
    c.add('security_type_id', 'Unknown security type');
    return c.done();
  }
  if (has(row.security_subtype_id)) {
    const sub = await one(db, 'select security_type_id from security_subtype where id = $1', [row.security_subtype_id]);
    if (!sub) c.add('security_subtype_id', 'Unknown detailed type');
    else if (sub.security_type_id !== type.id) c.add('security_subtype_id', 'This detailed type belongs to a different security type');
  }
  if (has(row.lot_size) && !positive(row.lot_size)) c.add('lot_size', 'Must be greater than zero');
  if (has(row.face_value) && !positive(row.face_value)) c.add('face_value', 'Must be greater than zero');

  const family = type.family;
  if (family === 'debt' || family === 'deposit') {
    c.need(row, 'maturity_date', 'Required for debt and deposits');
    c.need(row, 'coupon_rate', 'Required for debt and deposits (use 0 for zero-coupon)');
    c.need(row, 'coupon_frequency', 'Required for debt and deposits (0 = paid at maturity)');
    if (has(row.coupon_rate) && (D(row.coupon_rate).lt(0) || D(row.coupon_rate).gt(100))) c.add('coupon_rate', 'Must be between 0 and 100');
    if (!has(row.day_count)) data.day_count = 'ACT/365';
  }
  if (family === 'discounted') c.need(row, 'maturity_date', 'Required for discounted paper');
  if (['debt', 'deposit', 'discounted'].includes(family) && has(row.issue_date) && has(row.maturity_date) && row.maturity_date <= row.issue_date) {
    c.add('maturity_date', 'Must be after the issue date');
  }
  if (family === 'future' || family === 'option') {
    c.need(row, 'underlying_id', 'Required for derivatives');
    c.need(row, 'expiry_date', 'Required for derivatives');
    c.need(row, 'derivative_kind', 'Required for derivatives');
    if (has(row.derivative_kind)) {
      if (family === 'future' && row.derivative_kind !== 'future') c.add('derivative_kind', 'A future must have kind "future"');
      if (family === 'option' && !['call', 'put'].includes(row.derivative_kind)) c.add('derivative_kind', 'An option must be a call or a put');
    }
    if (family === 'option' && !positive(row.strike)) c.add('strike', 'Options need a strike greater than zero');
    if (has(row.multiplier) && !positive(row.multiplier)) c.add('multiplier', 'Must be greater than zero');
    if (has(row.underlying_id)) {
      if (existing && Number(row.underlying_id) === existing.id) c.add('underlying_id', 'A security cannot be its own underlying');
      else if (!(await one(db, 'select id from security where id = $1', [row.underlying_id]))) c.add('underlying_id', 'Unknown underlying security');
    }
  }
  if (family === 'fund') c.need(row, 'fund_option', 'Required for funds');
  c.done();
}

const positiveField = (field, label) => async (db, data, { existing }) => {
  const row = merged(data, existing);
  if (has(row[field]) && !D(row[field]).gt(0)) throw badRequest(`${label} must be greater than zero`, [{ path: field, message: 'Must be greater than zero' }]);
};

export const resources = [
  {
    scope: false, // reference data: the same for every client
    name: 'asset-classes', table: 'asset_class', label: 'Asset class', labelPlural: 'Asset classes', group: 'Reference',
    searchFields: ['code', 'name'], defaultSort: 'sort_order',
    fields: [code, name, { name: 'sort_order', label: 'Sort order', type: 'integer', default: 0 }],
  },
  {
    scope: false, // reference data: the same for every client
    name: 'security-types', table: 'security_type', label: 'Security type', group: 'Reference', searchFields: ['code', 'name'],
    fields: [
      ref('asset_class_id', 'Asset class', 'asset-classes', { required: true }), code, name,
      { name: 'family', label: 'Family', type: 'select', options: FAMILIES, required: true, help: 'Decides which terms a security needs and how it is processed' },
      { name: 'settlement_days', label: 'Settlement days', type: 'integer', default: 1, help: 'Business days from trade to settlement (0 = same day)' },
    ],
  },
  {
    scope: false, // reference data: the same for every client
    name: 'security-subtypes', table: 'security_subtype', label: 'Detailed security type', group: 'Reference', searchFields: ['code', 'name'],
    fields: [
      ref('security_type_id', 'Security type', 'security-types', { required: true }), code, name,
      { name: 'equity_oriented', label: 'Equity oriented', type: 'boolean', default: false, help: 'Equity-oriented instruments get the shorter long-term holding period' },
      { name: 'holding_period_class', label: 'Holding period', type: 'select', help: 'When a gain on these securities is long term. The periods themselves are parameters (Accounting). Empty: by the equity-oriented flag',
        options: opts(['equity', 'Equity: the equity period'], ['by_listing', 'By listing: the listed period when listed, else the other period'],
          ['debt', 'Bonds: the listed period when listed, always short term when not'], ['specified_fund', 'Debt fund units: always short term from the parameter date'],
          ['always_short', 'Always short term'], ['other', 'Other assets: the other period']) },
    ],
  },
  {
    scope: false, // reference data: the same for every client
    name: 'issuers', table: 'issuer', label: 'Issuer', group: 'Reference', searchFields: ['code', 'name'],
    fields: [code, name, { name: 'kind', label: 'Kind', type: 'select', default: 'company',
      options: opts(['company', 'Company'], ['fund_house', 'Fund house'], ['government', 'Government'], ['bank', 'Bank'], ['other', 'Other']) }],
  },
  {
    scope: false, // reference data: the same for every client
    name: 'registrars', table: 'registrar', label: 'Registrar', group: 'Reference', searchFields: ['code', 'name'],
    fields: [code, name],
  },
  {
    // hidden: the web app has a purpose-built screen for this, so no generic link in the navigation (the /r/ pages still work)
    scope: false, // reference data: the same for every client
    name: 'securities', table: 'security', label: 'Security', labelPlural: 'Securities', group: 'Securities', hidden: true,
    searchFields: ['code', 'name', 'isin'], defaultSort: 'name', approval: true,
    beforeSave: validateSecurity,
    // The code, ISIN and name a security had before an edit stay findable (price files and searches by the old one).
    async afterSave(db, row, { user, existing }) {
      if (existing) await recordIdentifierChange(db, row.id, existing, row, { user, note: 'Edited in the security master' });
    },
    fields: [
      code, name, text('isin', 'ISIN'),
      ref('security_type_id', 'Security type', 'security-types', { required: true }),
      ref('security_subtype_id', 'Detailed type', 'security-subtypes'),
      ref('issuer_id', 'Issuer', 'issuers', { list: false }),
      ref('registrar_id', 'Registrar', 'registrars', { list: false }),
      ref('exchange_id', 'Exchange', 'exchanges', { list: false }),
      dec('face_value', 'Face value', { list: false }),
      dec('lot_size', 'Lot size', { default: '1', list: false }),
      text('currency', 'Currency', { default: 'INR', list: false }),
      text('sector', 'Sector'),
      text('market_cap_bucket', 'Market-cap bucket', { list: false }),
      active,
      { name: 'listing_status', label: 'Listing status', type: 'select', default: 'listed', list: false, options: LISTING_STATUSES,
        help: 'A suspended or delisted security cannot be bought; it can still be received, sold off-market and valued' },
      date('listing_status_date', 'Listing status since', { list: false }),
      { name: 'settlement_days', label: 'Settlement days', type: 'integer', list: false, help: 'Business days from trade to settlement. Leave empty to use the security type\'s' },
      // debt and deposits
      dec('coupon_rate', 'Coupon rate (%)', { list: false }),
      { name: 'coupon_frequency', label: 'Coupon frequency', type: 'select', list: false,
        options: opts([0, 'At maturity'], [1, 'Yearly'], [2, 'Half-yearly'], [4, 'Quarterly'], [12, 'Monthly']) },
      { name: 'day_count', label: 'Day count', type: 'select', list: false, options: opts('ACT/365', 'ACT/360', '30/360', 'ACT/ACT') },
      date('issue_date', 'Issue date', { list: false }),
      date('maturity_date', 'Maturity date', { list: false }),
      dec('redemption_value', 'Redemption value', { list: false }),
      // derivatives
      ref('underlying_id', 'Underlying', 'securities', { list: false }),
      { name: 'derivative_kind', label: 'Derivative kind', type: 'select', list: false, options: opts(['future', 'Future'], ['call', 'Call option'], ['put', 'Put option']) },
      date('expiry_date', 'Expiry date', { list: false }),
      dec('strike', 'Strike', { list: false }),
      dec('multiplier', 'Multiplier', { list: false }),
      // funds
      text('fund_plan', 'Fund plan', { list: false }),
      { name: 'fund_option', label: 'Fund option', type: 'select', list: false, options: opts(['growth', 'Growth'], ['payout', 'Payout'], ['reinvest', 'Reinvestment']) },
      { name: 'ext_refs', label: 'External references', type: 'json', default: {}, list: false },
    ],
  },
  {
    scope: false, // reference data: the same for every client
    name: 'debt-schedules', table: 'debt_schedule', label: 'Debt schedule entry', labelPlural: 'Debt schedule', group: 'Securities',
    labelField: 'date', hidden: true,
    fields: [
      ref('security_id', 'Security', 'securities', { required: true }), date('date', 'Date', { required: true }),
      { name: 'kind', label: 'Kind', type: 'select', required: true, options: opts(['coupon', 'Coupon'], ['call', 'Call'], ['put', 'Put'], ['principal', 'Principal']) },
      dec('amount', 'Amount'), dec('rate', 'Rate'),
    ],
  },
  {
    scope: false, // reference data: the same for every client
    name: 'security-identifier-history', table: 'security_identifier_history', label: 'Former identifier', group: 'Securities', labelField: 'value',
    searchFields: ['value'], defaultSort: 'valid_until', hidden: true,
    async beforeSave(db, data, { existing }) {
      const row = merged(data, existing);
      if (typeof data.value === 'string') data.value = row.kind === 'name' ? data.value.trim() : data.value.trim().toUpperCase();
      if (row.kind === 'isin' && has(data.value) && !ISIN_SHAPE.test(data.value)) throw badRequest('Some fields are not valid', [{ path: 'value', message: 'Not an ISIN' }]);
      if (has(row.valid_until) && row.valid_until > today()) throw badRequest('Some fields are not valid', [{ path: 'valid_until', message: 'Cannot be in the future' }]);
    },
    fields: [
      ref('security_id', 'Security', 'securities', { required: true }),
      { name: 'kind', label: 'Identifier', type: 'select', required: true, options: opts(['code', 'Code'], ['isin', 'ISIN'], ['name', 'Name']) },
      text('value', 'Former value', { required: true }), date('valid_until', 'Used until', { required: true }), text('note', 'Note'),
    ],
  },
  {
    scope: false, // reference data: the same for every client
    name: 'dimensions', table: 'dimension', label: 'Classification dimension', group: 'Reference', searchFields: ['code', 'name'],
    fields: [code, name],
  },
  {
    scope: false, // reference data: the same for every client
    name: 'dimension-values', table: 'dimension_value', label: 'Dimension value', group: 'Reference', searchFields: ['code', 'name'],
    async beforeSave(db, data, { existing }) {
      const row = merged(data, existing);
      if (!has(row.parent_id)) return;
      const parent = await one(db, 'select id, dimension_id from dimension_value where id = $1', [row.parent_id]);
      if (!parent || parent.dimension_id !== Number(row.dimension_id) || (existing && parent.id === existing.id)) {
        throw badRequest('The parent must be another value of the same dimension', [{ path: 'parent_id', message: 'Not a value of this dimension' }]);
      }
    },
    fields: [
      ref('dimension_id', 'Dimension', 'dimensions', { required: true }), text('code', 'Code', { required: true }), name,
      ref('parent_id', 'Parent value', 'dimension-values', { list: false }),
    ],
  },
  {
    scope: false, // reference data: the same for every client
    name: 'security-dimension-values', table: 'security_dimension_value', label: 'Security classification', group: 'Securities',
    labelField: 'valid_from', hidden: true,
    async beforeSave(db, data, { existing }) {
      const row = merged(data, existing);
      const value = await one(db, 'select dimension_id from dimension_value where id = $1', [row.dimension_value_id]);
      if (!value || value.dimension_id !== Number(row.dimension_id)) {
        throw badRequest('The value does not belong to this dimension', [{ path: 'dimension_value_id', message: 'Not a value of this dimension' }]);
      }
    },
    fields: [
      ref('security_id', 'Security', 'securities', { required: true }), ref('dimension_id', 'Dimension', 'dimensions', { required: true }),
      ref('dimension_value_id', 'Value', 'dimension-values', { required: true }), date('valid_from', 'Valid from', { default: '1900-01-01' }),
    ],
  },
  {
    scope: false, // reference data: the same for every client
    name: 'rating-agencies', table: 'rating_agency', label: 'Rating agency', labelPlural: 'Rating agencies', group: 'Reference',
    searchFields: ['code', 'name'], fields: [code, name],
  },
  {
    scope: false, // reference data: the same for every client
    name: 'rating-grades', table: 'rating_grade', label: 'Rating grade', group: 'Reference', labelField: 'grade', searchFields: ['grade'], defaultSort: 'rank',
    fields: [
      ref('rating_agency_id', 'Agency', 'rating-agencies', { required: true }), text('grade', 'Grade', { required: true }),
      { name: 'rank', label: 'Rank', type: 'integer', required: true, help: '1 is the best grade' },
    ],
  },
  {
    scope: false, // reference data: the same for every client
    name: 'security-ratings', table: 'security_rating', label: 'Security rating', group: 'Securities', labelField: 'valid_from', hidden: true,
    fields: [
      ref('security_id', 'Security', 'securities', { required: true }), ref('rating_grade_id', 'Grade', 'rating-grades', { required: true }),
      date('valid_from', 'Valid from', { required: true }),
    ],
  },
  {
    // 'Price history' so that it is not mistaken for the Price entry screen
    scope: false, // reference data: the same for every client
    name: 'prices', table: 'price', label: 'Price', labelPlural: 'Price history', group: 'Securities', labelField: 'date', defaultSort: 'date',
    async beforeSave(db, data, ctx) {
      await positiveField('close', 'Price')(db, data, ctx);
      await positiveField('settle', 'Settlement price')(db, data, ctx);
    },
    fields: [
      ref('security_id', 'Security', 'securities', { required: true }), date('date', 'Date', { required: true }),
      text('source', 'Source', { default: 'manual' }), dec('close', 'Close / NAV', { required: true }), dec('settle', 'Settlement price', { list: false }),
    ],
  },
  {
    scope: false, // reference data: the same for every client
    name: 'fx-rates', table: 'fx_rate', label: 'Exchange rate', group: 'Securities', labelSql: "t.from_ccy || '/' || t.to_ccy", labelField: 'from_ccy',
    searchFields: ['from_ccy', 'to_ccy'], defaultSort: 'date',
    async beforeSave(db, data, ctx) {
      for (const k of ['from_ccy', 'to_ccy']) if (typeof data[k] === 'string') data[k] = data[k].trim().toUpperCase();
      const row = merged(data, ctx.existing);
      if (row.from_ccy === row.to_ccy) throw badRequest('Choose two different currencies', [{ path: 'to_ccy', message: 'Same as the from currency' }]);
      await positiveField('rate', 'Rate')(db, data, ctx);
    },
    fields: [
      text('from_ccy', 'From currency', { required: true }), text('to_ccy', 'To currency', { required: true }),
      date('date', 'Date', { required: true }), dec('rate', 'Rate', { required: true }),
    ],
  },
  {
    // hidden: the web app has a purpose-built screen for this, so no generic link in the navigation (the /r/ pages still work)
    scope: false, // reference data: the same for every client
    name: 'benchmarks', table: 'benchmark', label: 'Benchmark', group: 'Securities', hidden: true, searchFields: ['code', 'name'],
    fields: [code, name, { name: 'kind', label: 'Kind', type: 'select', default: 'index', options: opts(['index', 'Index'], ['blend', 'Blend of other benchmarks']) }],
  },
  {
    scope: false, // reference data: the same for every client
    name: 'benchmark-components', table: 'benchmark_component', label: 'Benchmark component', group: 'Securities', labelField: 'valid_from', hidden: true,
    async beforeSave(db, data, ctx) {
      const row = merged(data, ctx.existing);
      const parent = await one(db, 'select kind from benchmark where id = $1', [row.benchmark_id]);
      if (parent && parent.kind !== 'blend') throw rule('Only a blend benchmark can have components');
      if (Number(row.benchmark_id) === Number(row.component_id)) {
        throw badRequest('A benchmark cannot be a component of itself', [{ path: 'component_id', message: 'Same as the benchmark' }]);
      }
      await positiveField('weight', 'Weight')(db, data, ctx);
    },
    fields: [
      ref('benchmark_id', 'Benchmark', 'benchmarks', { required: true }), ref('component_id', 'Component', 'benchmarks', { required: true }),
      dec('weight', 'Weight', { required: true, help: 'Weights of one composition are normalised, so 60/40 and 0.6/0.4 mean the same' }),
      date('valid_from', 'Valid from', { default: '1900-01-01', help: 'All components sharing a date form one composition, in effect until the next date' }),
    ],
  },
  {
    scope: false, // reference data: the same for every client
    name: 'benchmark-values', table: 'benchmark_value', label: 'Benchmark value', group: 'Securities', labelField: 'date', defaultSort: 'date', hidden: true,
    beforeSave: positiveField('value', 'Value'),
    fields: [ref('benchmark_id', 'Benchmark', 'benchmarks', { required: true }), date('date', 'Date', { required: true }), dec('value', 'Value', { required: true })],
  },
];
