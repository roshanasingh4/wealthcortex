// Fund reports (category "Fund"). Each is about one fund, chosen with the fund_id parameter; none uses coverage.
// A user limited to some clients gets a fund-wide report only when the whole fund is inside their coverage
// (assertFundVisible), and the investor statement only for their own client.

import { assertAccountVisible } from '../../lib/access.js';
import { registerReport } from '../../lib/reports.js';
import { D, ZERO } from '../../lib/money.js';
import {
  assertFundVisible, commitmentStatus, getDistribution, getFund, investorStatement, listDistributions, listNavs, listUnitTxns, netAssetStatement, unitRegister,
} from './service.js';

const FUND = { name: 'fund_id', label: 'Fund', type: 'ref', resource: 'funds', required: true };
const FROM = { name: 'from', label: 'From', type: 'date', required: true, default: 'fy_start' };
const TO = { name: 'to', label: 'To', type: 'date', required: true, default: 'processing_date' };
const AS_OF = { name: 'as_of', label: 'As of', type: 'date', required: true, default: 'processing_date' };
const col = (key, label, type = 'text', extra = {}) => ({ key, label, type, ...extra });
const sum = (rows, key) => rows.reduce((s, r) => s.plus(D(r[key] ?? 0)), ZERO).toFixed(2);
export const KIND_LABELS = { subscription: 'Subscription', redemption: 'Redemption', transfer_in: 'Transfer in', transfer_out: 'Transfer out', distribution_reinvest: 'Distribution reinvested' };
const period = (p) => `${p.from} to ${p.to}`;

registerReport({
  code: 'fund-nav-history', name: 'Fund NAV history', category: 'Fund', coverage: false, selfScoped: true,
  description: 'Published NAV per unit, net assets and units outstanding for each NAV date',
  params: [FUND, FROM, TO],
  async run(db, { params, user }) {
    const fund = await getFund(db, params.fund_id);
    await assertFundVisible(db, user, fund);
    const rows = (await listNavs(db, fund.id, { status: 'published', from: params.from, to: params.to })).reverse()
      .map((n) => ({ date: n.date, class_code: n.class_code, nav_per_unit: D(n.nav_per_unit).toFixed(4), units_outstanding: n.units_outstanding, net_assets: n.net_assets, published_by: n.published_by_name, note: n.supersede_reason ? `Supersedes an earlier NAV: ${n.supersede_reason}` : '' }));
    return {
      title: `NAV history: ${fund.name}`, subtitle: period(params),
      columns: [col('date', 'NAV date', 'date'), ...(fund.classes_enabled ? [col('class_code', 'Class')] : []), col('nav_per_unit', 'NAV per unit', 'price'),
        col('units_outstanding', 'Units outstanding', 'quantity'), col('net_assets', 'Net assets', 'money'), col('published_by', 'Published by'), col('note', 'Note')],
      rows,
      notes: ['Net assets and units are those before the subscriptions and redemptions dealt at that date\'s NAV.'],
    };
  },
});

registerReport({
  code: 'fund-unit-holder-register', name: 'Unit holder register', category: 'Fund', coverage: false, selfScoped: true,
  description: 'Units, cost and value held by each investor of a fund on a date',
  params: [FUND, AS_OF],
  async run(db, { params, user }) {
    const fund = await getFund(db, params.fund_id);
    await assertFundVisible(db, user, fund);
    const reg = await unitRegister(db, fund.id, params.as_of);
    return {
      title: `Unit holder register: ${fund.name}`, subtitle: `As of ${params.as_of}`,
      columns: [col('investor_code', 'Investor'), col('investor_name', 'Name'), ...(fund.classes_enabled ? [col('class_code', 'Class')] : []), col('units', 'Units', 'quantity'),
        col('cost', 'Cost', 'money'), col('nav_per_unit', 'NAV per unit', 'price'), col('value', 'Value', 'money'), col('gain', 'Gain', 'money', { signed: true }), col('pct_of_fund', '% of fund', 'percent'),
        ...(reg.has_commitments ? [col('committed', 'Committed', 'money'), col('called', 'Drawn (called)', 'money'), col('received', 'Received', 'money'), col('undrawn', 'Undrawn', 'money')] : [])],
      rows: reg.rows,
      totals: { units: reg.totals.units, cost: reg.totals.cost, value: reg.totals.value, gain: reg.totals.gain, pct_of_fund: reg.totals.pct_of_fund, ...(reg.commitment_totals ?? {}) },
      notes: [reg.nav_date ? `Valued at the NAV published for ${reg.nav_date}.` : 'No NAV is published on or before this date, so holdings are not valued.', 'Cost is the money paid in, at average cost after redemptions and transfers.',
        ...(reg.has_commitments ? ['Commitments are as of the same date and cover the unit holders listed; an investor who has committed but holds no units yet is in the commitment status report.'] : [])],
    };
  },
});

