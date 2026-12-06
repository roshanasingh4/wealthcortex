import { beforeAll, describe, expect, it } from 'vitest';
import { query } from '../../db.js';
import { makeAccount, makeFirm, resetDb } from '../../../test/helpers.js';
import { runReport } from '../reports/runner.js';
import { registerFeeReports, taxRegister } from './reports.js';

// The fee tax register puts every document in the month it changes the tax owed.
//   INV/2025-26/0001  Account A, 30 Apr, posted:               10,000 + 18% = 1,800 -> 11,800
//   INV/2025-26/0002  Account B, 30 Apr, posted, run cancelled 20 May:  5,000 + 900 ->  5,900
//   INV/2025-26/0003  Account A, 31 May, draft:                 left out
//   CN/2025-26/0001   against 0001, 10 May:                      1,000 + 180 ->  1,180
//   INV/2025-26/0004  Account C, 30 Apr, posted:                outside the coverage
// April  15,000 / 2,700 / 17,700 (2 documents)
// May    -1,000 - 5,000 = -6,000 / -180 - 900 = -1,080 / -7,080 (2 documents)
// Period  9,000 / 1,620 / 10,620: the tax still owed is 1,800 - 180 = 1,620.
const db = { query };
const admin = { id: null, roles: ['admin'] };
let a; let b; let c;

describe('taxRegister (pure)', () => {
  it('signs credit notes and cancellations, groups by month and adds up', () => {
    const reg = taxRegister([
      { kind: 'credit_note', number: 'CN/1', date: '2025-05-10', taxable: '1000', tax: '180', total: '1180', tax_rate_pct: '18' },
      { kind: 'invoice', number: 'INV/2', date: '2025-04-30', taxable: '5000', tax: '900', total: '5900', tax_rate_pct: '18' },
      { kind: 'invoice', number: 'INV/1', date: '2025-04-30', taxable: '10000', tax: '1800', total: '11800', tax_rate_pct: '18' },
      { kind: 'cancellation', number: 'INV/2', date: '2025-05-20', taxable: '5000', tax: '900', total: '5900', tax_rate_pct: '18' },
    ]);
    expect(reg.months).toEqual([
      { month: 'April 2025', documents: 2, taxable: '15000.0000', tax: '2700.0000', total: '17700.0000' },
      { month: 'May 2025', documents: 2, taxable: '-6000.0000', tax: '-1080.0000', total: '-7080.0000' },
    ]);
    expect(reg.totals).toEqual({ taxable: '9000.0000', tax: '1620.0000', total: '10620.0000' });
    expect(reg.rows.map((r) => [r._style ?? r.kind_label, r.number, r.tax ?? null])).toEqual([
      ['heading', 'April 2025', null],
      ['Invoice', 'INV/1', '1800.0000'],
      ['Invoice', 'INV/2', '900.0000'],
      ['subtotal', 'Total for April 2025', '2700.0000'],
      ['heading', 'May 2025', null],
      ['Credit note', 'CN/1', '-180.0000'],
      ['Invoice cancelled', 'INV/2', '-900.0000'],
      ['subtotal', 'Total for May 2025', '-1080.0000'],
    ]);
    expect(taxRegister([])).toEqual({ rows: [], months: [], totals: { taxable: '0.0000', tax: '0.0000', total: '0.0000' } });
  });
});

