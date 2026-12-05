// Tax lots, realised gains and holding periods: production (transactions/engine.js) against the
// independent reference in lots.ref.js. Pure: no database.

import { describe, expect, it } from 'vitest';
import { replay, isLongTerm, longTermFrom } from '../../src/modules/transactions/engine.js';
import { scenarios } from './rng.js';
import { replayReference, isLongTermByMonths, plusMonths, daysHeld } from './lots.ref.js';

const FLAGS = {
  buy: { type_code: 'BUY', type_family: 'equity', qty_effect: 1, cash_effect: -1, lot_action: 'open', native_treatment: 'cash' },
  sell: { type_code: 'SELL', type_family: 'equity', qty_effect: -1, cash_effect: 1, lot_action: 'close', native_treatment: 'cash' },
};
const toTxn = (e) => ({
  id: e.id, security_id: 1, trade_date: e.date, acquired_date: null, quantity: e.quantity, gross_amount: e.gross, brokerage: e.charges ?? '0',
  taxes: '0', other_charges: '0', accrued_interest: '0', cost_override: null, capital_treatment: 'cash', income_kind: null, expense_kind: null, ...FLAGS[e.kind],
});

function production(events, method, longTermDays = 365) {
  const { state, steps } = replay(events.map(toTxn), { lotMethod: method, longTermDays });
  return {
    lots: state.lots.map((l) => ({ id: l.open_txn_id, acquired: l.acquired_date, open: l.open_date, quantity: l.quantity_remaining.toFixed(6), cost: l.cost_remaining.toFixed(4) })),
    closures: steps.flatMap((s) => s.closures.map((c) => ({
      sell: c.close_txn_id, lot: c.lot.open_txn_id, quantity: c.quantity.toFixed(6), cost: c.cost.toFixed(4), proceeds: c.proceeds.toFixed(4), gain: c.gain.toFixed(4),
      days: c.holding_days, term: c.term,
    }))),
  };
}

describe('worked examples (hand-checked)', () => {
  // Buy 100 @ 10 + charges 15 -> cost 1,015.00; buy 100 @ 12 + 18 -> 1,218.00;
  // sell 150 @ 15 less charges 35 -> net 2,215.00.
  const events = [
    { id: 1, kind: 'buy', date: '2024-05-01', quantity: '100', gross: '1000', charges: '15' },
    { id: 2, kind: 'buy', date: '2024-05-10', quantity: '100', gross: '1200', charges: '18' },
    { id: 3, kind: 'sell', date: '2024-06-01', quantity: '150', gross: '2250', charges: '35' },
  ];
  const expected = {
    // FIFO: lot 1 whole (cost 1015, proceeds 2215 x 100/150 = 1476.6667), lot 2 half (cost 609, proceeds the rest 738.3333)
    fifo: [['1', '100.000000', '1015.0000', '1476.6667', '461.6667'], ['2', '50.000000', '609.0000', '738.3333', '129.3333']],
    // LIFO: lot 2 whole (1218; 1476.6667), lot 1 half (507.5; 738.3333)
    lifo: [['2', '100.000000', '1218.0000', '1476.6667', '258.6667'], ['1', '50.000000', '507.5000', '738.3333', '230.8333']],
    // Highest cost: lot 2 costs 12.18 a unit against 10.15, so the same as LIFO here
    highest_cost: [['2', '100.000000', '1218.0000', '1476.6667', '258.6667'], ['1', '50.000000', '507.5000', '738.3333', '230.8333']],
    // Average: 75 from each lot. Costs 761.25 and 913.50 (total 1674.75 = 150 x average 11.165); proceeds 1107.50 each
    average: [['1', '75.000000', '761.2500', '1107.5000', '346.2500'], ['2', '75.000000', '913.5000', '1107.5000', '194.0000']],
  };
  for (const method of Object.keys(expected)) {
    it(`${method}: two buys and a sale across both lots`, () => {
      for (const side of [replayReference(events, method), production(events, method)]) {
        expect(side.closures.map((c) => [String(c.lot), c.quantity, c.cost, c.proceeds, c.gain])).toEqual(expected[method]);
      }
    });
  }
});

