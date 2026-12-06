// Transaction tax charged to expense, and tax deducted by residency and threshold: production against the
// independent references in lots.ref.js and corporate-actions.ref.js. Pure: no database.

import { describe, expect, it } from 'vitest';
import { replay } from '../../src/modules/transactions/engine.js';
import { planCorporateAction, tdsRateFor } from '../../src/modules/corporate-actions/plan.js';
import { scenarios } from './rng.js';
import { replayReference } from './lots.ref.js';
import { incomeWithTax } from './corporate-actions.ref.js';

const FLAGS = {
  buy: { type_code: 'BUY', type_family: 'equity', qty_effect: 1, cash_effect: -1, lot_action: 'open', native_treatment: 'cash' },
  sell: { type_code: 'SELL', type_family: 'equity', qty_effect: -1, cash_effect: 1, lot_action: 'close', native_treatment: 'cash' },
};
// `charges` of an event = brokerage + taxes; `stt` is the part of taxes that is transaction tax, charged to expense.
const toTxn = (e) => ({
  id: e.id, security_id: 1, trade_date: e.date, acquired_date: null, quantity: e.quantity, gross_amount: e.gross,
  brokerage: (Number(e.charges) - Number(e.stt)).toFixed(4), taxes: e.stt, stt: e.stt, stt_treatment: 'expense',
  other_charges: '0', accrued_interest: '0', cost_override: null, capital_treatment: 'cash', income_kind: null, expense_kind: null, ...FLAGS[e.kind],
});

function production(events, method) {
  const { state, steps } = replay(events.map(toTxn), { lotMethod: method, longTermDays: 365 });
  const net = (code) => steps.flatMap((s) => s.entries).filter((l) => l.code === code).reduce((sum, l) => sum + Number(l.debit) - Number(l.credit), 0);
  return {
    lots: state.lots.map((l) => ({ id: l.open_txn_id, acquired: l.acquired_date, open: l.open_date, quantity: l.quantity_remaining.toFixed(6), cost: l.cost_remaining.toFixed(4) })),
    closures: steps.flatMap((s) => s.closures.map((c) => ({
      sell: c.close_txn_id, lot: c.lot.open_txn_id, quantity: c.quantity.toFixed(6), cost: c.cost.toFixed(4), proceeds: c.proceeds.toFixed(4), gain: c.gain.toFixed(4),
      days: c.holding_days, term: c.term,
    }))),
    sttExpense: net('STT'),
    bank: net('BANK'),
  };
}

describe('transaction tax charged to expense', () => {
  it('worked example: 100 bought at 200, 40 sold at 250', () => {
    // Buy: charges 46.60 of which tax 20 -> cost 20,000 + 46.60 - 20 = 20,026.60
    // Sell: charges 21.80 of which tax 10 -> proceeds for gain 10,000 - 21.80 + 10 = 9,988.20; cost 20,026.60 x 40/100 = 8,010.64
    const events = [
      { id: 1, kind: 'buy', date: '2025-01-06', quantity: '100', gross: '20000', charges: '46.60', stt: '20' },
      { id: 2, kind: 'sell', date: '2025-02-06', quantity: '40', gross: '10000', charges: '21.80', stt: '10' },
    ];
    for (const side of [replayReference(events, 'fifo'), production(events, 'fifo')]) {
      expect(side.closures.map((c) => [c.cost, c.proceeds, c.gain])).toEqual([['8010.6400', '9988.2000', '1977.5600']]);
      expect(side.lots.map((l) => l.cost)).toEqual(['12015.9600']);
    }
    const prod = production(events, 'fifo');
    expect(prod.sttExpense).toBeCloseTo(30, 4);
    // Cash is what it would be anyway: -20,046.60 + 9,978.20
    expect(prod.bank).toBeCloseTo(-10068.4, 4);
  });

  for (const method of ['fifo', 'lifo', 'highest_cost', 'average']) {
    it(`${method}: 300 seeded books agree with the reference`, () => {
      scenarios(300, (r, seed) => {
        const events = [];
        let held = 0;
        let day = 0;
        for (let i = 1; i <= r.int(3, 14); i += 1) {
          day += r.int(0, 40);
          const date = new Date(Date.UTC(2023, 0, 2 + day)).toISOString().slice(0, 10);
          const sell = held > 0 && r.chance(0.4);
          const quantity = sell ? r.int(1, held) : r.int(1, 500);
          held += sell ? -quantity : quantity;
          const gross = (quantity * Number(r.decimal(5, 900, 2))).toFixed(2);
          const stt = (Number(gross) * 0.001).toFixed(2);
          const charges = (Number(stt) + Number(gross) * 0.0005).toFixed(2);
          events.push({ id: i, kind: sell ? 'sell' : 'buy', date, quantity: String(quantity), gross, charges, stt });
        }
        const ref = replayReference(events, method, 12);
        const prod = production(events, method);
        expect(prod.closures, `seed ${seed} closures`).toEqual(ref.closures);
        expect(prod.lots, `seed ${seed} lots`).toEqual(ref.lots);
        // Every rupee of the tax reaches the expense account, and nothing else does.
        expect(prod.sttExpense, `seed ${seed} expense`).toBeCloseTo(events.reduce((s, e) => s + Number(e.stt), 0), 2);
      });
    });
  }
});