/** Sections of the investor capital account statement (also used by the screen's download). */
export function statementSections(s) {
  const dp = s.fund.unit_precision ?? 4;
  const unitCols = [col('date', 'NAV date', 'date'), col('kind', 'Transaction'), col('amount', 'Amount', 'money'), col('load', 'Load', 'money'), col('nav_per_unit', 'NAV per unit', 'price'),
    col('units', 'Units', 'quantity'), col('proceeds', 'Paid out', 'money'), col('cost', 'Cost of units', 'money'), col('gain', 'Realised gain', 'money', { signed: true }), col('balance_units', 'Unit balance', 'quantity')];
  const commitment = s.commitment ? [{
    title: 'Commitment',
    columns: [col('line', 'Item'), col('amount', 'Amount', 'money')],
    rows: [
      { line: 'Committed', amount: s.commitment.committed }, { line: 'Drawn (called)', amount: s.commitment.called }, { line: 'Received', amount: s.commitment.received },
      { line: 'Called, not yet received', amount: s.commitment.outstanding }, { line: 'Of which overdue', amount: s.commitment.overdue },
      { line: 'Undrawn commitment', amount: s.commitment.undrawn, _style: 'subtotal' },
    ],
  }] : [];
  return [
    {
      title: 'Capital account',
      columns: [col('line', 'Item'), col('units', 'Units', 'quantity'), col('value', 'Value', 'money')],
      rows: [
        { line: `Opening balance, ${s.opening.date}`, units: s.opening.units, value: s.opening.value },
        { line: 'Subscribed in the period', units: s.units.subscribed, value: s.totals.subscribed },
        { line: 'Redeemed in the period', units: D(s.units.redeemed).neg().toFixed(dp), value: D(s.totals.redeemed).neg().toFixed(2) },
        { line: 'Transferred in less transferred out', units: D(s.units.transferred_in).minus(D(s.units.transferred_out)).toFixed(dp), value: null },
        { line: 'Distributions received (before tax)', units: null, value: s.totals.distributions_gross },
        { line: `Closing balance, ${s.closing.date}`, units: s.closing.units, value: s.closing.value, _style: 'subtotal' },
      ],
    },
    {
      title: 'Unit transactions',
      columns: unitCols,
      rows: [
        { date: s.opening.date, kind: 'Opening balance', balance_units: s.opening.units, _style: 'heading' },
        ...s.transactions.map((t) => ({ ...t, kind: KIND_LABELS[t.kind] ?? t.kind })),
        { date: s.closing.date, kind: 'Closing balance', balance_units: s.closing.units, _style: 'subtotal' },
      ],
    },
    {
      title: 'Distributions',
      columns: [col('payment_date', 'Paid on', 'date'), col('record_date', 'Record date', 'date'), col('kind', 'Kind'), col('units', 'Units', 'quantity'), col('amount_per_unit', 'Per unit', 'price'),
        col('gross', 'Gross', 'money'), col('tds', 'Tax deducted', 'money'), col('net', 'Net paid', 'money')],
      rows: s.distributions.map((d) => ({ ...d, kind: d.kind === 'capital' ? 'Return of capital' : 'Income' })),
      totals: { gross: s.totals.distributions_gross, tds: s.totals.distributions_tds, net: s.totals.distributions_net },
    },
    {
      title: 'Fees charged',
      columns: [col('date', 'Date', 'date'), col('type_name', 'Charge'), col('narration', 'Details'), col('amount', 'Amount', 'money')],
      rows: s.fees,
      totals: { amount: s.totals.fees },
    },
    {
      title: 'Cost and gain',
      columns: [col('line', 'Item'), col('amount', 'Amount', 'money', { signed: true })],
      rows: [
        { line: `Cost of the units held on ${s.opening.date} (average cost)`, amount: s.costs.opening },
        { line: `Cost of the units held on ${s.closing.date} (average cost)`, amount: s.costs.closing },
        { line: 'Gain on the units held at the close, not realised', amount: s.costs.unrealised_gain },
        { line: 'Gain realised on redemptions in the period (paid out less cost)', amount: s.totals.realised_gain },
      ],
    },
    ...commitment,
  ];
}

