// Fee reports, registered with the shared report registry (category "Fees").

import { many } from '../../db.js';
import { badRequest } from '../../http.js';
import { addDays, fyStart, isDate, today } from '../../lib/dates.js';
import { D, ZERO } from '../../lib/money.js';
import { registerReport } from '../../lib/reports.js';
import { financialYear } from './calc.js';
import { formatDate } from './pdf.js';
import { accruedFees, calculateFees, distributorShares, feesDue, listInvoices } from './service.js';

const s4 = (v) => D(v).toDecimalPlaces(4).toFixed(4);
const total = (rows, key) => s4(rows.reduce((a, r) => a.plus(D(r[key])), ZERO));
const COMPONENT_LABEL = { management: 'Management fee', performance: 'Performance fee', entry_load: 'Entry load', exit_load: 'Exit load' };

function range(params) {
  const { from, to } = params;
  if (!isDate(from) || !isDate(to)) throw badRequest('Give a from and a to date', ['from', 'to'].filter((k) => !isDate(params[k])).map((path) => ({ path, message: 'Required date' })));
  if (from > to) throw badRequest('from must not be after to', [{ path: 'from', message: 'After to' }]);
  return { from, to };
}
const asOfOf = (params) => (isDate(params.as_of) ? params.as_of : today());
const PERIOD = [
  { name: 'from', label: 'From', type: 'date', required: true, default: 'fy_start' },
  { name: 'to', label: 'To', type: 'date', required: true, default: 'processing_date' },
];
const AS_OF = [{ name: 'as_of', label: 'As of', type: 'date', required: true, default: 'processing_date' }];