describe('fee tax register report', () => {
  beforeAll(async () => {
    await resetDb();
    await makeFirm({ processing_date: '2025-06-30' });
    registerFeeReports();
    a = await makeAccount({ name: 'Account A' });
    b = await makeAccount({ name: 'Account B' });
    c = await makeAccount({ name: 'Account C' });
    const run = async (cancelled = null) => (await query(`
      insert into fee_run (period_from, period_to, components, status, cancelled_at) values ('2025-04-01', '2025-04-30', '{management}', $1, $2) returning id`,
    [cancelled ? 'cancelled' : 'posted', cancelled])).rows[0].id;
    const live = await run();
    const gone = await run('2025-05-20T06:30:00Z');
    const invoice = async (fee_run_id, account, number, date, status, subtotal, tax, posted = true) => (await query(`
      insert into invoice (fee_run_id, account_id, number, period_from, period_to, invoice_date, status, subtotal, tax_rate_pct, tax, total, posted_at)
      values ($1, $2, $3, $4, $4, $4, $5, $6, 18, $7, $6::numeric + $7::numeric, $8) returning id`,
    [fee_run_id, account.id, number, date, status, subtotal, tax, posted ? '2025-05-01T00:00:00Z' : null])).rows[0].id;
    const first = await invoice(live, a, 'INV/2025-26/0001', '2025-04-30', 'posted', '10000', '1800');
    await invoice(gone, b, 'INV/2025-26/0002', '2025-04-30', 'cancelled', '5000', '900');
    await invoice(live, a, 'INV/2025-26/0003', '2025-05-31', 'draft', '7000', '1260', false);
    await invoice(live, c, 'INV/2025-26/0004', '2025-04-30', 'posted', '3000', '540');
    await query("insert into credit_note (invoice_id, number, date, amount, tax, total, reason) values ($1, 'CN/2025-26/0001', '2025-05-10', 1000, 180, 1180, 'Goodwill')", [first]);
  });

  it('lists the documents of the coverage month by month, and the months add up to the period', async () => {
    const out = await runReport(db, 'fee-tax-register', { from: '2025-04-01', to: '2025-06-30', scope_kind: 'firm' }, admin);
    const docs = out.sections.find((s) => s.title === 'Documents');
    const byMonth = out.sections.find((s) => s.title === 'By month');
    // the whole firm: Account C's invoice is in April too
    expect(byMonth.rows.map((r) => [r.month, r.documents, r.tax])).toEqual([['April 2025', 3, '3240.0000'], ['May 2025', 2, '-1080.0000']]);
    expect(docs.rows.filter((r) => !r._style).map((r) => [r.kind_label, r.number, r.reference, r.date])).toEqual([
      ['Invoice', 'INV/2025-26/0001', null, '2025-04-30'],
      ['Invoice', 'INV/2025-26/0002', null, '2025-04-30'],
      ['Invoice', 'INV/2025-26/0004', null, '2025-04-30'],
      ['Credit note', 'CN/2025-26/0001', 'INV/2025-26/0001', '2025-05-10'],
      ['Invoice cancelled', 'INV/2025-26/0002', 'INV/2025-26/0002', '2025-05-20'],
    ]);
  });

  it('one account: 9,000 taxable and 1,620 of tax over the period', async () => {
    await query('update account set owner_id = (select owner_id from account where id = $1) where id = $2', [a.id, b.id]);
    const owner = (await query('select owner_id from account where id = $1', [a.id])).rows[0].owner_id;
    const out = await runReport(db, 'fee-tax-register', { from: '2025-04-01', to: '2025-06-30', scope_kind: 'owner', scope_id: owner }, admin);
    const byMonth = out.sections.find((s) => s.title === 'By month');
    expect(byMonth.rows.map((r) => [r.month, r.documents, r.taxable, r.tax, r.total])).toEqual([
      ['April 2025', 2, '15000.0000', '2700.0000', '17700.0000'],
      ['May 2025', 2, '-6000.0000', '-1080.0000', '-7080.0000'],
    ]);
    expect(byMonth.totals).toEqual({ taxable: '9000.0000', tax: '1620.0000', total: '10620.0000' });
    // a period of May alone has only the two reductions
    const may = await runReport(db, 'fee-tax-register', { from: '2025-05-01', to: '2025-05-31', scope_kind: 'owner', scope_id: owner }, admin);
    expect(may.sections.find((s) => s.title === 'By month').totals).toEqual({ taxable: '-6000.0000', tax: '-1080.0000', total: '-7080.0000' });
  });
});