registerReport({
  code: 'fund-investor-statement', name: 'Investor capital account statement', category: 'Fund', coverage: false, selfScoped: true,
  description: 'One investor of a fund: opening and closing units and value, unit transactions, distributions, fees and return',
  params: [FUND, { name: 'account_id', label: 'Investor account', type: 'ref', resource: 'accounts', required: true }, FROM, TO],
  async run(db, { params, user }) {
    await assertAccountVisible(db, user, Number(params.account_id) || 0, 'Account');
    const s = await investorStatement(db, params.fund_id, params.account_id, params.from, params.to);
    return {
      title: `Capital account statement: ${s.account.code} ${s.account.name}`,
      subtitle: `${s.fund.name}, ${period(params)}`,
      sections: statementSections(s),
      notes: [
        s.xirr_pct === null ? 'A money-weighted return cannot be worked out for these cash flows.' : `Money-weighted return (XIRR) since the first transaction: ${D(s.xirr_pct).toFixed(2)}% a year.`,
        'Values are units multiplied by the latest NAV published on or before the date.',
      ],
    };
  },
});

registerReport({
  code: 'fund-investor-ledger', name: 'Fund investor ledger', category: 'Fund', coverage: false, selfScoped: true,
  description: 'Every unit transaction of a fund in a period, with NAV and units',
  params: [FUND, FROM, TO, { name: 'status', label: 'Status', type: 'select', options: [{ value: 'allotted', label: 'Allotted' }, { value: 'pending', label: 'Pending' }, { value: 'cancelled', label: 'Cancelled' }] }],
  async run(db, { params, user }) {
    const fund = await getFund(db, params.fund_id);
    await assertFundVisible(db, user, fund);
    const rows = (await listUnitTxns(db, fund.id, { from: params.from, to: params.to, status: params.status })).reverse().map((t) => ({
      date: t.date, nav_date: t.nav_date, investor_code: t.investor_code, investor_name: t.investor_name, class_code: t.class_code, kind: KIND_LABELS[t.kind] ?? t.kind,
      amount: t.amount, load: t.kind === 'redemption' ? t.exit_load : t.entry_load, nav_per_unit: t.nav_per_unit === null ? null : D(t.nav_per_unit).toFixed(4),
      units: t.units === null ? null : D(t.units).times(['redemption', 'transfer_out'].includes(t.kind) ? -1 : 1).toFixed(fund.unit_precision), proceeds: t.proceeds, status: t.status,
    }));
    return {
      title: `Investor ledger: ${fund.name}`, subtitle: period(params),
      columns: [col('date', 'Date', 'date'), col('nav_date', 'NAV date', 'date'), col('investor_code', 'Investor'), col('investor_name', 'Name'), ...(fund.classes_enabled ? [col('class_code', 'Class')] : []),
        col('kind', 'Transaction'), col('amount', 'Amount', 'money'), col('load', 'Load', 'money'), col('nav_per_unit', 'NAV per unit', 'price'), col('units', 'Units', 'quantity', { signed: true }),
        col('proceeds', 'Paid out', 'money'), col('status', 'Status')],
      rows,
      totals: { units: rows.reduce((s, r) => s.plus(D(r.units ?? 0)), ZERO).toFixed(fund.unit_precision) },
    };
  },
});

registerReport({
  code: 'fund-commitment-status', name: 'Commitment and drawdown status', category: 'Fund', coverage: false, selfScoped: true,
  description: 'Committed, called, received, undrawn and overdue amounts for each investor of a fund',
  params: [FUND, AS_OF],
  async run(db, { params, user }) {
    const fund = await getFund(db, params.fund_id);
    await assertFundVisible(db, user, fund);
    const c = await commitmentStatus(db, fund.id, params.as_of);
    return {
      title: `Commitment and drawdown status: ${fund.name}`, subtitle: `As of ${params.as_of}`,
      columns: [col('account_code', 'Investor'), col('account_name', 'Name'), col('committed', 'Committed', 'money'), col('called', 'Drawn (called)', 'money'), col('received', 'Received', 'money'),
        col('undrawn', 'Undrawn', 'money'), col('pct_drawn', '% drawn', 'percent'), col('outstanding', 'Called, not received', 'money'), col('overdue', 'Overdue', 'money')],
      rows: c.rows, totals: c.totals,
      notes: ['Drawn is the total of drawdown notices dated on or before the date. Overdue is the unpaid part of notices dated before it.'],
    };
  },
});

