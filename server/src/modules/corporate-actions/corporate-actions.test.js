import { beforeAll, describe, expect, it } from 'vitest';
import { pool, query } from '../../db.js';
import { getReport } from '../../lib/reports.js';
import {
  api, loginAs, makeAccount, makeBond, makeOwner, makeSecurity, postTxn, resetDb, seedBasics,
} from '../../../test/helpers.js';
import { applyCorporateAction, dueCorporateActions, entitlements, reverseCorporateAction } from './service.js';
import { cashOf, ledgerBalances, makeCorporateAction, openLotsOf } from './testing.js';

let admin; let checker; let viewer;
const user = () => admin.user;
const lotView = (lots) => lots.map((l) => [l.quantity, l.cost, l.cost_per_unit, l.acquired_date]);

/** A fresh active account with 10,00,000 of cash deposited on 1 Apr 2024. */
async function fundedAccount(o = {}) {
  const account = await makeAccount({ owner_id: (await makeOwner()).id, ...o });
  await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2024-04-01', gross_amount: '1000000' });
  return account;
}
const buy = (account, security, trade_date, quantity, price, o = {}) => postTxn({ account_id: account.id, type: 'BUY', security_id: security.id, trade_date, quantity, price, ...o });

beforeAll(async () => {
  await resetDb();
  await seedBasics();
  admin = await api();
  checker = await loginAs('checker');
  viewer = await loginAs('viewer');
});

