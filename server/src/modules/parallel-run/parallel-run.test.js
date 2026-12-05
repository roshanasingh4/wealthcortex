import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query } from '../../db.js';
import { api, closeDb, createUser, getApp, loginAs, makePrice, postTxn, resetDb, seedBasics } from '../../../test/helpers.js';
import { resolveAccounts } from '../../lib/coverage.js';
import { DATASETS, mapTxnType } from './datasets.js';
import { corporateActionRatio, within, tolerancesOf } from './compare.js';
import { parseDataset, readMatrix } from './tabular.js';
import { schemaName, withWorkspace, workspaceExists } from './workspace.js';

// An invented book as another system might export it, quirks included.
const TRANSACTIONS = `Transaction statement,,,,,,,,
Client: PMS001,,,,,,,,
,,,,,,,,
Account,Txn Date,Settlement Date,Transaction Type,Scrip Name,Qty,Rate,Brokerage,STT
PMS001,02/04/2024,,Purchase,Alpha Industries,100,500.00,50,50
PMS001,10/04/2024,,Purchase,Alpha Industries,100,600.00,60,60
Sub Total,,,,,200,,110,110
Account,Txn Date,Settlement Date,Transaction Type,Scrip Name,Qty,Rate,Brokerage,STT
PMS001,15-May-2024,,Sale,Alpha Industries,(100),700.00,70,70
PMS001,20/05/2024,,Purchase,Beta Mills,50,200.00,,
PMS001,21/05/2024,,Purchase,Delta Foods,20,100.00,,
PMS001,28/06/2024,02/07/2024,Purchase,Gamma Power,10,"1,000.00",,
,,,,,,,,
Grand Total,,,,,,,,
`;
const FEES = `Account,Txn Date,Transaction Type,Amount,GST
PMS001,30/06/2024,Management Fee,"1,000.00",180
`;
const CASH = 'Account,As on,Balance\nPMS001,01/04/2024,"10,00,000.00"\n';
const PRICES = `Scrip Name,Date,Closing Price
Alpha Industries,30/06/2024,650
Beta Mills,30/06/2024,210
Delta Foods,28/06/2024,108
Delta Foods,30/06/2024,110
Gamma Power,30/06/2024,1000
`;
// Reported by the other system as of 30 June 2024, with differences planted on purpose:
//  Alpha: cost without brokerage and tax (60,000 against 60,120)
//  Beta:  100 held against 50 (a 1:1 bonus that is not in the transactions)
//  Delta: valued at the price of 28 June (108) instead of 30 June (110)
//  Gamma: agrees
const holdings = (beta) => `Holding statement as on 30/06/2024,,,,,
Account,As on,Scrip Name,Qty,Cost,Market Value
PMS001,30/06/2024,Alpha Industries,100,"60,000.00","65,000.00"
PMS001,30/06/2024,Beta Mills,${beta},"10,000.00","${beta === 100 ? '21,000.00' : '10,500.00'}"
PMS001,30/06/2024,Delta Foods,20,"2,000.00","2,160.00"
PMS001,30/06/2024,Gamma Power,10,"10,000.00","10,000.00"
Total,,,,"82,000.00",
`;
// Cash here: 1,000,000 - 50,100 - 60,120 + 69,860 - 10,000 - 2,000 - 10,000 - 1,180 = 936,460. The other system
// goes by settlement date, so the Gamma purchase (settling 2 July) is not out yet: 946,460.
const REF_CASH = 'Account,As on,Cash Balance\nPMS001,30/06/2024,"9,46,460.00"\n';
// Realised gain on the Alpha sale: FIFO 69,860 - 50,100 = 19,760; the other system matched the latest lot: 69,860 - 60,120 = 9,740.
const REF_REALISED = 'Account,From,To,Realised Gain\nPMS001,01/04/2024,30/06/2024,"9,740.00"\n';
const REF_FEES = 'Account,From,To,Fee\nPMS001,01/04/2024,30/06/2024,"1,000.00"\n';
const REF_RETURNS = 'Account,From,To,TWR\nPMS001,01/04/2024,30/06/2024,1.25\n';