registerReport({
  code: 'fund-distribution-statement', name: 'Distribution statement', category: 'Fund', coverage: false, selfScoped: true,
  description: 'Distributions of a fund in a period with the amount paid to each investor',
  params: [FUND, FROM, TO],
  async run(db, { params, user }) {
    const fund = await getFund(db, params.fund_id);
    await assertFundVisible(db, user, fund);
    const list = (await listDistributions(db, fund.id)).filter((d) => d.status !== 'cancelled' && d.payment_date >= params.from && d.payment_date <= params.to).reverse();
    const sections = [];
    for (const d of list) {
      const full = await getDistribution(db, d.id);
      sections.push({
        title: `${d.kind === 'capital' ? 'Return of capital' : 'Income'} of ${full.amount_per_unit} a unit, record date ${d.record_date}, ${d.status === 'paid' ? 'paid' : 'payable'} ${d.payment_date}`,
        columns: [col('investor_code', 'Investor'), col('investor_name', 'Name'), col('units', 'Units', 'quantity'), col('gross', 'Gross', 'money'), col('tds', 'Tax deducted', 'money'), col('net', 'Net paid', 'money')],
        rows: full.payouts, totals: { units: full.totals.units, gross: full.totals.gross, tds: full.totals.tds, net: full.totals.net },
      });
    }
    if (!sections.length) sections.push({ title: 'Distributions', columns: [col('investor_code', 'Investor'), col('gross', 'Gross', 'money')], rows: [] });
    return { title: `Distribution statement: ${fund.name}`, subtitle: period(params), sections, notes: ['A distribution that is declared but not paid shows the amounts it would pay on the units held at its record date.'] };
  },
});

registerReport({
  code: 'fund-net-asset-statement', name: 'Fund net asset statement', category: 'Fund', coverage: false, selfScoped: true,
  description: 'Assets by class, liabilities, net assets, units and NAV of a fund on a date',
  params: [FUND, AS_OF],
  async run(db, { params, user }) {
    await assertFundVisible(db, user, await getFund(db, params.fund_id));
    const s = await netAssetStatement(db, params.fund_id, params.as_of);
    const rows = [{ line: 'Investments at market value', _style: 'heading' }];
    for (const g of s.investments) rows.push({ line: `${g.asset_class}: ${g.security_type}`, positions: g.positions, cost: g.cost, amount: g.value });
    rows.push({ line: 'Total investments', amount: s.market_value, cost: sum(s.investments, 'cost'), _style: 'subtotal' });
    rows.push({ line: 'Cash and bank', amount: s.cash }, { line: 'Accrued income', amount: s.accrued }, { line: 'Margin and application money', amount: s.other_assets });
    rows.push({ line: 'Total assets', amount: s.total_assets, _style: 'subtotal' });
    rows.push({ line: 'Liabilities', _style: 'heading' }, { line: 'Expenses and fees payable', amount: s.payables }, { line: 'Subscription money awaiting units', amount: s.subscriptions_awaiting_units });
    if (!D(s.expenses_payable).isZero()) rows.push({ line: 'Fund expenses accrued, not yet paid', amount: s.expenses_payable });
    rows.push({ line: 'Total liabilities', amount: s.total_liabilities, _style: 'subtotal' }, { line: 'Net assets', amount: s.net_assets, _style: 'subtotal' });
    return {
      title: `Net asset statement: ${s.fund.name}`, subtitle: `As of ${params.as_of}`,
      sections: [
        { title: 'Net assets', columns: [col('line', 'Item'), col('positions', 'Positions', 'integer'), col('cost', 'Cost', 'money'), col('amount', 'Amount', 'money')], rows },
        {
          title: 'Units and NAV',
          columns: [col('class_code', 'Class'), col('units', 'Units outstanding', 'quantity'), col('nav_date', 'NAV date', 'date'), col('nav_per_unit', 'NAV per unit', 'price'), col('value', 'Units x NAV', 'money')],
          rows: s.units, totals: { units: s.units.reduce((t, r) => t.plus(D(r.units)), ZERO).toFixed(s.fund.unit_precision ?? 4), value: sum(s.units, 'value') },
        },
      ],
      notes: [`Net assets are those after the dealing of ${params.as_of}. Units x NAV uses the latest published NAV, so it differs from net assets by market movement since that NAV date and by rounding.`],
    };
  },
});

export const FUND_REPORT_CODES = ['fund-nav-history', 'fund-unit-holder-register', 'fund-investor-statement', 'fund-investor-ledger', 'fund-commitment-status', 'fund-distribution-statement', 'fund-net-asset-statement'];