describe('maker-checker, entitlement, apply and reverse over HTTP', () => {
  let account; let other; let equity; let id;

  beforeAll(async () => {
    equity = await makeSecurity({ name: 'Borealis Mills', face_value: '10' });
    account = await fundedAccount({ name: 'Dividend account' });
    other = await fundedAccount({ name: 'Second holder' });
    await buy(account, equity, '2024-05-02', '200', '50');
    await buy(other, equity, '2024-05-03', '40', '50');
    // Bought on the ex-date: not entitled.
    await buy(other, equity, '2025-01-15', '60', '55');
  });

  it('rejects a dividend without a rate or dates', async () => {
    const res = await admin.post('/api/corporate-actions', { security_id: equity.id, kind: 'dividend' });
    expect(res.status).toBe(400);
    expect(res.body.error.details.map((d) => d.path).sort()).toEqual(['ex_date', 'rate']);
  });

  it('creates a draft that cannot be applied until a checker approves it', async () => {
    const created = await admin.post('/api/corporate-actions', { security_id: equity.id, kind: 'dividend', ex_date: '2025-01-15', payment_date: '2025-01-31', rate: '2.5', tds_rate: '10' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ status: 'draft', approval_status: 'pending', kind: 'dividend' });
    id = created.body.id;
    expect((await admin.post(`/api/corporate-actions/${id}/apply`)).status).toBe(422);
    expect((await admin.post(`/api/corporate-actions/${id}/approve`)).status).toBe(403);
    const approved = await checker.post(`/api/corporate-actions/${id}/approve`);
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ status: 'approved', approval_status: 'approved' });
  });

  it('previews the entitlement per account without writing anything', async () => {
    const res = await viewer.get(`/api/corporate-actions/${id}/entitlements`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ holding_date: '2025-01-14', posting_date: '2025-01-31' });
    // 200 x 2.50 = 500, tax 50; 40 x 2.50 = 100, tax 10 (the 60 bought on the ex-date do not count)
    expect(res.body.rows.map((r) => [r.account_id, r.holding, r.cash, r.tds, r.net_cash, r.application_status])).toEqual([
      [account.id, '200.000000', '500.0000', '50.0000', '450.0000', null],
      [other.id, '40.000000', '100.0000', '10.0000', '90.0000', null],
    ].sort((a, b) => res.body.rows.findIndex((r) => r.account_id === a[0]) - res.body.rows.findIndex((r) => r.account_id === b[0])));
    expect(res.body.totals).toMatchObject({ accounts: 2, to_apply: 2, cash: '600.0000', tds: '60.0000', net_cash: '540.0000' });
    expect((await query('select count(*)::int as n from corporate_action_application')).rows[0].n).toBe(0);
  });

  it('applies to every holder, needs admin or operations, and is idempotent', async () => {
    expect((await viewer.post(`/api/corporate-actions/${id}/apply`)).status).toBe(403);
    const before = await cashOf(account.id);
    const res = await admin.post(`/api/corporate-actions/${id}/apply`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'applied', applied: 2, failed: 0 });
    // 500 dividend less 50 tax
    expect(Number(await cashOf(account.id)) - Number(before)).toBe(450);
    const txns = (await query(`
      select tt.code, t.trade_date, t.gross_amount, t.net_amount, t.source, t.source_ref from txn t join txn_type tt on tt.id = t.txn_type_id
      where t.account_id = $1 and t.source = 'corporate_action' order by t.id`, [account.id])).rows;
    expect(txns).toEqual([
      { code: 'DIVIDEND', trade_date: '2025-01-31', gross_amount: '500.0000', net_amount: '500.0000', source: 'corporate_action', source_ref: String(id) },
      { code: 'TDS', trade_date: '2025-01-31', gross_amount: '50.0000', net_amount: '-50.0000', source: 'corporate_action', source_ref: String(id) },
    ]);

    const again = await admin.post(`/api/corporate-actions/${id}/apply`);
    expect(again.body).toMatchObject({ status: 'applied', applied: 0 });
    expect((await query("select count(*)::int as n from txn where source = 'corporate_action' and source_ref = $1", [String(id)])).rows[0].n).toBe(4);

    const apps = await viewer.get(`/api/corporate-actions/${id}/applications`);
    expect(apps.body.rows.map((r) => [r.account_code, r.status, r.txn_ids.length, r.result.cash])).toEqual(
      [[account.code, 'applied', 2, '500.0000'], [other.code, 'applied', 2, '100.0000']].sort((a, b) => a[0].localeCompare(b[0])));
  });

  it('an applied action can no longer be edited', async () => {
    expect((await admin.put(`/api/corporate-actions/${id}`, { rate: '3' })).status).toBe(422);
  });

  it('appears in the filtered list with its security and counts', async () => {
    const res = await viewer.get('/api/corporate-actions/search', { kind: 'dividend', status: 'applied', security_id: equity.id, from: '2025-01-01', to: '2025-01-31' });
    expect(res.body.total).toBe(1);
    expect(res.body.rows[0]).toMatchObject({ id, security_name: 'Borealis Mills', kind_label: 'Cash dividend', accounts_applied: 2, accounts_failed: 0, posting_date: '2025-01-31' });
    expect((await viewer.get('/api/corporate-actions/search', { from: '2025-02-01' })).body.rows.some((r) => r.id === id)).toBe(false);
  });

  it('reports the entitlements and what was applied in a period', async () => {
    const accountIds = [account.id, other.id];
    const ent = await getReport('corporate-action-entitlements').run(pool, { accountIds, params: { corporate_action_id: id } });
    expect(ent.rows).toHaveLength(2);
    expect(ent.totals).toMatchObject({ cash: '600.0000', net_cash: '540.0000' });
    const applied = await getReport('corporate-actions-applied').run(pool, { accountIds: [account.id], params: { from: '2025-01-01', to: '2025-01-31' } });
    expect(applied.rows.map((r) => [r.date, r.kind_label, r.account_code, r.cash, r.transactions])).toEqual([['2025-01-31', 'Cash dividend', account.code, '500.0000', 2]]);
    expect(applied.totals).toEqual({ cash: '500.0000', tds: '50.0000', net_cash: '450.0000' });
  });

  it('reverses with a reason, restoring cash', async () => {
    const before = await cashOf(account.id);
    expect((await admin.post(`/api/corporate-actions/${id}/reverse`, {})).status).toBe(400);
    const res = await admin.post(`/api/corporate-actions/${id}/reverse`, { reason: 'Wrong rate announced' });
    expect(res.body).toMatchObject({ status: 'reversed', reversed: 2, failed: 0 });
    expect(Number(before) - Number(await cashOf(account.id))).toBe(450);
    expect((await query("select count(*)::int as n from txn where source = 'corporate_action' and source_ref = $1 and status = 'posted'", [String(id)])).rows[0].n).toBe(0);
    expect((await viewer.get(`/api/corporate-actions/${id}`)).body).toMatchObject({ status: 'reversed', reversal_reason: 'Wrong rate announced' });
    expect((await admin.post(`/api/corporate-actions/${id}/reverse`, { reason: 'again' })).status).toBe(422);
  });
});