describe('tax deducted by residency and threshold', () => {
  const lots = (units) => [{ lot_id: 1, quantity: units, cost: '1000', acquired_date: '2024-01-10' }];
  const plan = (action, units, account) => planCorporateAction(
    { id: 1, security_id: 1, kind: 'dividend', ex_date: '2025-03-10', rate_is_percent: false, fraction_handling: 'drop', ...action },
    lots(units), { security: { id: 1, family: 'equity' }, account },
  );

  it('worked examples', () => {
    const action = { rate: '12.50', tds_rate: '10', tds_rate_non_resident: '20', tds_threshold: '5000' };
    // 400 x 12.50 = 5,000: not above the threshold, nothing deducted
    expect(plan(action, '400', { residency: 'resident' })).toMatchObject({ cash: '5000.0000', tds: '0.0000', net_cash: '5000.0000' });
    expect(incomeWithTax('400', '12.50', { pct: '10', nonResidentPct: '20', threshold: '5000' })).toEqual({ gross: '5000.0000', tds: '0.0000', net: '5000.0000' });
    // 401 x 12.50 = 5,012.50: above it, 10% of the whole amount = 501.25
    expect(plan(action, '401', { residency: 'resident' })).toMatchObject({ cash: '5012.5000', tds: '501.2500', net_cash: '4511.2500' });
    // A non-resident holding 10: 125.00 at 20% = 25.00, whatever the threshold
    expect(plan(action, '10', { residency: 'nri' })).toMatchObject({ cash: '125.0000', tds: '25.0000', net_cash: '100.0000' });
    expect(incomeWithTax('10', '12.50', { pct: '10', nonResidentPct: '20', threshold: '5000', resident: false }).tds).toBe('25.0000');
    // No separate rate for non-residents: they are treated as everyone else
    expect(plan({ rate: '12.50', tds_rate: '10', tds_threshold: '5000' }, '10', { residency: 'foreign' }).tds).toBe('0.0000');
    expect(tdsRateFor({ tds_rate: '10' }, undefined, '1').rate.toString()).toBe('10');
    const spared = plan(action, '400', { residency: 'resident' });
    expect(spared.steps.map((s) => s.type)).toEqual(['DIVIDEND']);
    expect(spared.notes[0]).toMatch(/not above the threshold of 5000.00/);
  });

  it('400 seeded holdings agree with the reference', () => {
    scenarios(400, (r, seed) => {
      const units = String(r.int(1, 5000));
      const rate = r.decimal(0.05, 60, r.pick([2, 4]));
      const pct = r.pick(['10', '7.5', '20']);
      const nonResidentPct = r.pick([null, '20', '30.9']);
      const threshold = r.pick([null, '5000', '10000', '0']);
      const resident = r.chance(0.7);
      const ref = incomeWithTax(units, rate, { pct, nonResidentPct, threshold, resident });
      const out = plan({ rate, tds_rate: pct, tds_rate_non_resident: nonResidentPct, tds_threshold: threshold }, units, { residency: resident ? 'resident' : 'nri' });
      expect([out.cash, out.tds, out.net_cash], `seed ${seed}`).toEqual([ref.gross, ref.tds, ref.net]);
    });
  });
});