describe('holding period: long term means held for more than n calendar months (Income-tax Act s.2(42A))', () => {
  // [acquired, sold, months, expected term]
  const cases = [
    ['2025-01-15', '2026-01-15', 12, 'short'], // exactly 12 months, ordinary year (365 days)
    ['2025-01-15', '2026-01-16', 12, 'long'],
    ['2024-01-15', '2025-01-15', 12, 'short'], // exactly 12 months spanning 29 Feb 2024 (366 days): still not MORE than 12 months
    ['2024-01-15', '2025-01-16', 12, 'long'],
    ['2023-03-01', '2024-03-01', 12, 'short'], // 366 days
    ['2023-03-01', '2024-03-02', 12, 'long'],
    ['2024-02-29', '2025-02-28', 12, 'short'], // bought on a leap day
    ['2024-02-29', '2025-03-01', 12, 'long'],
    ['2023-02-28', '2024-02-28', 12, 'short'],
    ['2023-02-28', '2024-02-29', 12, 'long'],
    ['2022-06-10', '2024-06-10', 24, 'short'], // exactly 24 months (731 days)
    ['2022-06-10', '2024-06-11', 24, 'long'],
    ['2021-04-01', '2024-04-01', 36, 'short'], // exactly 36 months (1,096 days)
    ['2021-04-01', '2024-04-02', 36, 'long'],
    ['2025-04-01', '2028-04-01', 36, 'short'], // 1,096 days again (2028 is a leap year)
    ['2025-04-01', '2028-04-02', 36, 'long'],
    ['2023-08-31', '2024-08-31', 12, 'short'],
    ['2023-08-31', '2024-09-01', 12, 'long'],
  ];
  it.each(cases)('acquired %s, sold %s, threshold %i months -> %s', (acquired, sold, months, term) => {
    expect(isLongTermByMonths(acquired, sold, months) ? 'long' : 'short').toBe(term);
    expect(isLongTerm(acquired, sold, months / 12 * 365) ? 'long' : 'short').toBe(term);
  });

  it('regression: a sale exactly 12 months after a purchase is short term even when the year holds a leap day', () => {
    // Before the fix the test was "holding days > 365": 15 Jan 2024 -> 15 Jan 2025 is 366 days and was reported long term.
    const events = [
      { id: 1, kind: 'buy', date: '2024-01-15', quantity: '10', gross: '1000' },
      { id: 2, kind: 'sell', date: '2025-01-15', quantity: '10', gross: '1500' },
    ];
    const out = production(events, 'fifo');
    expect(out.closures[0]).toMatchObject({ days: 366, term: 'short', gain: '500.0000' });
    expect(longTermFrom('2024-01-15', 365)).toBe('2025-01-16');
  });

  it('a threshold that is not a whole number of years stays a plain day count', () => {
    expect(isLongTerm('2024-01-01', '2024-04-10', 100)).toBe(false); // 100 days
    expect(isLongTerm('2024-01-01', '2024-04-11', 100)).toBe(true); // 101 days
  });

  it('every acquisition date over nine years agrees with the reference on both sides of the boundary', () => {
    for (const years of [1, 2, 3]) {
      for (let d = '2019-01-01'; d <= '2027-12-31'; d = plusDay(d)) {
        const boundary = plusMonths(d, 12 * years);
        for (const sold of [boundary, plusDay(boundary)]) {
          const want = isLongTermByMonths(d, sold, 12 * years);
          if (isLongTerm(d, sold, 365 * years) !== want) throw new Error(`acquired ${d} sold ${sold} ${years}y: expected ${want}`);
        }
      }
    }
  });
});