describe('bonus', () => {
  it('adds zero-cost lots held from the allotment date, so a sale soon after is short term on the bonus units', async () => {
    const equity = await makeSecurity({ name: 'Cobalt Foods' });
    const account = await fundedAccount();
    await buy(account, equity, '2024-04-10', '100', '100');
    await buy(account, equity, '2024-12-20', '51', '120');
    const ca = await makeCorporateAction({ security_id: equity.id, kind: 'bonus', ex_date: '2025-01-15', ratio_old: 2, ratio_new: 1, fraction_handling: 'cash', fraction_rate: 130 });
    // 151 x 1/2 = 75.5: 50 on the first lot, 25 on the second (25.5 rounded down), half a unit paid at 130 = 65
    const res = await applyCorporateAction(pool, ca.id, user());
    expect(res).toMatchObject({ status: 'applied', applied: 1 });
    expect(lotView(await openLotsOf(account.id, equity.id))).toEqual([
      ['100.000000', '10000.0000', '100.0000000000', '2024-04-10'],
      ['51.000000', '6120.0000', '120.0000000000', '2024-12-20'],
      ['50.000000', '0.0000', '0.0000000000', '2025-01-15'],
      ['25.000000', '0.0000', '0.0000000000', '2025-01-15'],
    ]);
    const app = (await query('select * from corporate_action_application where corporate_action_id = $1', [ca.id])).rows[0];
    expect(app).toMatchObject({ status: 'applied', entitled_quantity: '75.000000' });
    expect(app.result).toMatchObject({ fraction: '0.500000', fraction_cash: '65.0000' });

    // First in, first out by acquisition date: the April 2024 lot (375 days, long term), then the December 2024 lot
    // (121 days, short term). The bonus units, allotted on 15 January 2025, are the last to go.
    const sale = await postTxn({ account_id: account.id, type: 'SELL', security_id: equity.id, trade_date: '2025-04-20', quantity: '160', price: '60' });
    expect(sale.closures.map((c) => [c.quantity, c.cost, c.proceeds, c.gain, c.holding_days, c.term])).toEqual([
      ['100.000000', '10000.0000', '6000.0000', '-4000.0000', 375, 'long'],
      ['51.000000', '6120.0000', '3060.0000', '-3060.0000', 121, 'short'],
      ['9.000000', '0.0000', '540.0000', '540.0000', 95, 'short'],
    ]);
  });

  it('keeps the original acquisition date on bonus units when the parameter asks for it', async () => {
    await query("insert into parameter (category, key, value, data_type, description) values ('Accounting', 'bonus_units_inherit_acquisition_date', 'true', 'boolean', 'test') on conflict (key) do update set value = 'true'");
    try {
      const equity = await makeSecurity({ name: 'Cobalt Mills' });
      const account = await fundedAccount();
      await buy(account, equity, '2024-04-10', '100', '100');
      const ca = await makeCorporateAction({ security_id: equity.id, kind: 'bonus', ex_date: '2025-01-15', ratio_old: 2, ratio_new: 1 });
      await applyCorporateAction(pool, ca.id, user());
      expect(lotView(await openLotsOf(account.id, equity.id))).toEqual([
        ['100.000000', '10000.0000', '100.0000000000', '2024-04-10'],
        ['50.000000', '0.0000', '0.0000000000', '2024-04-10'],
      ]);
    } finally {
      await query("update parameter set value = 'false' where key = 'bonus_units_inherit_acquisition_date'");
    }
  });
});

