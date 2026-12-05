// Corporate actions: production (corporate-actions/plan.js) against the independent reference.
// The production plan is a list of transactions; here they are applied to the lots (a CA_OUT of the
// whole holding removes every lot of that security, each CA_IN adds one) and the resulting lots are
// compared with the reference lot by lot: quantity, cost and acquisition date.

import { describe, expect, it } from 'vitest';
import { planCorporateAction } from '../../src/modules/corporate-actions/plan.js';
import { scenarios } from './rng.js';
import { afterAction, cashOnHolding } from './corporate-actions.ref.js';

const DATE = '2025-02-10';
const sec = (id, whole) => ({ id, family: whole ? 'equity' : 'fund', face_value: '10' });
const f6 = (v) => Number(v).toFixed(6);
const f4 = (v) => Number(v).toFixed(4);

function productionAfter(action, lots, { whole = true, wholeNew = true } = {}) {
  const ca = { id: 1, security_id: 1, new_security_id: 2, ex_date: DATE, fraction_handling: 'drop', rate_is_percent: false, ...action };
  const plan = planCorporateAction(ca, lots.map((l, i) => ({ lot_id: i + 1, quantity: l.quantity, cost: l.cost, acquired_date: l.acquired })), { security: sec(1, whole), newSecurity: sec(2, wholeNew) });
  let held = lots.map((l) => ({ security: 1, quantity: f6(l.quantity), cost: f4(l.cost), acquired: l.acquired }));
  for (const s of plan.steps) {
    if (s.type === 'CA_OUT' || s.type === 'CA_RETURN') held = held.filter((h) => h.security !== s.security_id);
    else if (s.type === 'CA_IN') held.push({ security: s.security_id, quantity: f6(s.quantity), cost: f4(s.cost_override), acquired: s.acquired_date });
  }
  held.sort((a, b) => (a.security - b.security) || (a.acquired < b.acquired ? -1 : a.acquired > b.acquired ? 1 : 0)
    || (a.quantity < b.quantity ? -1 : a.quantity > b.quantity ? 1 : 0) || (a.cost < b.cost ? -1 : a.cost > b.cost ? 1 : 0));
  return { lots: held, entitled: plan.entitled_quantity, fraction: plan.fraction, plan };
}

const LOTS = [
  { quantity: '100', cost: '1000.00', acquired: '2023-01-10' },
  { quantity: '50', cost: '900.00', acquired: '2024-06-01' },
];
const total = (lots, security, key) => lots.filter((l) => l.security === security).reduce((s, l) => s + Number(l[key]), 0);