let admin; let live; let liveCounts;
const counts = async () => (await query(`select (select count(*) from account) as accounts, (select count(*) from txn) as txns, (select count(*) from tax_lot) as lots,
  (select count(*) from security) as securities, (select count(*) from price) as prices, (select count(*) from owner) as owners, (select count(*) from family_group) as groups,
  (select count(*) from ledger_entry) as ledger, (select count(*) from account_value_daily) as daily, (select count(*) from income_accrual) as accruals`)).rows[0];

async function upload(client, runId, dataset, body, extra = {}) {
  const app = await getApp();
  const { default: request } = await import('supertest');
  let r = request(app).post(runId ? `/api/parallel-runs/${runId}/files` : '/api/parallel-runs/inspect').set('Authorization', `Bearer ${client.token}`).field('dataset', dataset);
  for (const [k, v] of Object.entries(extra)) r = r.field(k, typeof v === 'string' ? v : JSON.stringify(v));
  return r.attach('file', Buffer.from(body, 'utf8'), `${dataset}.csv`);
}

beforeAll(async () => {
  await resetDb();
  for (const { nspname } of (await query("select nspname from pg_namespace where nspname like 'prw\\_%'")).rows) await query(`drop schema "${nspname}" cascade`);
  live = await seedBasics();
  await postTxn({ account_id: live.account.id, type: 'DEPOSIT', trade_date: '2024-05-01', gross_amount: '500000' });
  await postTxn({ account_id: live.account.id, type: 'BUY', security_id: live.equity.id, trade_date: '2024-05-02', quantity: '10', price: '100' });
  await makePrice(live.equity.id, '2024-05-02', '100');
  admin = await api();
  liveCounts = await counts();
});
afterAll(closeDb);

describe('reading exports', () => {
  it('finds the heading row under title lines and skips repeated headings, subtotals and blank lines', async () => {
    const { rows } = await readMatrix(Buffer.from(TRANSACTIONS));
    const p = parseDataset(rows, DATASETS.transactions);
    expect(p.header_row).toBe(4);
    expect(p.mapping).toMatchObject({ account: 'Account', date: 'Txn Date', type: 'Transaction Type', security: 'Scrip Name', quantity: 'Qty', price: 'Rate', brokerage: 'Brokerage', taxes: 'STT' });
    expect(p.records).toHaveLength(6);
    expect(p.skipped.map((s) => [s.row_no, s.reason])).toEqual([[7, 'Total or subtotal row'], [8, 'Repeated heading row'], [14, 'Total or subtotal row']]);
    expect(p.errors).toEqual([]);
    // 15-May-2024, a quantity in brackets and a price with a thousands separator
    expect(p.records[2]).toMatchObject({ row_no: 9, date: '2024-05-15', quantity: '-100', price: '700' });
    expect(p.records[5]).toMatchObject({ date: '2024-06-28', settle_date: '2024-07-02', price: '1000' });
  });

  it('reports a cell it cannot read against its row, and reads Indian digit grouping', async () => {
    const p = parseDataset((await readMatrix(Buffer.from('Account,As on,Balance\nA1,31/04/2024,100\nA1,30/04/2024,"12,34,567.50"\n'))).rows, DATASETS.ref_cash);
    expect(p.errors).toEqual([expect.objectContaining({ row_no: 2, field: 'as_of' })]);
    expect(p.records[1]).toMatchObject({ as_of: '2024-04-30', balance: '1234567.5' });
  });

  it('maps the other system\'s transaction wording', () => {
    expect(['Purchase', 'SALE', 'Bonus shares', 'TDS on dividend', 'Dividend received', 'Capital infusion', 'Management Fee', 'Stock transfer in', 'Something else'].map((t) => mapTxnType(t)))
      .toEqual(['BUY', 'SELL', 'CA_IN', 'TDS', 'DIVIDEND', 'DEPOSIT', 'MGMT_FEE', 'SEC_IN', null]);
    expect(mapTxnType('Something else', { 'something else': 'expense' })).toBe('EXPENSE');
  });
});

