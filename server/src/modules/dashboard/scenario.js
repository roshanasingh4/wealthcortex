// Test factory shared by the dashboard, alerts and notes tests: three accounts in two families with
// hand-checked figures. Not used by the application.
//
// Family North: owner Asha -> account A (inception 2024-04-01); owner Bhavin -> account B (inception 2025-03-01)
// Family South: owner Chitra -> account C (inception 2024-04-01)
//
// A  03-10 DEPOSIT 1,000,000 | 03-12 BUY 1000 ALPHA @ 100 | 04-05 DEPOSIT 200,000 | 04-10 BUY 100 BOND @ 1000 | 05-02 WITHDRAWAL 50,000
// B  03-15 DEPOSIT 300,000   | 03-20 BUY 2000 BETA @ 50   | 05-05 DEPOSIT 100,000
// C  04-01 DEPOSIT 500,000   | 04-02 BUY 500 ALPHA @ 110
// (all dates in 2025)
//
// Prices            ALPHA   BETA   BOND
//   2025-04-30        115     45   1005
//   2025-05-14        120     40   1010
//
// As of 2025-05-15  cash        market value                    net value
//   A               950,000     ALPHA 120,000 + BOND 101,000    1,171,000
//   B               300,000     BETA 80,000                       380,000
//   C               445,000     ALPHA 60,000                      505,000
//   total         1,695,000     361,000 (cost 355,000, gain 6,000) 2,056,000
//
// As of 2025-04-30: A 1,215,500 (cash 1,000,000), B 290,000 (cash 200,000), C 502,500 -> 2,008,000
// The bond matures on 2025-06-01.

import {
  makeAccount, makeBond, makeFamilyGroup, makeFirm, makeOwner, makePrice, makeSecurity, postTxn,
} from '../../../test/helpers.js';

export const AS_OF = '2025-05-15';

export async function buildScenario() {
  const firm = await makeFirm({ processing_date: AS_OF });
  const north = await makeFamilyGroup({ name: 'North Family' });
  const south = await makeFamilyGroup({ name: 'South Family' });
  const asha = await makeOwner({ family_group_id: north.id, name: 'Asha North' });
  const bhavin = await makeOwner({ family_group_id: north.id, name: 'Bhavin North' });
  const chitra = await makeOwner({ family_group_id: south.id, name: 'Chitra South' });
  const a = await makeAccount({ owner_id: asha.id, name: 'Account A', code: 'ACA', kyc_status: 'verified' });
  const b = await makeAccount({ owner_id: bhavin.id, name: 'Account B', code: 'ACB', inception_date: '2025-03-01', kyc_status: 'expired' });
  const c = await makeAccount({ owner_id: chitra.id, name: 'Account C', code: 'ACC', kyc_status: 'verified' });
  const alpha = await makeSecurity({ name: 'Alpha Industries', code: 'ALPHA' });
  const beta = await makeSecurity({ name: 'Beta Mills', code: 'BETA' });
  const bond = await makeBond({ name: 'Gamma Power 8% 2025', code: 'GAMMA25', maturity_date: '2025-06-01' });

  const post = (account, type, trade_date, o = {}) => postTxn({ account_id: account.id, type, trade_date, ...o });
  await post(a, 'DEPOSIT', '2025-03-10', { gross_amount: '1000000' });
  await post(a, 'BUY', '2025-03-12', { security_id: alpha.id, quantity: '1000', price: '100' });
  await post(a, 'DEPOSIT', '2025-04-05', { gross_amount: '200000' });
  await post(a, 'BUY', '2025-04-10', { security_id: bond.id, quantity: '100', price: '1000' });
  await post(a, 'WITHDRAWAL', '2025-05-02', { gross_amount: '50000' });
  await post(b, 'DEPOSIT', '2025-03-15', { gross_amount: '300000' });
  await post(b, 'BUY', '2025-03-20', { security_id: beta.id, quantity: '2000', price: '50' });
  await post(b, 'DEPOSIT', '2025-05-05', { gross_amount: '100000' });
  await post(c, 'DEPOSIT', '2025-04-01', { gross_amount: '500000' });
  await post(c, 'BUY', '2025-04-02', { security_id: alpha.id, quantity: '500', price: '110' });

  for (const [date, pa, pb, pg] of [['2025-04-30', '115', '45', '1005'], ['2025-05-14', '120', '40', '1010']]) {
    await makePrice(alpha.id, date, pa);
    await makePrice(beta.id, date, pb);
    await makePrice(bond.id, date, pg);
  }
  return { firm, north, south, asha, bhavin, chitra, a, b, c, alpha, beta, bond };
}