describe('split', () => {
  let account; let equity; let ca; let cashBefore;

  it('multiplies quantity, divides cost per unit and keeps total cost and dates', async () => {
    equity = await makeSecurity({ name: 'Dorado Chemicals' });
    account = await fundedAccount();
    await buy(account, equity, '2024-04-10', '100', '500', { brokerage: '100' });
    await buy(account, equity, '2024-11-05', '40', '650');
    cashBefore = await cashOf(account.id);
    ca = await makeCorporateAction({ security_id: equity.id, kind: 'split', ex_date: '2025-02-03', ratio_old: 1, ratio_new: 5 });
    await applyCorporateAction(pool, ca.id, user());
    // 100 costing 50,100 -> 500 at 100.20; 40 costing 26,000 -> 200 at 130
    expect(lotView(await openLotsOf(account.id, equity.id))).toEqual([
      ['500.000000', '50100.0000', '100.2000000000', '2024-04-10'],
      ['200.000000', '26000.0000', '130.0000000000', '2024-11-05'],
    ]);
    expect(await cashOf(account.id)).toBe(cashBefore);
    const ledger = await ledgerBalances(account.id);
    expect(ledger.INVESTMENTS).toBe('76100.0000');
    expect(ledger.CA_CLEARING).toBeUndefined();
    expect(ledger.REALIZED_GAIN).toBeUndefined();
  });

  it('a sale after the split uses the original dates for the holding period', async () => {
    // 600 sold on 15 Apr 2025: 500 from the April 2024 lot (370 days, long) and 100 from November (161 days, short)
    const preview = await admin.post('/api/transactions/preview', { account_id: account.id, type: 'SELL', security_id: equity.id, trade_date: '2025-04-15', quantity: '600', price: '120' });
    expect(preview.body.closures.map((c) => [c.quantity, c.cost, c.holding_days, c.term])).toEqual([
      ['500.000000', '50100.0000', 370, 'long'],
      ['100.000000', '13000.0000', 161, 'short'],
    ]);
  });

  it('reversal restores the original lots exactly', async () => {
    const res = await reverseCorporateAction(pool, ca.id, user(), 'Ratio was wrong');
    expect(res).toMatchObject({ status: 'reversed', reversed: 1, failed: 0 });
    expect(lotView(await openLotsOf(account.id, equity.id))).toEqual([
      ['100.000000', '50100.0000', '501.0000000000', '2024-04-10'],
      ['40.000000', '26000.0000', '650.0000000000', '2024-11-05'],
    ]);
    expect(await cashOf(account.id)).toBe(cashBefore);
    expect((await ledgerBalances(account.id)).CA_CLEARING).toBeUndefined();
  });
});

describe('merger and demerger', () => {
  it('a merger moves each lot to the new security with its cost and date, paying the fraction in cash', async () => {
    const oldCo = await makeSecurity({ name: 'Elm Textiles' });
    const newCo = await makeSecurity({ name: 'Fjord Holdings' });
    const account = await fundedAccount();
    await buy(account, oldCo, '2024-04-10', '100', '80');
    await buy(account, oldCo, '2024-09-02', '25', '96');
    const cash = await cashOf(account.id);
    // 2 new for 3 old: 125 -> 83.33 -> 83 new (66 + 16, the spare unit to the larger remainder), 0.333333 at 150 = 50.00
    const ca = await makeCorporateAction({ security_id: oldCo.id, kind: 'merger', new_security_id: newCo.id, record_date: '2025-03-10', effective_date: '2025-03-12',
      ratio_old: 3, ratio_new: 2, fraction_handling: 'cash', fraction_rate: 150 });
    const preview = await entitlements(pool, ca.id);
    expect(preview.rows[0]).toMatchObject({ holding: '125.000000', entitled_quantity: '83.000000', fraction: '0.333333', fraction_cash: '50.0000', transactions: 4 });
    await applyCorporateAction(pool, ca.id, user());
    expect(await openLotsOf(account.id, oldCo.id)).toEqual([]);
    expect((await openLotsOf(account.id, newCo.id)).map((l) => [l.quantity, l.cost, l.acquired_date, l.open_date])).toEqual([
      ['67.000000', '8000.0000', '2024-04-10', '2025-03-12'],
      ['16.000000', '2400.0000', '2024-09-02', '2025-03-12'],
    ]);
    expect(Number(await cashOf(account.id)) - Number(cash)).toBe(50);
    expect((await ledgerBalances(account.id)).CA_CLEARING).toBeUndefined();
  });

  it('a demerger leaves the holding in place and moves part of its cost to the new security', async () => {
    const parent = await makeSecurity({ name: 'Garnet Power' });
    const child = await makeSecurity({ name: 'Garnet Renewables' });
    const account = await fundedAccount();
    await buy(account, parent, '2024-04-10', '100', '200');
    await buy(account, parent, '2024-08-01', '60', '250');
    // 1 new for 4 held, 25% of cost: 100 -> 25 new carrying 5,000 (15,000 stays); 60 -> 15 new carrying 3,750 (11,250 stays)
    const ca = await makeCorporateAction({ security_id: parent.id, kind: 'demerger', new_security_id: child.id, ex_date: '2025-03-20', ratio_old: 4, ratio_new: 1, cost_split_pct: 25 });
    await applyCorporateAction(pool, ca.id, user());
    expect(lotView(await openLotsOf(account.id, parent.id))).toEqual([
      ['100.000000', '15000.0000', '150.0000000000', '2024-04-10'],
      ['60.000000', '11250.0000', '187.5000000000', '2024-08-01'],
    ]);
    expect(lotView(await openLotsOf(account.id, child.id))).toEqual([
      ['25.000000', '5000.0000', '200.0000000000', '2024-04-10'],
      ['15.000000', '3750.0000', '250.0000000000', '2024-08-01'],
    ]);
    const ledger = await ledgerBalances(account.id);
    expect(ledger.INVESTMENTS).toBe('35000.0000');
    expect(ledger.CA_CLEARING).toBeUndefined();

    await reverseCorporateAction(pool, ca.id, user(), 'Test reversal');
    expect(lotView(await openLotsOf(account.id, parent.id))).toEqual([
      ['100.000000', '20000.0000', '200.0000000000', '2024-04-10'],
      ['60.000000', '15000.0000', '250.0000000000', '2024-08-01'],
    ]);
    expect(await openLotsOf(account.id, child.id)).toEqual([]);
  });
});