describe('worked examples', () => {
  it('bonus 1:1 (adjustment factor (A + B) / B = 2): quantity doubles, cost per share halves, bonus shares cost nil and are held from allotment', () => {
    for (const side of [afterAction({ kind: 'bonus', ratio_old: '1', ratio_new: '1', date: DATE }, LOTS), productionAfter({ kind: 'bonus', ratio_old: '1', ratio_new: '1' }, LOTS)]) {
      expect(side.lots).toEqual([
        { security: 1, quantity: '100.000000', cost: '1000.0000', acquired: '2023-01-10' },
        { security: 1, quantity: '50.000000', cost: '900.0000', acquired: '2024-06-01' },
        { security: 1, quantity: '100.000000', cost: '0.0000', acquired: DATE },
        { security: 1, quantity: '50.000000', cost: '0.0000', acquired: DATE },
      ]);
      // 1,900 over 150 shares = 12.6667 before; over 300 shares = 6.3333 after
      expect(total(side.lots, 1, 'cost') / total(side.lots, 1, 'quantity')).toBeCloseTo(12.666667 / 2, 6);
    }
  });

  it('split 1 into 5 (face value 10 to 2) and consolidation 10 into 1: cost and dates carry over', () => {
    for (const side of [afterAction({ kind: 'split', ratio_old: '1', ratio_new: '5', date: DATE }, LOTS), productionAfter({ kind: 'split', ratio_old: '1', ratio_new: '5' }, LOTS)]) {
      expect(side.lots).toEqual([
        { security: 1, quantity: '500.000000', cost: '1000.0000', acquired: '2023-01-10' },
        { security: 1, quantity: '250.000000', cost: '900.0000', acquired: '2024-06-01' },
      ]);
    }
    for (const side of [afterAction({ kind: 'split', ratio_old: '10', ratio_new: '1', date: DATE }, LOTS), productionAfter({ kind: 'split', ratio_old: '10', ratio_new: '1' }, LOTS)]) {
      expect(side.lots).toEqual([
        { security: 1, quantity: '10.000000', cost: '1000.0000', acquired: '2023-01-10' },
        { security: 1, quantity: '5.000000', cost: '900.0000', acquired: '2024-06-01' },
      ]);
    }
  });

  it('merger 3 new for 2 old: new shares take the old cost and holding period', () => {
    for (const side of [afterAction({ kind: 'merger', ratio_old: '2', ratio_new: '3', date: DATE }, LOTS), productionAfter({ kind: 'merger', ratio_old: '2', ratio_new: '3' }, LOTS)]) {
      expect(side.lots).toEqual([
        { security: 2, quantity: '150.000000', cost: '1000.0000', acquired: '2023-01-10' },
        { security: 2, quantity: '75.000000', cost: '900.0000', acquired: '2024-06-01' },
      ]);
    }
  });

  it('demerger 1 new for 4 held with 20% of cost to the new company', () => {
    // lot 1: 1,000 -> 800 stays, 200 moves with 25 shares; lot 2: 900 -> 720 stays, 180 moves with 12 shares (12.5 rounded down)
    for (const side of [afterAction({ kind: 'demerger', ratio_old: '4', ratio_new: '1', cost_split_pct: '20', date: DATE }, LOTS), productionAfter({ kind: 'demerger', ratio_old: '4', ratio_new: '1', cost_split_pct: '20' }, LOTS)]) {
      expect(side.lots).toEqual([
        { security: 1, quantity: '100.000000', cost: '800.0000', acquired: '2023-01-10' },
        { security: 1, quantity: '50.000000', cost: '720.0000', acquired: '2024-06-01' },
        { security: 2, quantity: '25.000000', cost: '200.0000', acquired: '2023-01-10' },
        { security: 2, quantity: '12.000000', cost: '180.0000', acquired: '2024-06-01' },
      ]);
      expect(side.entitled).toBe('37.000000');
      expect(side.fraction).toBe('0.500000');
    }
  });

  it('rights 1 for 7 on 150 shares: entitled to 21, the holding itself is unchanged', () => {
    for (const side of [afterAction({ kind: 'rights', ratio_old: '7', ratio_new: '1', date: DATE }, LOTS), productionAfter({ kind: 'rights', ratio_old: '7', ratio_new: '1' }, LOTS)]) {
      expect(side.entitled).toBe('21.000000');
      expect(side.lots).toHaveLength(2);
    }
  });

  it('dividend 2.50 a share on 150 with 10% tax deducted; coupon and redemption on a bond', () => {
    expect(cashOnHolding('150', '2.5', '10')).toEqual({ gross: '375.0000', tds: '37.5000' });
    const div = productionAfter({ kind: 'dividend', rate: '2.5', tds_rate: '10' }, LOTS).plan;
    expect([div.cash, div.tds]).toEqual(['375.0000', '37.5000']);
    // 10 bonds of 1,000 at 8% paid twice a year: 10 x 1,000 x 8% / 2 = 400; redeemed at 1,000 each = 10,000
    const bond = { id: 1, family: 'debt', face_value: '1000', coupon_rate: '8', coupon_frequency: 2 };
    const lots = [{ lot_id: 1, quantity: '10', cost: '9800', acquired_date: '2024-05-01' }];
    expect(planCorporateAction({ id: 1, security_id: 1, kind: 'coupon', payment_date: DATE }, lots, { security: bond }).cash).toBe('400.0000');
    expect(planCorporateAction({ id: 1, security_id: 1, kind: 'redemption', payment_date: DATE }, lots, { security: bond }).cash).toBe('10000.0000');
  });
});

