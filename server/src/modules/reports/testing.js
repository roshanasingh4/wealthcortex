// Test factories for the reports module (a small, hand-checkable book of business).

import { query, withTx } from '../../db.js';
import { makeAccount, makeBond, makeBroker, makeFamilyGroup, makeFirm, makeOwner, makePrice, makeSecurity, makeStaff, makeStrategy, postTxn, resetDb } from '../../../test/helpers.js';
import { reverseTransaction } from '../transactions/service.js';

/**
 * Firm processing date 2025-03-31. Family "Meridian Family" with accounts A (strategy Core Equity) and B (strategy Income).
 *
 * Account A                                                                  cash after
 *  2024-04-01 DEPOSIT 1,000,000                                               1,000,000
 *  2024-04-10 BUY Alpha 1000 @ 100, brokerage 100 (cost 100,100) via broker     899,900
 *  2024-06-10 BUY Alpha 500 @ 120 (cost 60,000) via broker                      839,900
 *  2024-07-01 BUY Bond 100 @ 1000 (cost 100,000)                                739,900
 *  2024-09-01 DIVIDEND Alpha 5,000, tax deducted 500 (net 4,500)                744,400
 *  2024-12-02 SELL Alpha 1200 @ 150, brokerage 180 (net 179,820) via broker     924,220
 *             FIFO: 1000 from lot 1 (held 236 days) + 200 from lot 2 (held 175 days)
 *             proceeds 149,850 + 29,970; cost 100,100 + 24,000; gain 49,750 + 5,970 = 55,720, all short term
 *  2025-01-01 INTEREST Bond 4,000, tax deducted 400 (net 3,600)                 927,820
 *  2025-01-15 MGMT_FEE 2,000 + tax 360                                          925,460
 *  2025-02-01 EXPENSE 111, then reversed                                        925,460
 *  2025-03-01 TDS 250                                                           925,210
 * Account B
 *  2024-05-01 DEPOSIT 500,000                                                   500,000
 *  2022-01-10 acquired / 2024-05-02 SEC_IN Alpha 100 @ 110, cost 8,000 (capital in 11,000; long-term lot)
 *  2025-02-03 SELL Alpha 40 @ 160 (net 6,400; cost 3,200; gain 3,200; long term)  506,400
 *  2025-03-10 WITHDRAWAL 600,000                                                -93,600   (negative cash)
 *
 * Prices on 2025-03-28: Alpha 200, Bond 1010. Beta Mills (held by nobody) has no price.
 * As of 2025-03-31: A holds Alpha 300 (cost 36,000, value 60,000) and Bond 100 (cost 100,000, value 101,000), cash 925,210
 *   -> net 1,086,210. B holds Alpha 60 (cost 4,800, value 12,000), cash -93,600 -> net -81,600.
 */
export async function seedBook() {
  await resetDb();
  const firm = await makeFirm({ name: 'Sample Capital Advisors', processing_date: '2025-03-31' });
  const rm = await makeStaff({ role: 'relationship_manager', name: 'Rhea Manager' });
  const core = await makeStrategy({ name: 'Core Equity' });
  const incomeStrategy = await makeStrategy({ name: 'Income' });
  const group = await makeFamilyGroup({ name: 'Meridian Family', relationship_manager_id: rm.id });
  const ownerA = await makeOwner({ family_group_id: group.id, name: 'Asha Meridian' });
  const ownerB = await makeOwner({ family_group_id: group.id, name: 'Bharat Meridian' });
  const a = await makeAccount({ owner_id: ownerA.id, name: 'Account A', strategy_id: core.id, inception_date: '2024-04-01' });
  const b = await makeAccount({ owner_id: ownerB.id, name: 'Account B', strategy_id: incomeStrategy.id, inception_date: '2024-04-20' });
  const alpha = await makeSecurity({ name: 'Alpha Industries', sector: 'Industrials' });
  const beta = await makeSecurity({ name: 'Beta Mills', sector: 'Textiles' });
  const bond = await makeBond({ name: 'Sample Bond 8% 2030', maturity_date: '2030-01-01', issue_date: '2020-01-01', day_count: 'ACT/365' });
  const broker = await makeBroker({ name: 'Northfield Broking' });
  const post = (account, type, trade_date, o = {}) => postTxn({ account_id: account.id, type, trade_date, ...o });

  await post(a, 'DEPOSIT', '2024-04-01', { gross_amount: '1000000' });
  await post(a, 'BUY', '2024-04-10', { security_id: alpha.id, quantity: '1000', price: '100', brokerage: '100', broker_id: broker.id });
  await post(a, 'BUY', '2024-06-10', { security_id: alpha.id, quantity: '500', price: '120', broker_id: broker.id });
  await post(a, 'BUY', '2024-07-01', { security_id: bond.id, quantity: '100', price: '1000' });
  await post(a, 'DIVIDEND', '2024-09-01', { security_id: alpha.id, gross_amount: '5000', taxes: '500' });
  const sell = await post(a, 'SELL', '2024-12-02', { security_id: alpha.id, quantity: '1200', price: '150', brokerage: '180', broker_id: broker.id });
  await post(a, 'INTEREST', '2025-01-01', { security_id: bond.id, gross_amount: '4000', taxes: '400' });
  await post(a, 'MGMT_FEE', '2025-01-15', { gross_amount: '2000', taxes: '360', source: 'fee' });
  const wrong = await post(a, 'EXPENSE', '2025-02-01', { gross_amount: '111', narration: 'Entered twice' });
  await withTx((tx) => reverseTransaction(tx, wrong.txn.id, null, 'Entered twice'));
  await post(a, 'TDS', '2025-03-01', { gross_amount: '250' });

  await post(b, 'DEPOSIT', '2024-05-01', { gross_amount: '500000' });
  await post(b, 'SEC_IN', '2024-05-02', { security_id: alpha.id, quantity: '100', price: '110', cost_override: '8000', acquired_date: '2022-01-10' });
  await post(b, 'SELL', '2025-02-03', { security_id: alpha.id, quantity: '40', price: '160' });
  await post(b, 'WITHDRAWAL', '2025-03-10', { gross_amount: '600000' });

  await makePrice(alpha.id, '2025-03-28', '200');
  await makePrice(bond.id, '2025-03-28', '1010');
  await query('insert into held_away_asset (owner_id, description, asset_class_id, institution, value, as_of) values ($1, $2, (select id from asset_class where code = $3), $4, $5, $6)',
    [ownerA.id, 'Residential flat', 'RE', 'Self', '5000000', '2025-01-01']);
  return { firm, rm, core, incomeStrategy, group, ownerA, ownerB, a, b, alpha, beta, bond, broker, sell, wrong };
}