describe('capital reduction', () => {
  it('returns cash against cost, lot by lot, and books only the excess as a gain', async () => {
    const equity = await makeSecurity({ name: 'Harbour Cement' });
    const account = await fundedAccount();
    await buy(account, equity, '2024-04-10', '100', '2');
    await buy(account, equity, '2024-10-01', '50', '18');
    const cash = await cashOf(account.id);
    // 3.00 a share: 300 against the first lot's cost of 200 (cost to 0, gain 100); 150 against the second lot's 900 (cost 750)
    const ca = await makeCorporateAction({ security_id: equity.id, kind: 'capital_reduction', ex_date: '2025-04-15', payment_date: '2025-04-22', rate: 3 });
    const res = await applyCorporateAction(pool, ca.id, user());
    expect(res).toMatchObject({ status: 'applied', applied: 1, failed: 0 });
    expect(lotView(await openLotsOf(account.id, equity.id))).toEqual([
      ['100.000000', '0.0000', '0.0000000000', '2024-04-10'],
      ['50.000000', '750.0000', '15.0000000000', '2024-10-01'],
    ]);
    expect(Number(await cashOf(account.id)) - Number(cash)).toBe(450);
    const ledger = await ledgerBalances(account.id);
    expect(ledger).toMatchObject({ INVESTMENTS: '750.0000', REALIZED_GAIN: '-100.0000' });
    expect(ledger.CA_CLEARING).toBeUndefined();
    expect(ledger.OTHER_INCOME).toBeUndefined();
    // The gain is long term: the first lot was held 370 days on 15 Apr 2025.
    const gains = (await query(`
      select c.proceeds, c.cost, c.gain, c.term from lot_closure c join txn t on t.id = c.close_txn_id join txn_type tt on tt.id = t.txn_type_id
      where c.account_id = $1 and tt.code = 'CA_RETURN' order by c.id`, [account.id])).rows;
    expect(gains).toEqual([
      { proceeds: '300.0000', cost: '200.0000', gain: '100.0000', term: 'long' },
      { proceeds: '150.0000', cost: '150.0000', gain: '0.0000', term: 'short' },
    ]);

    await reverseCorporateAction(pool, ca.id, user(), 'Test reversal');
    expect(lotView(await openLotsOf(account.id, equity.id))).toEqual([
      ['100.000000', '200.0000', '2.0000000000', '2024-04-10'],
      ['50.000000', '900.0000', '18.0000000000', '2024-10-01'],
    ]);
    expect(await cashOf(account.id)).toBe(cash);
  });
});

