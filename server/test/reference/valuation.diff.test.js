// Valuation as of past dates: production (valuation/service.js over the posting service) against an
// independent replay. Needs the test database.
//
// Reference rules (standard portfolio accounting; see docs/calculation-review.md):
// - quantity and cost as of a date come from the transactions dated on or before it, lots matched
//   by the account's method (lots.ref.js);
// - price = the latest close on or before the date; with no price at all the holding is carried at cost;
// - market value = quantity x price; unrealised gain = market value - cost;
// - cash = sum of signed cash movements dated on or before the date;
// - a bond's value includes all the interest accrued since its last coupon, including the part
//   that was bought with it (dirty value = clean value + accrued interest).

import { beforeAll, describe, expect, it } from 'vitest';
import { query, withTx } from '../../src/db.js';
import { accrueInterest } from '../../src/modules/processing/accruals.js';
import { postTransactions } from '../../src/modules/transactions/service.js';
import { accountValue, holdingsAsOf, rebuildDaily, valuationAsOf } from '../../src/modules/valuation/service.js';
import { makeAccount, makeBond, makePrice, makeSecurity, postTxn, resetDb, seedBasics } from '../helpers.js';
import { rng } from './rng.js';
import { replayReference } from './lots.ref.js';

const plus = (s, n) => { const d = new Date(`${s}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

beforeAll(async () => {
  await resetDb();
  await seedBasics();
});

describe('a bond bought between coupons is worth what was paid for it', () => {
  it('regression: accrued interest paid on purchase is part of the value until the coupon repays it', async () => {
    const account = await makeAccount({ inception_date: '2025-01-01' });
    const bond = await makeBond({ day_count: 'ACT/365', maturity_date: '2030-01-15', issue_date: '2020-01-15' });
    await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2025-01-01', gross_amount: '200000' });
    // 100 bonds of 1,000 at 8%, coupons 15 January and 15 July. Bought 16 March at par with 60 days of accrued interest:
    // 100,000 x 8% x 60 / 365 = 1,315.07. Cash out 101,315.07.
    await postTxn({ account_id: account.id, type: 'BUY', security_id: bond.id, trade_date: '2025-03-16', quantity: '100', price: '1000', accrued_interest: '1315.07' });
    await makePrice(bond.id, '2025-03-16', '1000');
    await withTx((tx) => accrueInterest(tx, [account.id], '2025-03-16', '2025-07-15'));

    // On the purchase date nothing has been gained or lost: 98,684.93 cash + 100,000 bonds + 1,315.07 accrued = 200,000.
    // (Before the fix the accrued interest bought was left out: 198,684.93, a fall of 0.66% on the day of purchase.)
    const [v0] = await accountValue({ query }, [account.id], '2025-03-16');
    expect([v0.cash, v0.market_value, v0.accrued, v0.net_value]).toEqual(['98684.9300', '100000.0000', '1315.0700', '200000.0000']);
    // Four days on: 4 x 100,000 x 8% / 365 = 4 x 21.9178 = 87.6712 earned.
    const [v4] = await accountValue({ query }, [account.id], '2025-03-20');
    expect([v4.accrued, v4.net_value]).toEqual(['1402.7412', '200087.6712']);
    expect((await holdingsAsOf({ query }, [account.id], '2025-03-20'))[0].accrued_income).toBe('1402.7412');

    // The coupon of 4,000 on 15 July repays the 1,315.07 and settles the daily accruals: no jump in value.
    await postTxn({ account_id: account.id, type: 'INTEREST', security_id: bond.id, trade_date: '2025-07-15', gross_amount: '4000' });
    await withTx((tx) => accrueInterest(tx, [account.id], '2025-07-15', '2025-07-16'));
    const [before] = await accountValue({ query }, [account.id], '2025-07-14');
    const [after] = await accountValue({ query }, [account.id], '2025-07-15');
    // 14 July: 120 days since purchase x 21.9178 = 2,630.1360 + 1,315.07 = 3,945.2060 accrued
    expect([before.accrued, before.net_value]).toEqual(['3945.2060', '202630.1360']);
    expect([after.cash, after.accrued, after.net_value]).toEqual(['102684.9300', '0.0000', '202684.9300']);

    // The daily tables agree with the as-of valuation on every one of those dates.
    await withTx((tx) => rebuildDaily(tx, [account.id], '2025-03-10', '2025-07-16'));
    for (const date of ['2025-03-15', '2025-03-16', '2025-03-20', '2025-07-14', '2025-07-15', '2025-07-16']) {
      const [asOf] = await accountValue({ query }, [account.id], date);
      const { rows } = await query('select accrued, net_value from account_value_daily where account_id = $1 and date = $2', [account.id, date]);
      expect([rows[0].accrued, rows[0].net_value], date).toEqual([asOf.accrued, asOf.net_value]);
    }
  });

  it('accrued interest bought with a holding that has since been sold in full no longer counts', async () => {
    const account = await makeAccount({ inception_date: '2025-01-01' });
    const bond = await makeBond({ day_count: 'ACT/365', maturity_date: '2030-01-15' });
    await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2025-01-01', gross_amount: '200000' });
    await postTxn({ account_id: account.id, type: 'BUY', security_id: bond.id, trade_date: '2025-03-16', quantity: '100', price: '1000', accrued_interest: '1315.07' });
    await postTxn({ account_id: account.id, type: 'SELL', security_id: bond.id, trade_date: '2025-03-20', quantity: '100', price: '1000' });
    const [v] = await accountValue({ query }, [account.id], '2025-03-21');
    expect([v.accrued, v.net_value]).toEqual(['0.0000', '198684.9300']);
  });
});

describe('differential: random equity books valued on random past dates', () => {
  it('40 seeded books x 6 dates: quantity, cost, price fallback, market value, unrealised gain and cash', async () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const r = rng(seed);
      const method = r.pick(['fifo', 'lifo', 'highest_cost', 'average']);
      const account = await makeAccount({ inception_date: '2020-01-01', lot_method: method });
      const securities = [await makeSecurity({ name: `Ref ${seed} A` }), await makeSecurity({ name: `Ref ${seed} B` }), await makeSecurity({ name: `Ref ${seed} C` })];
      const events = securities.map(() => []);
      const inputs = [{ account_id: account.id, type: 'DEPOSIT', trade_date: '2020-01-01', gross_amount: '900000000' }];
      const cashMoves = [{ date: '2020-01-01', cents: 900000000n * 10000n }];
      const held = securities.map(() => 0);
      let date = '2020-01-02';
      let id = 0;
      for (let i = 0, n = r.int(4, 30); i < n; i += 1) {
        date = plus(date, r.pick([0, 0, 1, 3, 20, 90]));
        const k = r.int(0, 2);
        const sell = held[k] > 0 && r.chance(0.4);
        const quantity = sell ? r.int(1, held[k]) : r.int(1, 2000);
        held[k] += sell ? -quantity : quantity;
        const gross = r.decimal(10, 900000, 2);
        const charges = r.decimal(0, 9, 2);
        id += 1;
        events[k].push({ id, kind: sell ? 'sell' : 'buy', date, quantity: String(quantity), gross, charges });
        inputs.push({ account_id: account.id, type: sell ? 'SELL' : 'BUY', security_id: securities[k].id, trade_date: date, quantity: String(quantity), gross_amount: gross, brokerage: charges });
        const g = BigInt(Math.round(Number(gross) * 100)) * 100n;
        const c = BigInt(Math.round(Number(charges) * 100)) * 100n;
        cashMoves.push({ date, cents: sell ? g - c : -(g + c) });
      }
      await withTx((tx) => postTransactions(tx, inputs));
      const prices = securities.map(() => []);
      for (let k = 0; k < 3; k += 1) {
        if (k === 2 && r.chance(0.5)) continue; // sometimes a security with no price at all
        for (let d = plus('2020-01-02', r.int(0, 40)); d <= plus(date, 30); d = plus(d, r.int(1, 45))) {
          const close = r.decimal(1, 900, 2);
          prices[k].push({ date: d, close });
          await makePrice(securities[k].id, d, close);
        }
      }
      for (let t = 0; t < 6; t += 1) {
        const asOf = t === 0 ? plus(date, 31) : r.date('2020-01-01', plus(date, 10));
        const got = await valuationAsOf({ query }, [account.id], asOf);
        const expected = [];
        for (let k = 0; k < 3; k += 1) {
          const ref = replayReference(events[k].filter((e) => e.date <= asOf), method);
          const q = ref.lots.reduce((s, l) => s + BigInt(l.quantity.replace('.', '')), 0n);
          if (q === 0n) continue;
          const cost = ref.lots.reduce((s, l) => s + BigInt(l.cost.replace('.', '')), 0n);
          const px = prices[k].filter((p) => p.date <= asOf).pop();
          // market value in ten-thousandths = units x price(2 dp) x 100
          const mv = px ? (q / 1000000n) * BigInt(Math.round(Number(px.close) * 100)) * 100n : cost;
          const show = (v) => `${v < 0n ? '-' : ''}${(v < 0n ? -v : v) / 10000n}.${String((v < 0n ? -v : v) % 10000n).padStart(4, '0')}`;
          expected.push({
            security_id: securities[k].id, quantity: `${q / 1000000n}.000000`, cost: show(cost), price: px ? Number(px.close).toFixed(6) : null,
            price_date: px ? px.date : null, priced: !!px, market_value: show(mv), unrealized_gain: show(mv - cost),
          });
        }
        const mine = got.holdings.map((h) => ({
          security_id: h.security_id, quantity: h.quantity, cost: h.cost, price: h.price, price_date: h.price_date, priced: h.priced, market_value: h.market_value, unrealized_gain: h.unrealized_gain,
        })).sort((a, b) => a.security_id - b.security_id);
        expect(mine, `seed ${seed} ${method} as of ${asOf}`).toEqual(expected);
        const cash = cashMoves.filter((m) => m.date <= asOf).reduce((s, m) => s + m.cents, 0n);
        expect(BigInt(got.accounts[0].cash.replace('.', '')), `seed ${seed} cash as of ${asOf}`).toBe(cash);
      }
    }
  }, 240000);
});