function randomLots(r, whole) {
  const n = r.int(1, 8);
  const lots = [];
  let date = r.date('2018-01-01', '2020-12-31');
  for (let i = 0; i < n; i += 1) {
    date = r.date(date, '2024-12-31');
    lots.push({ quantity: whole ? String(r.int(1, r.pick([5, 50, 5000]))) : r.decimal(0.001, 5000, 3), cost: r.decimal(0, 900000, 2), acquired: date });
  }
  return lots.sort((a, b) => (a.acquired < b.acquired ? -1 : a.acquired > b.acquired ? 1 : 0));
}
const randomRatio = (r) => r.pick([['1', '1'], ['2', '1'], ['1', '2'], ['10', '1'], ['1', '10'], ['3', '2'], ['7', '3'], ['5', '2'], ['100', '37'], ['4', '1'], ['2.5', '1']]);

describe('differential: 400 seeded holdings per kind, production == reference lot by lot', () => {
  for (const kind of ['bonus', 'split', 'merger', 'demerger', 'rights']) {
    it(kind, () => {
      scenarios(400, (r, seed) => {
        const whole = r.chance(0.75);
        const wholeNew = r.chance(0.75);
        const lots = randomLots(r, whole);
        const [oldR, newR] = randomRatio(r);
        const action = { kind, ratio_old: oldR, ratio_new: newR, cost_split_pct: r.decimal(0.5, 99.5, 2), date: DATE };
        const ref = afterAction(action, lots, { whole, wholeNew });
        const prod = productionAfter(action, lots, { whole, wholeNew });
        expect(prod.lots, `seed ${seed} ${kind} ${oldR}:${newR} lots`).toEqual(ref.lots);
        expect(prod.entitled, `seed ${seed} entitled`).toBe(ref.entitled);
        expect(prod.fraction, `seed ${seed} fraction`).toBe(ref.fraction);
        // Cost is never created or lost by a bonus, split, merger or demerger.
        if (Number(ref.entitled) > 0 || kind === 'bonus' || kind === 'rights' || kind === 'demerger') {
          const before = lots.reduce((s, l) => s + Math.round(Number(l.cost) * 10000), 0);
          const after = prod.lots.reduce((s, l) => s + Math.round(Number(l.cost) * 10000), 0);
          expect(after, `seed ${seed} cost conserved`).toBe(before);
        }
      });
    });
  }

  it('dividend and tax deducted, 400 holdings', () => {
    scenarios(400, (r, seed) => {
      const lots = randomLots(r, r.chance(0.7));
      const rate = r.decimal(0.01, 250, r.pick([2, 4]));
      const tds = r.pick(['0', '10', '20', '7.5']);
      const units = lots.reduce((s, l) => s + Math.round(Number(l.quantity) * 1000), 0) / 1000;
      const ref = cashOnHolding(units.toFixed(3), rate, tds);
      const plan = productionAfter({ kind: 'dividend', rate, tds_rate: tds }, lots).plan;
      expect([plan.cash, plan.tds], `seed ${seed}`).toEqual([ref.gross, ref.tds]);
    });
  });
});

describe('regression: equal fractional remainders go to the earliest lot', () => {
  it('2 for 3 on lots of 1 and 10 shares: 0.67 and 6.67 have the same remainder, the first lot gets the spare share', async () => {
    // 11 x 2/3 = 7.33 -> 7 whole shares; floors are 0 and 6, one spare share. Both remainders are exactly 2/3.
    // Before the fix the remainders were compared after division (0.666...67 against 0.666...7 with one digit fewer),
    // so the second lot won: [0, 7].
    const { allocate } = await import('../../src/modules/corporate-actions/plan.js');
    expect(allocate(['1', '10'], 2, 3).parts.map(String)).toEqual(['1', '6']);
  });
});
