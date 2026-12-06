import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createUser, makeBenchmark, makePrice, makeSecurity, resetDb } from '../../../test/helpers.js';
import { insert, pool, query, withTx } from '../../db.js';
import { benchmarkReturn, findStalePrices, getBenchmarkValue, getPrice, getPrices, setPrice } from './prices.js';

const db = { query };
const value = (benchmark_id, date, v) => insert(db, 'benchmark_value', { benchmark_id, date, value: v });
const component = (benchmark_id, component_id, weight, valid_from) =>
  insert(db, 'benchmark_component', { benchmark_id, component_id, weight, ...(valid_from ? { valid_from } : {}) });

describe('price lookups', () => {
  let a;
  let b;
  let unpriced;
  let future;
  beforeAll(async () => {
    await resetDb();
    a = await makeSecurity({ name: 'Alpha Industries' });
    b = await makeSecurity({ name: 'Beta Works' });
    unpriced = await makeSecurity({ name: 'Never Priced' });
    future = await makeSecurity({ name: 'Priced Later' });
    await makePrice(a.id, '2025-03-25', '100');
    await makePrice(a.id, '2025-03-27', '102', { source: 'vendor' });
    await makePrice(a.id, '2025-03-27', '102.5', { source: 'manual' });
    await makePrice(a.id, '2025-03-27', '101.9', { source: 'exchange' });
    await makePrice(a.id, '2025-04-02', '110');
    await makePrice(b.id, '2025-03-26', '55.123456');
    await makePrice(future.id, '2025-04-01', '9');
  });

  it('returns the latest price on or before the date', async () => {
    expect(await getPrice(db, a.id, '2025-03-25')).toMatchObject({ date: '2025-03-25', close: '100.000000', source: 'manual' });
    expect(await getPrice(db, a.id, '2025-03-26')).toMatchObject({ date: '2025-03-25', close: '100.000000' });
    expect(await getPrice(db, a.id, '2025-12-31')).toMatchObject({ date: '2025-04-02', close: '110.000000' });
  });

  it('returns null when there is no price, or only a later one', async () => {
    expect(await getPrice(db, unpriced.id, '2025-03-31')).toBeNull();
    expect(await getPrice(db, future.id, '2025-03-31')).toBeNull();
    expect(await getPrice(db, a.id, '2025-03-24')).toBeNull();
    expect(await getPrice(db, 999999, '2025-03-31')).toBeNull();
  });

  it('picks the row entered last when several sources price the same day', async () => {
    expect(await getPrice(db, a.id, '2025-03-31')).toMatchObject({ date: '2025-03-27', close: '101.900000', source: 'exchange' });
  });

  it('fetches many prices in one query', async () => {
    const spy = vi.spyOn(pool, 'query');
    const prices = await getPrices(pool, [a.id, b.id, unpriced.id, future.id, a.id], '2025-03-31');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toMatch(/distinct on \(p\.security_id\)/);
    spy.mockRestore();
    expect(prices).toBeInstanceOf(Map);
    expect([...prices.keys()].sort((x, y) => x - y)).toEqual([a.id, b.id]);
    expect(prices.get(a.id)).toEqual({ close: '101.900000', date: '2025-03-27' });
    expect(prices.get(b.id)).toEqual({ close: '55.123456', date: '2025-03-26' });
    expect(prices.has(unpriced.id)).toBe(false);
    expect((await getPrices(db, [], '2025-03-31')).size).toBe(0);
    expect((await getPrices(db, [a.id], '2025-03-01')).size).toBe(0);
  });

  it('inserts, then updates, the price for a security, date and source', async () => {
    const user = await createUser({ roles: ['operations'] });
    const first = await setPrice(db, { security_id: unpriced.id, date: '2025-03-28', close: '12.5' }, user);
    expect(first).toMatchObject({ source: 'manual', close: '12.500000', inserted: true, created_by: user.id });
    const second = await setPrice(db, { security_id: unpriced.id, date: '2025-03-28', close: 13, source: 'manual' }, user);
    expect(second).toMatchObject({ id: first.id, close: '13.000000', inserted: false });
    const other = await setPrice(db, { security_id: unpriced.id, date: '2025-03-28', close: '13.1', source: 'vendor', settle: '13.2' }, user);
    expect(other.id).not.toBe(first.id);
    expect(other.settle).toBe('13.200000');
    // A later upsert without a settle price keeps the stored one.
    expect((await setPrice(db, { security_id: unpriced.id, date: '2025-03-28', close: '13.3', source: 'vendor' }, user)).settle).toBe('13.200000');
    expect((await query('select count(*)::int as n from price where security_id = $1', [unpriced.id])).rows[0].n).toBe(2);

    for (const close of ['0', '-1', 'abc', null]) {
      expect(() => setPrice(db, { security_id: unpriced.id, date: '2025-03-28', close }, user)).toThrow(/not valid/);
    }
    expect(() => setPrice(db, { security_id: unpriced.id, date: '2025-02-30x', close: '1' }, user)).toThrow(/not valid/);
    await expect(setPrice(db, { security_id: 999999, date: '2025-03-28', close: '1' }, user)).rejects.toMatchObject({ code: '23503' });
  });

  it('works inside a transaction', async () => {
    const result = await withTx(async (tx) => {
      await setPrice(tx, { security_id: b.id, date: '2025-03-29', close: '56' }, null);
      return getPrice(tx, b.id, '2025-03-31');
    });
    expect(result).toMatchObject({ date: '2025-03-29', close: '56.000000', created_by: null });
    await query("delete from price where security_id = $1 and date = '2025-03-29'", [b.id]);
  });

  it('finds stale prices, optionally among given securities only', async () => {
    const all = await findStalePrices(db, '2025-04-03');
    // a: 2025-04-02 (fresh), future: 2025-04-01 (fresh), b: 2025-03-26 (8 days), unpriced: 2025-03-28 (6 days)
    expect(all.map((r) => [r.id, r.days_stale])).toEqual([[b.id, 8], [unpriced.id, 6]]);
    expect((await findStalePrices(db, '2025-04-03', [a.id, unpriced.id])).map((r) => r.id)).toEqual([unpriced.id]);
    expect(await findStalePrices(db, '2025-04-03', [])).toEqual([]);
    // Exactly five days old is still acceptable.
    expect((await findStalePrices(db, '2025-03-31', [b.id]))).toEqual([]);
    expect((await findStalePrices(db, '2025-04-01', [b.id])).map((r) => r.days_stale)).toEqual([6]);
  });
});

