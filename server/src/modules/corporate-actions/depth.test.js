// Tax deducted by residency and threshold, applied to real accounts; and the identifiers a name change replaces.
import { beforeAll, describe, expect, it } from 'vitest';
import { pool, query } from '../../db.js';
import { api, makeAccount, makeBond, makeOwner, makeSecurity, postTxn, resetDb, seedBasics } from '../../../test/helpers.js';
import { searchSecurities } from '../securities/index.js';
import { applyCorporateAction, entitlements, reverseCorporateAction } from './service.js';
import { cashOf, makeCorporateAction } from './testing.js';

let admin;
const rows = async (sql, params) => (await query(sql, params)).rows;
async function holder(quantity, security, o = {}) {
  const account = await makeAccount({ owner_id: (await makeOwner()).id, ...o });
  await postTxn({ account_id: account.id, type: 'SEC_IN', security_id: security.id, trade_date: '2024-05-02', quantity, price: '100' });
  return account;
}

beforeAll(async () => {
  await resetDb();
  await seedBasics();
  admin = await api();
});

describe('dividend with a threshold and a rate for non-residents', () => {
  it('previews and posts the right tax for each account', async () => {
    const equity = await makeSecurity({ name: 'Saffron Tools', face_value: '10' });
    const small = await holder('400', equity, { name: 'Resident at the threshold' });
    const large = await holder('401', equity, { name: 'Resident above the threshold' });
    const abroad = await holder('10', equity, { name: 'Non-resident', residency: 'nri' });
    const ca = await makeCorporateAction({
      security_id: equity.id, kind: 'dividend', ex_date: '2025-03-10', payment_date: '2025-03-20', rate: '12.50', tds_rate: '10', tds_rate_non_resident: '20', tds_threshold: '5000',
    });

    const preview = await entitlements(pool, ca.id);
    const byAccount = Object.fromEntries(preview.rows.map((r) => [r.account_id, [r.cash, r.tds, r.net_cash]]));
    expect(byAccount[small.id]).toEqual(['5000.0000', '0.0000', '5000.0000']); // 400 x 12.50: not above 5,000
    expect(byAccount[large.id]).toEqual(['5012.5000', '501.2500', '4511.2500']); // 10% of the whole amount
    expect(byAccount[abroad.id]).toEqual(['125.0000', '25.0000', '100.0000']); // 20%, no threshold
    expect(preview.totals).toMatchObject({ cash: '10137.5000', tds: '526.2500', net_cash: '9611.2500' });

    expect(await applyCorporateAction(pool, ca.id, admin.user)).toMatchObject({ status: 'applied', applied: 3, failed: 0 });
    expect([await cashOf(small.id), await cashOf(large.id), await cashOf(abroad.id)]).toEqual(['5000.0000', '4511.2500', '100.0000']);
    const taxes = await rows(`
      select t.account_id, t.gross_amount, t.narration from txn t join txn_type tt on tt.id = t.txn_type_id
      where tt.code = 'TDS' and t.source_ref = $1 order by t.gross_amount`, [String(ca.id)]);
    expect(taxes).toEqual([
      { account_id: abroad.id, gross_amount: '25.0000', narration: 'Tax deducted at 20%' },
      { account_id: large.id, gross_amount: '501.2500', narration: 'Tax deducted at 10%' },
    ]);
    const [app] = await rows('select result from corporate_action_application where corporate_action_id = $1 and account_id = $2', [ca.id, small.id]);
    expect(app.result.notes[0]).toMatch(/No tax deducted/);
  });

  it('a coupon follows the same rule', async () => {
    const bond = await makeBond({ maturity_date: '2030-03-31' });
    const account = await holder('10', bond, { residency: 'foreign' });
    // 10 x 1,000 x 8% / 2 = 400.00; 30% for a non-resident = 120.00
    const ca = await makeCorporateAction({ security_id: bond.id, kind: 'coupon', record_date: '2025-03-25', payment_date: '2025-03-31', tds_rate: '10', tds_rate_non_resident: '30' });
    const preview = await entitlements(pool, ca.id);
    expect(preview.rows.find((r) => r.account_id === account.id)).toMatchObject({ cash: '400.0000', tds: '120.0000', net_cash: '280.0000' });
  });

  it('is validated when the action is saved', async () => {
    const equity = await makeSecurity();
    const base = { security_id: equity.id, kind: 'dividend', ex_date: '2025-03-10', rate: '2' };
    const paths = async (extra) => ((await admin.post('/api/corporate-actions', { ...base, ...extra })).body.error?.details ?? []).map((d) => d.path);
    expect(await paths({ tds_rate_non_resident: '120' })).toEqual(['tds_rate_non_resident']);
    expect(await paths({ tds_threshold: '-1' })).toEqual(['tds_threshold']);
    expect(await paths({ tds_threshold: '5000' })).toEqual(['tds_rate']);
    expect(await paths({ kind: 'bonus', rate: undefined, ratio_old: '1', ratio_new: '1', tds_threshold: '5000', tds_rate: '10' })).toEqual(['tds_threshold']);
    const ok = await admin.post('/api/corporate-actions', { ...base, tds_rate: '10', tds_rate_non_resident: '20', tds_threshold: '5000' });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ tds_rate_non_resident: '20.000000', tds_threshold: '5000.0000' });
  });
});

describe('name change', () => {
  it('keeps the old code and ISIN findable, dated the day before the change, and forgets them on reversal', async () => {
    const equity = await makeSecurity({ code: 'TALLOW', name: 'Tallow Chemicals', isin: 'INX000T01012' });
    const ca = await makeCorporateAction({ security_id: equity.id, kind: 'name_change', effective_date: '2025-03-01', payload: JSON.stringify({ name: 'Tallow Sciences', code: 'TALSCI', isin: 'INX000T01020' }) });
    await applyCorporateAction(pool, ca.id, admin.user);
    const history = await rows('select kind, value, valid_until from security_identifier_history where security_id = $1 order by kind', [equity.id]);
    expect(history).toEqual([
      { kind: 'code', value: 'TALLOW', valid_until: '2025-02-28' },
      { kind: 'isin', value: 'INX000T01012', valid_until: '2025-02-28' },
      { kind: 'name', value: 'Tallow Chemicals', valid_until: '2025-02-28' },
    ]);
    expect((await searchSecurities(pool, 'TALLOW', { all: true })).map((s) => s.code)).toEqual(['TALSCI']);
    await reverseCorporateAction(pool, ca.id, admin.user, 'Announced in error');
    expect(await rows('select 1 from security_identifier_history where security_id = $1', [equity.id])).toEqual([]);
    expect((await searchSecurities(pool, 'TALLOW', { all: true })).map((s) => s.code)).toEqual(['TALLOW']);
  });
});