export function registerFeeReports() {
  registerReport({
    code: 'fee-register', name: 'Fee register', category: 'Fees', description: 'Every invoice dated in the period with its fee, tax and total',
    params: [...PERIOD, { name: 'status', label: 'Status', type: 'select', options: ['draft', 'approved', 'posted', 'cancelled'].map((value) => ({ value, label: value[0].toUpperCase() + value.slice(1) })) }],
    async run(db, { accountIds, params }) {
      const { from, to } = range(params);
      const { rows } = await listInvoices(db, accountIds, { from, to, status: params.status || null, pageSize: 100000 });
      const live = rows.filter((r) => r.status !== 'cancelled');
      return {
        title: 'Fee register', subtitle: `${formatDate(from)} to ${formatDate(to)}`,
        columns: [
          { key: 'number', label: 'Invoice', type: 'text' }, { key: 'invoice_date', label: 'Date', type: 'date' }, { key: 'account_code', label: 'Account', type: 'text' },
          { key: 'account_name', label: 'Name', type: 'text' }, { key: 'period_from', label: 'Period from', type: 'date' }, { key: 'period_to', label: 'Period to', type: 'date' },
          { key: 'status', label: 'Status', type: 'text' }, { key: 'subtotal', label: 'Fees', type: 'money' }, { key: 'tax', label: 'Tax', type: 'money' },
          { key: 'total', label: 'Total', type: 'money' }, { key: 'credited_total', label: 'Credited', type: 'money' },
        ],
        rows: [...rows].reverse(),
        totals: { subtotal: total(live, 'subtotal'), tax: total(live, 'tax'), total: total(live, 'total'), credited_total: total(live, 'credited_total') },
        notes: ['Totals leave out cancelled invoices.'],
      };
    },
  });

  registerReport({
    code: 'accrued-fees', name: 'Accrued fees statement', category: 'Fees', description: 'Management fees accrued day by day and not yet billed',
    params: AS_OF,
    async run(db, { accountIds, params }) {
      const asOf = asOfOf(params);
      const rows = await accruedFees(db, accountIds, asOf);
      return {
        title: 'Accrued fees statement', subtitle: `As of ${formatDate(asOf)}`,
        columns: [
          { key: 'account_code', label: 'Account', type: 'text' }, { key: 'account_name', label: 'Name', type: 'text' }, { key: 'fee_template_name', label: 'Fee template', type: 'text' },
          { key: 'from', label: 'Accrued from', type: 'date' }, { key: 'to', label: 'Accrued to', type: 'date' }, { key: 'days', label: 'Days', type: 'integer' },
          { key: 'accrued', label: 'Accrued fee', type: 'money' },
        ],
        rows, totals: { accrued: total(rows, 'accrued') },
        notes: ['Accruals are before tax and come from the last accrual run; run accruals again after prices or transactions change.'],
      };
    },
  });

  registerReport({
    code: 'fees-due', name: 'Fees due and ageing', category: 'Fees', description: 'Posted invoices the account did not hold enough cash for, aged from the posting day',
    params: AS_OF,
    async run(db, { accountIds, params }) {
      const due = await feesDue(db, asOfOf(params), accountIds);
      return {
        title: 'Fees due and ageing', subtitle: `As of ${formatDate(due.as_of)}`,
        columns: [
          { key: 'number', label: 'Invoice', type: 'text' }, { key: 'account_code', label: 'Account', type: 'text' }, { key: 'account_name', label: 'Name', type: 'text' },
          { key: 'posted_on', label: 'Posted', type: 'date' }, { key: 'total', label: 'Invoice total', type: 'money' }, { key: 'due', label: 'Due', type: 'money' },
          { key: 'days', label: 'Days', type: 'integer' }, { key: 'bucket', label: 'Age', type: 'text' },
        ],
        rows: due.rows, totals: { due: due.totals.total },
        notes: [`0-30 days ${due.totals['0-30']}; 31-60 days ${due.totals['31-60']}; 61-90 days ${due.totals['61-90']}; over 90 days ${due.totals['90+']}.`],
      };
    },
  });

  registerReport({
    code: 'annual-billing-summary', name: 'Annual billing summary by client', category: 'Fees', description: 'Posted fees of a financial year by client and component',
    params: [{ name: 'as_of', label: 'Any date in the financial year', type: 'date', required: true, default: 'processing_date' }],
    async run(db, { accountIds, params }) {
      const asOf = asOfOf(params);
      const from = fyStart(asOf);
      const to = addDays(`${Number(from.slice(0, 4)) + 1}-04-01`, -1);
      const rows = await many(db, `
        select o.id as owner_id, o.name as client, count(distinct i.id)::int as invoices,
          coalesce(sum(l.amount) filter (where l.component = 'management'), 0) as management,
          coalesce(sum(l.amount) filter (where l.component = 'performance'), 0) as performance,
          coalesce(sum(l.amount) filter (where l.component in ('entry_load', 'exit_load')), 0) as loads
        from invoice i join invoice_line l on l.invoice_id = i.id join account a on a.id = i.account_id join owner o on o.id = a.owner_id
        where i.status = 'posted' and i.account_id = any($1) and i.invoice_date between $2 and $3
        group by o.id, o.name order by o.name`, [accountIds, from, to]);
      const sums = new Map((await many(db, `
        select a.owner_id, sum(i.tax) as tax, sum(i.total) as total, sum(i.credited) as credited
        from invoice i join account a on a.id = i.account_id
        where i.status = 'posted' and i.account_id = any($1) and i.invoice_date between $2 and $3 group by a.owner_id`, [accountIds, from, to])).map((r) => [r.owner_id, r]));
      for (const r of rows) Object.assign(r, { tax: sums.get(r.owner_id)?.tax ?? '0', total: sums.get(r.owner_id)?.total ?? '0', credited: sums.get(r.owner_id)?.credited ?? '0' });
      const keys = ['management', 'performance', 'loads', 'tax', 'total', 'credited'];
      return {
        title: 'Annual billing summary by client', subtitle: `Financial year ${financialYear(asOf)} (${formatDate(from)} to ${formatDate(to)})`,
        columns: [
          { key: 'client', label: 'Client', type: 'text' }, { key: 'invoices', label: 'Invoices', type: 'integer' }, { key: 'management', label: 'Management fees', type: 'money' },
          { key: 'performance', label: 'Performance fees', type: 'money' }, { key: 'loads', label: 'Loads', type: 'money' }, { key: 'tax', label: 'Tax', type: 'money' },
          { key: 'total', label: 'Total billed', type: 'money' }, { key: 'credited', label: 'Fees credited', type: 'money' },
        ],
        rows, totals: Object.fromEntries(keys.map((k) => [k, total(rows, k)])),
      };
    },
  });

  registerReport({
    code: 'distributor-share', name: 'Distributor share statement', category: 'Fees', description: 'Share of posted fees due to each distributor',
    params: PERIOD,
    async run(db, { accountIds, params }) {
      const { from, to } = range(params);
      const res = await distributorShares(db, from, to, accountIds);
      const byDistributor = new Map();
      for (const inv of res.invoices) {
        if (!byDistributor.has(inv.distributor_id)) byDistributor.set(inv.distributor_id, []);
        byDistributor.get(inv.distributor_id).push(inv);
      }
      const columns = [
        { key: 'number', label: 'Invoice', type: 'text' }, { key: 'invoice_date', label: 'Date', type: 'date' }, { key: 'account_code', label: 'Account', type: 'text' },
        { key: 'account_name', label: 'Name', type: 'text' }, { key: 'fees', label: 'Fees', type: 'money' }, { key: 'credited', label: 'Credited', type: 'money' },
        { key: 'share', label: 'Distributor share', type: 'money' },
      ];
      return {
        title: 'Distributor share statement', subtitle: `${formatDate(from)} to ${formatDate(to)}`,
        sections: res.rows.map((d) => ({
          title: `${d.distributor_name} (${d.distributor_code})`, columns, rows: byDistributor.get(d.distributor_id) ?? [],
          totals: { fees: d.fees, credited: d.credited, share: d.share },
        })),
        columns, rows: [], totals: { share: res.totals.share },
        notes: [`Total share for the period: ${res.totals.share}. Shares are on fees before tax; credit notes reduce them in proportion.`],
      };
    },
  });

  registerReport({
    code: 'fee-calculation-detail', name: 'Fee calculation detail', category: 'Fees', description: 'How the fee of an account for a period is worked out, line by line',
    roles: ['operations', 'checker', 'fund_manager', 'relationship_manager', 'compliance'], // the same people who may use POST /fees/calculate
    params: PERIOD,
    async run(db, { accountIds, params }) {
      const { from, to } = range(params);
      const calc = await calculateFees(db, { accountIds: accountIds.slice(0, 200), from, to });
      const columns = [
        { key: 'component', label: 'Component', type: 'text' }, { key: 'description', label: 'Description', type: 'text' }, { key: 'basis_amount', label: 'Basis', type: 'money' },
        { key: 'rate_pct', label: 'Rate %', type: 'percent' }, { key: 'days', label: 'Days', type: 'integer' }, { key: 'amount', label: 'Amount', type: 'money' },
        { key: 'working', label: 'Working', type: 'text' },
      ];
      const sections = calc.accounts.map((a) => ({
        title: `${a.account_code} - ${a.account_name}${a.fee_template_name ? ` (${a.fee_template_name})` : ''}`,
        columns,
        rows: [
          ...a.lines.map((l) => ({ ...l, component: COMPONENT_LABEL[l.component], working: l.detail?.formula ?? '' })),
          ...(a.lines.length ? [{ component: 'Tax', description: `GST at ${a.tax_rate_pct}%`, basis_amount: a.subtotal, rate_pct: a.tax_rate_pct, days: null, amount: a.tax, working: 'fees before tax x rate' }] : []),
          ...[a.skipped, ...a.notes].filter(Boolean).map((note) => ({ component: 'Note', description: note, basis_amount: null, rate_pct: null, days: null, amount: null, working: '' })),
        ],
        totals: { amount: a.total },
      }));
      return {
        title: 'Fee calculation detail', subtitle: `${formatDate(from)} to ${formatDate(to)}`, sections, columns, rows: [], totals: { amount: calc.totals.total },
        notes: [accountIds.length > 200 ? 'Only the first 200 accounts of the coverage are shown.' : null, 'A preview: nothing is stored or posted by this report.'].filter(Boolean),
      };
    },
  });
}