describe('tolerances and ratios', () => {
  it('a figure matches within the absolute or the relative tolerance', () => {
    const tol = tolerancesOf({ tolerances: { cost: { abs: '0.5', rel: '0.001' } } });
    expect(within('1000', '1000.4', tol.cost)).toBe(true);
    expect(within('1000', '1000.9', tol.cost)).toBe(true); // 0.09% of 1,000
    expect(within('1000', '1001.1', tol.cost)).toBe(false);
    expect(tol.quantity.abs.toString()).toBe('0.0005'); // default kept
  });

  it('recognises a corporate-action ratio only when it is exact', () => {
    expect(corporateActionRatio('100', '50')).toMatchObject({ ratio: '2' });
    expect(corporateActionRatio('150', '100').text).toMatch(/1:2 bonus/);
    expect(corporateActionRatio('103', '50')).toBeNull();
  });
});

describe('a parallel run end to end', () => {
  let runId; let results;
  const find = (metric, security = null) => results.find((r) => r.metric === metric && (security === null || r.security === security));

  it('inspects a file before it is loaded and saves the mapping as a profile', async () => {
    const res = await upload(admin, null, 'transactions', TRANSACTIONS);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ header_row: 4, rows: 6, skipped_count: 3, error_count: 0, unmapped_required: [] });
    const p = await admin.post('/api/parallel-runs/profiles', { name: 'Old system transactions', dataset: 'transactions', mapping: res.body.mapping });
    expect(p.status).toBe(201);
    expect((await admin.get('/api/parallel-runs/profiles', { dataset: 'transactions' })).body).toHaveLength(1);
  });

  it('loads the book and the reported results, runs, and explains each planted difference from the data', async () => {
    const run = await admin.post('/api/parallel-runs', { name: 'June 2024 trial', source_system: 'Old system', opening_date: '2024-04-01' });
    expect(run.status).toBe(201);
    runId = run.body.id;
    expect((await admin.post(`/api/parallel-runs/${runId}/run`, {})).status).toBe(422); // nothing loaded yet
    for (const [dataset, body, extra] of [['cash', CASH], ['transactions', TRANSACTIONS], ['transactions', FEES, { replace: 'false' }], ['prices', PRICES], ['ref_holdings', holdings(100)],
      ['ref_cash', REF_CASH], ['ref_realised', REF_REALISED], ['ref_fees', REF_FEES], ['ref_returns', REF_RETURNS]]) {
      const res = await upload(admin, runId, dataset, body, extra);
      expect(res.status, `${dataset}: ${JSON.stringify(res.body)}`).toBe(201);
    }
    const done = await admin.post(`/api/parallel-runs/${runId}/run`, {});
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ status: 'compared', stale: false });
    expect(done.body.summary.loaded).toMatchObject({ accounts: 1, securities: 4, transactions: 8, prices: 5, rejected: 0 });
    results = (await admin.get(`/api/parallel-runs/${runId}/results`, { pageSize: 500 })).body.rows;

    // Alpha: quantity and market value agree; cost differs by exactly the charges on the lot still held.
    expect(find('quantity', 'Alpha Industries')).toMatchObject({ status: 'match', reference: '100', computed: '100' });
    expect(find('market_value', 'Alpha Industries')).toMatchObject({ status: 'match' });
    expect(find('cost', 'Alpha Industries')).toMatchObject({ status: 'break', reference: '60000', computed: '60120', difference: '120', cause: 'charges_in_cost' });
    // Beta: twice the quantity, and no corporate action among the transactions.
    expect(find('quantity', 'Beta Mills')).toMatchObject({ status: 'break', difference: '-50', cause: 'corporate_action_not_applied' });
    expect(find('quantity', 'Beta Mills').cause_detail).toMatch(/exactly 2 times/);
    expect(find('market_value', 'Beta Mills')).toMatchObject({ status: 'break', cause: 'follows_quantity' });
    // Delta: valued at the price of another date.
    expect(find('market_value', 'Delta Foods')).toMatchObject({ status: 'break', reference: '2160', computed: '2200', cause: 'price_difference' });
    expect(find('market_value', 'Delta Foods').cause_detail).toMatch(/price loaded for 2024-06-28/);
    expect(find('quantity', 'Gamma Power')).toMatchObject({ status: 'match' });
    // Cash: the difference is the trade that had not settled.
    expect(find('cash')).toMatchObject({ status: 'break', reference: '946460', computed: '936460', cause: 'trade_vs_settlement_date' });
    // Realised gain: the reference figure is the gain under last in, first out.
    expect(find('realised_total')).toMatchObject({ status: 'break', reference: '9740', computed: '19760', cause: 'lot_method_differs' });
    expect(find('realised_total').cause_detail).toMatch(/last in, first out/);
    // Fees: the reference is before tax.
    expect(find('fees')).toMatchObject({ status: 'break', reference: '1000', computed: '1180', cause: 'fee_tax_basis' });
    expect(find('twr').computed).toMatch(/^-?\d+(\.\d+)?$/);

    const summary = (await admin.get(`/api/parallel-runs/${runId}`)).body.summary;
    expect(summary.total).toBe(results.length);
    expect(summary.by_cause).toMatchObject({ charges_in_cost: 1, corporate_action_not_applied: 1, price_difference: 1, trade_vs_settlement_date: 1, lot_method_differs: 1, fee_tax_basis: 1 });
    expect(Number(summary.matched_pct)).toBeGreaterThan(0);
    const onlyBreaks = (await admin.get(`/api/parallel-runs/${runId}/results`, { status: 'breaks', cause: 'price_difference' })).body;
    expect(onlyBreaks.rows.map((r) => r.security)).toEqual(['Delta Foods']);
  });

  it('isolation: the book exists only in the run\'s own schema; live tables, coverage and firm totals are untouched', async () => {
    expect(await counts()).toEqual(liveCounts);
    expect(await resolveAccounts({ query }, null, 'firm')).toEqual([live.account.id]);
    expect((await query("select count(*)::int as n from account where name = 'PMS001'")).rows[0].n).toBe(0);
    expect((await query("select count(*)::int as n from security where name in ('Alpha Industries', 'Beta Mills', 'Delta Foods', 'Gamma Power') and id <> $1", [live.equity.id])).rows[0].n).toBe(0);
    const firmValue = await admin.get('/api/valuation/accounts', { scope_kind: 'firm', as_of: '2024-06-30' });
    expect(firmValue.body.rows.map((r) => r.account_id)).toEqual([live.account.id]);
    // ...while the workspace holds the whole book, and sees nothing of the live one.
    const inside = await withWorkspace(schemaName(runId), async (ws) => ({
      accounts: (await ws.query('select name from account')).rows.map((r) => r.name),
      txns: (await ws.query("select count(*)::int as n from txn where status = 'posted'")).rows[0].n,
      path: (await ws.query('show search_path')).rows[0].search_path,
      live: (await ws.query('select count(*)::int as n from security where id = $1 and name = $2', [live.equity.id, 'never'])).rows[0].n,
    }));
    expect(inside).toMatchObject({ accounts: ['PMS001'], txns: 8, path: schemaName(runId), live: 0 });
    await expect(withWorkspace('public', async () => 1)).rejects.toThrow(/workspace/);
  });

  it('drills down to both sides of a figure', async () => {
    const cost = find('cost', 'Alpha Industries');
    const d = (await admin.get(`/api/parallel-runs/${runId}/results/${cost.id}`)).body;
    expect(d.reference.rows[0]).toMatchObject({ row_no: 3, raw: { 'Scrip Name': 'Alpha Industries', Cost: '60,000.00' } });
    expect(d.computed.kind).toBe('holding');
    expect(d.computed.lots.map((l) => [l.acquired_date, l.quantity, l.cost])).toEqual([['2024-04-10', '100.000000', '60120.0000']]);
    expect(d.computed.transactions.map((t) => t.type_code)).toEqual(['BUY', 'BUY', 'SELL']);
    const gain = (await admin.get(`/api/parallel-runs/${runId}/results/${find('realised_total').id}`)).body;
    expect(gain.computed.closures.map((c) => [c.buy_date, c.sell_date, c.gain, c.term])).toEqual([['2024-04-02', '2024-05-15', '19760.0000', 'short']]);
    expect((await admin.get(`/api/parallel-runs/${runId}/results/${find('cash').id}`)).body.computed.transactions.length).toBe(8);
    expect((await admin.get(`/api/parallel-runs/${runId}/results/987654`)).status).toBe(404);
  });

  it('exports the comparison as CSV and XLSX, with cells guarded against formulas', async () => {
    const csv = await admin.get(`/api/parallel-runs/${runId}/export`);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-disposition']).toMatch(/attachment; filename="parallel-run-\d+\.csv"/);
    expect(csv.text).toMatch(/Account,Security,As of,Period from,Figure,Reference,WealthCortex,Difference,Result,Likely cause,Why/);
    expect(csv.text).toMatch(/PMS001,Delta Foods,2024-06-30,,Market value,2160,2200,40,Differs,Price difference/);
    expect(csv.text).toMatch(/,100,50,-50,Differs/); // a negative number stays a number
    const xlsx = await admin.get(`/api/parallel-runs/${runId}/export`, { format: 'xlsx' }).buffer(true).parse((res, cb) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); });
    expect(xlsx.body.subarray(0, 2).toString()).toBe('PK');
  });

  it('sign-off needs a comment, a current comparison and a second person; a re-run after fixing data supersedes it', async () => {
    expect((await admin.post(`/api/parallel-runs/${runId}/sign-off`, { comment: 'ok' })).status).toBe(400);
    expect((await admin.post(`/api/parallel-runs/${runId}/sign-off`, { comment: 'Reviewed every difference with operations' })).status).toBe(422); // ran it themselves
    const checker = await loginAs('checker');
    const signed = await checker.post(`/api/parallel-runs/${runId}/sign-off`, { comment: 'Reviewed: six differences, each explained and accepted' });
    expect(signed.status).toBe(201);
    expect(signed.body).toMatchObject({ status: 'signed_off' });
    expect(signed.body.signoffs[0]).toMatchObject({ superseded: false, summary: { breaks: expect.any(Number) } });
    expect((await admin.delete(`/api/parallel-runs/${runId}`)).status).toBe(422); // a signed-off run is a record

    // The reference holding of Beta is corrected to 50 and the comparison run again.
    expect((await upload(admin, runId, 'ref_holdings', holdings(50))).status).toBe(201);
    const stale = (await admin.get(`/api/parallel-runs/${runId}`)).body;
    expect(stale.stale).toBe(true);
    expect((await checker.post(`/api/parallel-runs/${runId}/sign-off`, { comment: 'Signing the corrected file without a re-run' })).status).toBe(422);
    const before = stale.summary.breaks;
    const again = (await admin.post(`/api/parallel-runs/${runId}/run`, {})).body;
    expect(again.summary.breaks).toBe(before - 2); // Beta quantity and market value now agree
    expect(again.signoffs[0].superseded).toBe(true);
    expect(again.summary.by_cause.corporate_action_not_applied).toBeUndefined();
    expect(await counts()).toEqual(liveCounts);
  });

  it('a row the posting service refuses is left out, reported, and named as the cause of the difference it leaves', async () => {
    const run = (await admin.post('/api/parallel-runs', { name: 'Short sale' })).body;
    await upload(admin, run.id, 'cash', CASH);
    await upload(admin, run.id, 'transactions', `Account,Date,Type,Security,Qty,Rate
PMS001,02/04/2024,Buy,Alpha Industries,100,500
PMS001,03/04/2024,Sell,Alpha Industries,150,510
PMS001,04/04/2024,Wibble,Alpha Industries,1,1
`);
    await upload(admin, run.id, 'ref_holdings', 'Account,As on,Security,Qty\nPMS001,30/04/2024,Alpha Industries,0\n');
    const done = (await admin.post(`/api/parallel-runs/${run.id}/run`, {})).body;
    expect(done.summary.loaded).toMatchObject({ transactions: 2, rejected: 2 });
    expect(done.issues.map((i) => [i.row_no, i.severity])).toEqual([[4, 'rejected'], [3, 'rejected']]);
    expect(done.issues[0]).toMatchObject({ unmapped_type: 'Wibble' });
    expect(done.issues[1].message).toMatch(/exceeds the quantity held/);
    const rows = (await admin.get(`/api/parallel-runs/${run.id}/results`)).body.rows;
    expect(rows[0]).toMatchObject({ metric: 'quantity', status: 'break', cause: 'missing_transaction' });
    // Mapping the unknown wording and running again posts that row too.
    await admin.put(`/api/parallel-runs/${run.id}`, { settings: { type_map: { wibble: 'BUY' } } });
    expect((await admin.post(`/api/parallel-runs/${run.id}/run`, {})).body.summary.loaded).toMatchObject({ transactions: 3, rejected: 1 });
    expect((await admin.delete(`/api/parallel-runs/${run.id}`)).status).toBe(204);
    expect(await workspaceExists(schemaName(run.id))).toBe(false);
  });
});