describe('benchmark values and returns', () => {
  let equity;
  let debt;
  beforeAll(async () => {
    await resetDb();
    equity = await makeBenchmark({ name: 'Broad Equity 500' });
    debt = await makeBenchmark({ name: 'Composite Bond' });
    await value(equity.id, '2025-01-01', '100');
    await value(equity.id, '2025-02-01', '105');
    await value(equity.id, '2025-03-01', '110');
    await value(debt.id, '2025-01-01', '200');
    await value(debt.id, '2025-02-01', '210');
    await value(debt.id, '2025-03-01', '190');
  });

  it('returns the latest benchmark value on or before a date', async () => {
    expect(await getBenchmarkValue(db, equity.id, '2025-02-01')).toMatchObject({ benchmark_id: equity.id, date: '2025-02-01', value: '105.000000' });
    expect(await getBenchmarkValue(db, equity.id, '2025-02-20')).toMatchObject({ date: '2025-02-01' });
    expect(await getBenchmarkValue(db, equity.id, '2024-12-31')).toBeNull();
  });

  it('computes an index return from its values', async () => {
    expect(await benchmarkReturn(db, equity.id, '2025-01-01', '2025-03-01')).toBe('0.10000000'); // 110 / 100 - 1
    expect(await benchmarkReturn(db, debt.id, '2025-01-01', '2025-03-01')).toBe('-0.05000000'); // 190 / 200 - 1
    expect(await benchmarkReturn(db, debt.id, '2025-02-01', '2025-03-01')).toBe('-0.09523810'); // 190 / 210 - 1 = -0.0952380952...
    expect(await benchmarkReturn(db, equity.id, '2025-01-15', '2025-02-15')).toBe('0.05000000'); // carries the last value forward
    expect(await benchmarkReturn(db, equity.id, '2025-02-01', '2025-02-01')).toBe('0.00000000');
  });

  it('returns null without a starting value and rejects bad periods', async () => {
    expect(await benchmarkReturn(db, equity.id, '2024-12-01', '2025-03-01')).toBeNull();
    const empty = await makeBenchmark({ name: 'No values yet' });
    expect(await benchmarkReturn(db, empty.id, '2025-01-01', '2025-03-01')).toBeNull();
    await expect(benchmarkReturn(db, equity.id, '2025-03-01', '2025-01-01')).rejects.toMatchObject({ status: 400 });
    await expect(benchmarkReturn(db, 999999, '2025-01-01', '2025-03-01')).rejects.toMatchObject({ status: 404 });
  });

  it('blends component returns by weight', async () => {
    const blend = await makeBenchmark({ name: 'Balanced 60/40', kind: 'blend' });
    await component(blend.id, equity.id, '60');
    await component(blend.id, debt.id, '40');
    // 0.6 x 10% + 0.4 x -5% = 6% - 2% = 4%
    expect(await benchmarkReturn(db, blend.id, '2025-01-01', '2025-03-01')).toBe('0.04000000');
    // 0.6 x 5% + 0.4 x 5% = 5%
    expect(await benchmarkReturn(db, blend.id, '2025-01-01', '2025-02-01')).toBe('0.05000000');

    // Weights are normalised: 3 and 2 mean the same as 60 and 40.
    const fractions = await makeBenchmark({ name: 'Balanced 3:2', kind: 'blend' });
    await component(fractions.id, equity.id, '3');
    await component(fractions.id, debt.id, '2');
    expect(await benchmarkReturn(db, fractions.id, '2025-01-01', '2025-03-01')).toBe('0.04000000');
  });

  it('chain-links the periods when the composition changes', async () => {
    const blend = await makeBenchmark({ name: 'Glide path', kind: 'blend' });
    await component(blend.id, equity.id, '60');
    await component(blend.id, debt.id, '40');
    await component(blend.id, equity.id, '50', '2025-02-01');
    await component(blend.id, debt.id, '50', '2025-02-01');
    // Jan: 0.6 x 5% + 0.4 x 5% = 5%                       -> growth 1.05
    // Feb: 0.5 x (110/105) + 0.5 x (190/210) = 0.976190476 -> growth 0.976190476
    // 1.05 x 0.976190476 = 1.025
    expect(await benchmarkReturn(db, blend.id, '2025-01-01', '2025-03-01')).toBe('0.02500000');
    // Wholly inside the second composition: 0.5 x 4.7619048% + 0.5 x -9.5238095% = -2.3809524%
    expect(await benchmarkReturn(db, blend.id, '2025-02-01', '2025-03-01')).toBe('-0.02380952');
    // Wholly inside the first one.
    expect(await benchmarkReturn(db, blend.id, '2025-01-01', '2025-01-31')).toBe('0.00000000');
  });

  it('handles nested blends, missing component data and loops', async () => {
    const inner = await makeBenchmark({ name: 'Inner 60/40', kind: 'blend' });
    await component(inner.id, equity.id, '60');
    await component(inner.id, debt.id, '40');
    const outer = await makeBenchmark({ name: 'Outer', kind: 'blend' });
    await component(outer.id, inner.id, '50');
    await component(outer.id, equity.id, '50');
    // 0.5 x 4% + 0.5 x 10% = 7%
    expect(await benchmarkReturn(db, outer.id, '2025-01-01', '2025-03-01')).toBe('0.07000000');

    const gap = await makeBenchmark({ name: 'With a gap', kind: 'blend' });
    const empty = await makeBenchmark({ name: 'Unvalued index' });
    await component(gap.id, equity.id, '50');
    await component(gap.id, empty.id, '50');
    expect(await benchmarkReturn(db, gap.id, '2025-01-01', '2025-03-01')).toBeNull();

    const late = await makeBenchmark({ name: 'Starts later', kind: 'blend' });
    await component(late.id, equity.id, '100', '2025-02-01');
    expect(await benchmarkReturn(db, late.id, '2025-01-01', '2025-03-01')).toBeNull();
    expect(await benchmarkReturn(db, late.id, '2025-02-01', '2025-03-01')).toBe('0.04761905'); // 110 / 105 - 1

    const loopA = await makeBenchmark({ name: 'Loop A', kind: 'blend' });
    const loopB = await makeBenchmark({ name: 'Loop B', kind: 'blend' });
    await component(loopA.id, loopB.id, '100');
    await component(loopB.id, loopA.id, '100');
    await expect(benchmarkReturn(db, loopA.id, '2025-01-01', '2025-03-01')).rejects.toMatchObject({ status: 422 });
  });
});