describe('debt: coupon and redemption', () => {
  it('pays the coupon on the holding and redeems at face value, closing the lots', async () => {
    const bond = await makeBond({ maturity_date: '2025-06-30', day_count: 'ACT/365' });
    const account = await fundedAccount();
    await buy(account, bond, '2024-07-01', '10', '980');
    const cash = await cashOf(account.id);
    const coupon = await makeCorporateAction({ security_id: bond.id, kind: 'coupon', record_date: '2024-12-30', payment_date: '2024-12-31', tds_rate: 10 });
    await applyCorporateAction(pool, coupon.id, user());
    // 10 x 1,000 x 8% / 2 = 400, tax 40
    expect(Number(await cashOf(account.id)) - Number(cash)).toBe(360);
    const redemption = await makeCorporateAction({ security_id: bond.id, kind: 'redemption', ex_date: '2025-06-30', payment_date: '2025-06-30' });
    const res = await applyCorporateAction(pool, redemption.id, user());
    expect(res.applied).toBe(1);
    expect(await openLotsOf(account.id, bond.id)).toEqual([]);
    // 10,000 received for bonds that cost 9,800
    expect(Number(await cashOf(account.id)) - Number(cash)).toBe(10360);
    const closure = (await query("select proceeds, cost, gain from lot_closure where account_id = $1 and security_id = $2", [account.id, bond.id])).rows;
    expect(closure).toEqual([{ proceeds: '10000.0000', cost: '9800.0000', gain: '200.0000' }]);
  });
});

describe('fund dividend, rights and name change', () => {
  it('reinvests a fund dividend into new units', async () => {
    const fund = await makeSecurity({ subtype: 'MF_EQ_OPEN', name: 'Indus Flexicap Fund', fund_option: 'reinvest' });
    const account = await fundedAccount();
    await buy(account, fund, '2024-05-02', '1000.5', '24');
    const cash = await cashOf(account.id);
    const ca = await makeCorporateAction({ security_id: fund.id, kind: 'fund_dividend', record_date: '2025-03-14', payment_date: '2025-03-17', rate: 1.2, reinvest_price: 25.5 });
    await applyCorporateAction(pool, ca.id, user());
    // 1000.5 x 1.20 = 1,200.60 buys 47.082 units at 25.50
    expect((await openLotsOf(account.id, fund.id)).map((l) => [l.quantity, l.cost, l.acquired_date])).toEqual([
      ['1000.500000', '24012.0000', '2024-05-02'],
      ['47.082000', '1200.6000', '2025-03-17'],
    ]);
    expect(await cashOf(account.id)).toBe(cash);
  });

  it('records a rights entitlement without posting anything', async () => {
    const equity = await makeSecurity({ name: 'Juniper Autos' });
    const account = await fundedAccount();
    await buy(account, equity, '2024-05-02', '110', '70');
    const ca = await makeCorporateAction({ security_id: equity.id, kind: 'rights', record_date: '2025-03-14', ratio_old: 4, ratio_new: 1 });
    const res = await applyCorporateAction(pool, ca.id, user());
    expect(res).toMatchObject({ status: 'applied', applied: 1 });
    const app = (await query('select * from corporate_action_application where corporate_action_id = $1', [ca.id])).rows[0];
    // 110 / 4 = 27.5 -> 27
    expect(app).toMatchObject({ status: 'applied', entitled_quantity: '27.000000', txn_ids: [] });
  });

  it('changes the security\'s name and code, and puts them back on reversal', async () => {
    const equity = await makeSecurity({ name: 'Kestrel Infotech', code: 'KESTREL' });
    const ca = await makeCorporateAction({ security_id: equity.id, kind: 'name_change', effective_date: '2025-03-01', payload: JSON.stringify({ name: 'Kestrel Digital', code: 'KESTDIG' }) });
    expect(await applyCorporateAction(pool, ca.id, user())).toMatchObject({ status: 'applied' });
    expect((await query('select name, code from security where id = $1', [equity.id])).rows[0]).toEqual({ name: 'Kestrel Digital', code: 'KESTDIG' });
    await reverseCorporateAction(pool, ca.id, user(), 'Announced in error');
    expect((await query('select name, code from security where id = $1', [equity.id])).rows[0]).toEqual({ name: 'Kestrel Infotech', code: 'KESTREL' });
  });
});