describe('who may use it', () => {
  it('only firm-wide users in the operations, checker, compliance and admin roles', async () => {
    for (const role of ['viewer', 'dealer', 'relationship_manager', 'fund_manager']) {
      const c = await loginAs(role);
      expect((await c.get('/api/parallel-runs')).status, role).toBe(403);
      expect((await c.post('/api/parallel-runs', { name: 'x' })).status, role).toBe(403);
    }
    const compliance = await loginAs('compliance');
    expect((await compliance.get('/api/parallel-runs')).status).toBe(200);
    expect((await compliance.post('/api/parallel-runs', { name: 'x' })).status).toBe(403);
    const ops = await loginAs('operations');
    expect((await ops.post('/api/parallel-runs/1/sign-off', { comment: 'Looks fine to me, signing' })).status).toBe(403);
    // An operations user whose access is limited to some clients gets nothing.
    await query("insert into user_scope (user_id, scope_kind, scope_id) values ($1, 'account', $2)", [ops.user.id, live.account.id]);
    const limited = await loginAs('operations');
    await query("insert into user_scope (user_id, scope_kind, scope_id) values ($1, 'account', $2)", [limited.user.id, live.account.id]);
    expect((await limited.get('/api/parallel-runs')).status).toBe(403);
    expect((await limited.get('/api/parallel-runs/1/results')).status).toBe(403);
  });

  it('refuses a file that is not a spreadsheet and input that is not valid', async () => {
    const run = (await admin.post('/api/parallel-runs', { name: 'Checks' })).body;
    const app = await getApp();
    const { default: request } = await import('supertest');
    const bad = await request(app).post(`/api/parallel-runs/${run.id}/files`).set('Authorization', `Bearer ${admin.token}`).field('dataset', 'cash').attach('file', Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0, 1, 2]), 'x.csv');
    expect(bad.status).toBe(400);
    expect((await upload(admin, run.id, 'nonsense', CASH)).status).toBe(400);
    expect((await upload(admin, run.id, 'ref_cash', 'Name,Thing\nx,y\n')).status).toBe(400);
    expect((await admin.post('/api/parallel-runs', { name: '' })).status).toBe(400);
    expect((await admin.put(`/api/parallel-runs/${run.id}`, { tolerances: { cost: { abs: '-1' } } })).status).toBe(400);
    expect((await admin.put(`/api/parallel-runs/${run.id}`, { settings: { type_map: { x: 'DROP' } } })).status).toBe(400);
    expect((await admin.get('/api/parallel-runs/abc')).status).toBe(404);
    void createUser;
  });
});