function plusDay(s) {
  const d = new Date(`${s}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function randomBook(r) {
  const events = [];
  let date = r.date('2019-01-01', '2021-12-31');
  let id = 0;
  let heldMicro = 0;
  const steps = r.int(3, 40);
  const fractional = r.chance(0.3);
  for (let i = 0; i < steps; i += 1) {
    if (r.chance(0.7)) date = r.date(date, plusN(date, r.pick([0, 1, 5, 40, 200, 366, 400])));
    id += 1;
    const sell = heldMicro > 0 && r.chance(0.45);
    if (sell) {
      const all = r.chance(0.15);
      const micro = all ? heldMicro : Math.max(1, Math.min(heldMicro, fractional ? r.int(1, heldMicro) : Math.max(1, Math.floor(r.int(1, heldMicro) / 1e6)) * 1e6));
      heldMicro -= micro;
      const quantity = (micro / 1e6).toFixed(6);
      events.push({ id, kind: 'sell', date, quantity, gross: r.decimal(1, 5000000, 2), charges: r.decimal(0, 0.9, 2) });
    } else {
      const quantity = fractional ? r.decimal(0.001, 5000, 3) : String(r.int(1, 5000));
      heldMicro += Math.round(Number(quantity) * 1e6);
      events.push({ id, kind: 'buy', date, quantity, gross: r.decimal(1, 5000000, 2), charges: r.decimal(0, 500, 2) });
    }
  }
  return events;
}
const plusN = (s, n) => {
  const d = new Date(`${s}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

describe('differential: random books, production == reference to the last decimal', () => {
  for (const method of ['fifo', 'lifo', 'highest_cost', 'average']) {
    it(`${method}: 400 seeded books (closures, remaining lots, terms)`, () => {
      scenarios(400, (r, seed) => {
        const events = randomBook(r);
        const years = r.pick([1, 2, 3]);
        const ref = replayReference(events, method, 12 * years);
        const prod = production(events, method, 365 * years);
        expect(prod.closures, `seed ${seed} ${method} closures`).toEqual(ref.closures);
        expect(prod.lots, `seed ${seed} ${method} lots`).toEqual(ref.lots);
      });
    });
  }

  it('invariants on 400 books: quantity and cost are conserved, proceeds add up to the net sale, days match a day-by-day count', () => {
    scenarios(400, (r, seed) => {
      const events = randomBook(r);
      const method = r.pick(['fifo', 'lifo', 'highest_cost', 'average']);
      const out = production(events, method);
      const cents = (s) => BigInt(s.replace('.', ''));
      const bought = events.filter((e) => e.kind === 'buy');
      const sold = events.filter((e) => e.kind === 'sell');
      const sum = (list, f) => list.reduce((s, x) => s + f(x), 0n);
      const costIn = sum(bought, (e) => cents(Number(e.gross).toFixed(4)) + cents(Number(e.charges).toFixed(4)));
      expect(sum(out.closures, (c) => cents(c.cost)) + sum(out.lots, (l) => cents(l.cost)), `seed ${seed} cost`).toBe(costIn);
      expect(sum(out.closures, (c) => cents(c.quantity)) + sum(out.lots, (l) => cents(l.quantity)), `seed ${seed} quantity`).toBe(sum(bought, (e) => cents(Number(e.quantity).toFixed(6))));
      for (const s of sold) {
        const mine = out.closures.filter((c) => c.sell === s.id);
        expect(sum(mine, (c) => cents(c.proceeds)), `seed ${seed} proceeds of ${s.id}`).toBe(cents(Number(s.gross).toFixed(4)) - cents(Number(s.charges).toFixed(4)));
        expect(sum(mine, (c) => cents(c.quantity)), `seed ${seed} quantity of ${s.id}`).toBe(cents(Number(s.quantity).toFixed(6)));
      }
      for (const c of out.closures) expect(c.days).toBe(daysHeld(events.find((e) => e.id === c.lot).date, events.find((e) => e.id === c.sell).date));
    });
  });
});