describe('partial failure and due actions', () => {
  it('a failure in one account is recorded there and does not block the others; a rerun finishes the job once', async () => {
    const equity = await makeSecurity({ name: 'Larch Paper' });
    const good = await fundedAccount({ name: 'Good account' });
    const blocked = await fundedAccount({ name: 'Blocked account' });
    await buy(good, equity, '2024-05-02', '100', '30');
    await buy(blocked, equity, '2024-05-02', '300', '30');
    await query("update account set status = 'suspended' where id = $1", [blocked.id]);
    const ca = await makeCorporateAction({ security_id: equity.id, kind: 'dividend', ex_date: '2025-02-10', payment_date: '2025-02-20', rate: 1 });

    expect((await dueCorporateActions(pool, '2025-02-19')).some((d) => d.id === ca.id)).toBe(false);
    expect((await dueCorporateActions(pool, '2025-02-20')).some((d) => d.id === ca.id)).toBe(true);

    const first = await applyCorporateAction(pool, ca.id, user());
    expect(first).toMatchObject({ status: 'approved', applied: 1, failed: 1 });
    const apps = (await query('select account_id, status, error, txn_ids from corporate_action_application where corporate_action_id = $1 order by account_id', [ca.id])).rows;
    expect(apps.find((a) => a.account_id === good.id)).toMatchObject({ status: 'applied', error: null });
    expect(apps.find((a) => a.account_id === blocked.id).status).toBe('failed');
    expect(apps.find((a) => a.account_id === blocked.id).error).toMatch(/suspended/);
    expect((await query('select status from corporate_action where id = $1', [ca.id])).rows[0].status).toBe('approved');
    const goodCash = await cashOf(good.id);

    await query("update account set status = 'active' where id = $1", [blocked.id]);
    const second = await applyCorporateAction(pool, ca.id, user());
    expect(second).toMatchObject({ status: 'applied', applied: 1, already_applied: 1, failed: 0 });
    expect(await cashOf(good.id)).toBe(goodCash);
    expect((await query("select count(*)::int as n from txn where source_ref = $1 and source = 'corporate_action' and status = 'posted'", [String(ca.id)])).rows[0].n).toBe(2);
    expect((await dueCorporateActions(pool, '2025-02-20')).some((d) => d.id === ca.id)).toBe(false);
  });

  it('can be applied to chosen accounts first and to the rest later', async () => {
    const equity = await makeSecurity({ name: 'Maple Retail' });
    const a = await fundedAccount();
    const b = await fundedAccount();
    await buy(a, equity, '2024-05-02', '10', '30');
    await buy(b, equity, '2024-05-02', '20', '30');
    const ca = await makeCorporateAction({ security_id: equity.id, kind: 'bonus', ex_date: '2025-02-10', ratio_old: 1, ratio_new: 1 });
    expect(await applyCorporateAction(pool, ca.id, user(), { accountIds: [a.id] })).toMatchObject({ status: 'approved', applied: 1 });
    expect(await applyCorporateAction(pool, ca.id, user())).toMatchObject({ status: 'applied', applied: 1, already_applied: 1 });
    expect((await openLotsOf(a.id, equity.id)).map((l) => l.quantity)).toEqual(['10.000000', '10.000000']);
    expect((await openLotsOf(b.id, equity.id)).map((l) => l.quantity)).toEqual(['20.000000', '20.000000']);
  });
});

describe('bulk create', () => {
  it('saves good rows as drafts and reports bad rows by index', async () => {
    const equity = await makeSecurity({ name: 'Nimbus Pharma', isin: 'INE000X01011' });
    const res = await admin.post('/api/corporate-actions/bulk', { rows: [
      { security_code: equity.code, kind: 'dividend', ex_date: '2025-05-02', payment_date: '2025-05-20', rate: '4' },
      { isin: 'ine000x01011', kind: 'split', ex_date: '2025-06-02', ratio_old: '1', ratio_new: '2' },
      { security_code: 'NO-SUCH-CODE', kind: 'dividend', ex_date: '2025-05-02', rate: '4' },
      { security_code: equity.code, kind: 'bonus', ex_date: '2025-05-02' },
    ] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ received: 4, created: 2, failed: 2 });
    expect(res.body.errors.map((e) => e.index)).toEqual([2, 3]);
    expect(res.body.errors[1].details.map((d) => d.path)).toEqual(['ratio_old', 'ratio_new']);
    const rows = (await query('select kind, status, approval_status from corporate_action where id = any($1) order by id', [res.body.ids])).rows;
    expect(rows).toEqual([
      { kind: 'dividend', status: 'draft', approval_status: 'pending' },
      { kind: 'split', status: 'draft', approval_status: 'pending' },
    ]);
  });
});
