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

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthLabel = (date) => `${MONTHS[Number(date.slice(5, 7)) - 1]} ${date.slice(0, 4)}`;

/**
 * The tax register of fee documents, month by month (pure). An invoice counts in the month of its date, a credit note
 * in the month of its own date and a cancelled invoice once more, negative, in the month it was cancelled, because
 * that is when each changes the tax owed.
 * @param docs [{ kind: 'invoice'|'credit_note'|'cancellation', number, date, account_code, account_name, reference?,
 *   tax_rate_pct, taxable, tax, total }] - amounts as positive decimal strings; credit notes and cancellations are
 *   turned negative here
 * @returns { rows (month headings, documents, month subtotals), months: [{ month, documents, taxable, tax, total }],
 *   totals: { taxable, tax, total } } - the months add up to the totals, and the documents of a month to its subtotal
 */
export function taxRegister(docs) {
  const KIND = { invoice: 'Invoice', credit_note: 'Credit note', cancellation: 'Invoice cancelled' };
  const signed = docs.map((d) => {
    const sign = d.kind === 'invoice' ? 1 : -1;
    return { ...d, kind_label: KIND[d.kind], taxable: s4(D(d.taxable).times(sign)), tax: s4(D(d.tax).times(sign)), total: s4(D(d.total).times(sign)) };
  }).sort((a, b) => a.date.localeCompare(b.date) || String(a.number).localeCompare(String(b.number)) || a.kind.localeCompare(b.kind));
  const rows = [];
  const months = [];
  for (const doc of signed) {
    const month = doc.date.slice(0, 7);
    if (months[months.length - 1]?.key !== month) {
      if (months.length) rows.push(subtotalRow(months[months.length - 1]));
      months.push({ key: month, month: monthLabel(doc.date), documents: 0, docs: [] });
      rows.push({ number: monthLabel(doc.date), _style: 'heading' });
    }
    const m = months[months.length - 1];
    m.documents += 1;
    m.docs.push(doc);
    rows.push(doc);
  }
  if (months.length) rows.push(subtotalRow(months[months.length - 1]));
  return {
    rows,
    months: months.map((m) => ({ month: m.month, documents: m.documents, taxable: total(m.docs, 'taxable'), tax: total(m.docs, 'tax'), total: total(m.docs, 'total') })),
    totals: { taxable: total(signed, 'taxable'), tax: total(signed, 'tax'), total: total(signed, 'total') },
  };
}
function subtotalRow(m) {
  return { number: `Total for ${m.month}`, taxable: total(m.docs, 'taxable'), tax: total(m.docs, 'tax'), total: total(m.docs, 'total'), _style: 'subtotal' };
}

/** Fee documents that change the tax owed in a period, for taxRegister. */
async function taxDocuments(db, accountIds, from, to) {
  return many(db, `
    select 'invoice' as kind, i.number, i.invoice_date as date, a.code as account_code, a.name as account_name, null as reference,
      i.tax_rate_pct, i.subtotal as taxable, i.tax, i.total
    from invoice i join account a on a.id = i.account_id
    where i.account_id = any($1) and i.posted_at is not null and i.status in ('posted', 'cancelled') and i.invoice_date between $2 and $3
    union all
    select 'credit_note', c.number, c.date, a.code, a.name, i.number, i.tax_rate_pct, c.amount, c.tax, c.total
    from credit_note c join invoice i on i.id = c.invoice_id join account a on a.id = i.account_id
    where i.account_id = any($1) and c.date between $2 and $3
    union all
    select 'cancellation', i.number, r.cancelled_at::date, a.code, a.name, i.number, i.tax_rate_pct, i.subtotal, i.tax, i.total
    from invoice i join fee_run r on r.id = i.fee_run_id join account a on a.id = i.account_id
    where i.account_id = any($1) and i.posted_at is not null and i.status = 'cancelled' and r.cancelled_at is not null
      and r.cancelled_at::date between $2 and $3`, [accountIds, from, to]);
}

export function registerFeeReports() {
  registerReport({
    code: 'fee-tax-register', name: 'Fee tax register', category: 'Fees',
    description: 'Tax charged on fees month by month: invoices posted, credit notes and cancelled invoices, each in the month it changes the tax owed',
    params: PERIOD,
    async run(db, { accountIds, params }) {
      const { from, to } = range(params);
      const reg = taxRegister(await taxDocuments(db, accountIds, from, to));
      return {
        title: 'Fee tax register', subtitle: `${formatDate(from)} to ${formatDate(to)}`,
        sections: [
          {
            title: 'Documents',
            columns: [
              { key: 'number', label: 'Document', type: 'text' }, { key: 'kind_label', label: 'Kind', type: 'text' }, { key: 'date', label: 'Date', type: 'date' },
              { key: 'reference', label: 'Against invoice', type: 'text' }, { key: 'account_code', label: 'Account', type: 'text' }, { key: 'account_name', label: 'Name', type: 'text' },
              { key: 'tax_rate_pct', label: 'Tax rate %', type: 'percent' }, { key: 'taxable', label: 'Taxable value', type: 'money' }, { key: 'tax', label: 'Tax', type: 'money' },
              { key: 'total', label: 'Total', type: 'money' },
            ],
            rows: reg.rows, totals: reg.totals,
          },
          {
            title: 'By month',
            columns: [
              { key: 'month', label: 'Month', type: 'text' }, { key: 'documents', label: 'Documents', type: 'integer' }, { key: 'taxable', label: 'Taxable value', type: 'money' },
              { key: 'tax', label: 'Tax', type: 'money' }, { key: 'total', label: 'Total', type: 'money' },
            ],
            rows: reg.months, totals: reg.totals,
          },
        ],
        notes: [
          'An invoice counts when it is posted, in the month of its date; drafts are left out. A credit note counts in the month of its own date. An invoice whose run was cancelled after posting appears again, negative, in the month of the cancellation.',
          'One tax rate per invoice; there is no split by place of supply.',
        ],
      };
    },
  });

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
