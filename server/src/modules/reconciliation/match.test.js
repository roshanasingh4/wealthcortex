import { describe, expect, it } from 'vitest';
import { ageBucket, ageBuckets, compareBalances, matchTransactions, toleranceOf, withinTolerance } from './match.js';

const pick = (lines) => lines.map((l) => [l.key, l.ours, l.theirs, l.difference, l.status]);

describe('compareBalances', () => {
  it('matches equal balances and reports each kind of difference', () => {
    const ours = [{ key: 'A|1', value: '100' }, { key: 'A|2', value: '50' }, { key: 'A|3', value: '10' }];
    const theirs = [{ key: 'A|1', value: '100.000000' }, { key: 'A|2', value: '45' }, { key: 'A|4', value: '7' }];
    const out = compareBalances(ours, theirs);
    expect(pick(out.lines)).toEqual([
      ['A|1', '100.000000', '100.000000', '0.000000', 'matched'],
      ['A|2', '50.000000', '45.000000', '5.000000', 'quantity'],
      ['A|3', '10.000000', null, '10.000000', 'missing_theirs'],
      ['A|4', null, '7.000000', '-7.000000', 'missing_ours'],
    ]);
    expect(out).toMatchObject({ matched: 1, breaks: 3 });
  });

  it('treats a difference up to the tolerance as a match, and one just over as a break', () => {
    const run = (theirs, tolerance) => compareBalances([{ key: 'A', value: '1000.00' }], [{ key: 'A', value: theirs }], { tolerance, type: 'amount' }).lines[0];
    expect(run('1000.50', '0.5')).toMatchObject({ status: 'matched', difference: '-0.500000' });
    expect(run('999.50', '0.5')).toMatchObject({ status: 'matched', difference: '0.500000' });
    expect(run('1000.51', '0.5')).toMatchObject({ status: 'amount', difference: '-0.510000' });
    expect(run('1000.01', 0)).toMatchObject({ status: 'amount' });
  });

  it('adds up several statement lines for one key and ignores zero against nothing', () => {
    const out = compareBalances(
      [{ key: 'A|1', value: '100' }],
      [{ key: 'A|1', value: '60', row_no: 2 }, { key: 'A|1', value: '40', row_no: 3 }, { key: 'A|2', value: '0', row_no: 4 }],
    );
    expect(pick(out.lines)).toEqual([['A|1', '100.000000', '100.000000', '0.000000', 'matched'], ['A|2', null, '0.000000', '0.000000', 'matched']]);
    expect(out.lines[0].theirs_item.row_no).toBe(2);
  });

  it('copes with a negative balance and with nothing at all', () => {
    expect(pick(compareBalances([{ key: 'A', value: '-250.5' }], [{ key: 'A', value: '-250.50' }], { type: 'amount' }).lines)).toEqual([['A', '-250.500000', '-250.500000', '0.000000', 'matched']]);
    expect(compareBalances([], [])).toEqual({ lines: [], matched: 0, breaks: 0 });
  });
});

describe('matchTransactions', () => {
  const o = (id, extra = {}) => ({ id, account_id: 1, security_id: 9, date: '2025-03-14', quantity: '100', amount: '-25195.34', reference: null, ...extra });
  const t = (id, extra = {}) => ({ id, account_id: 1, security_id: 9, date: '2025-03-14', quantity: '100', amount: '25195.34', reference: null, ...extra });
  const pairs = (out) => out.pairs.map((p) => [p.ours.id, p.theirs.id, p.by, p.status]);

  it('pairs on reference first, whatever the case, and flags a pair that disagrees', () => {
    const out = matchTransactions(
      [o(1, { reference: 'CN-1' }), o(2, { reference: 'cn-2', quantity: '90' }), o(3, { reference: 'CN-3', amount: '-25000' }), o(4, { reference: 'CN-4', date: '2025-03-13' })],
      [t(11, { reference: 'cn-1' }), t(12, { reference: 'CN-2' }), t(13, { reference: 'CN-3' }), t(14, { reference: 'CN-4' })],
    );
    expect(pairs(out)).toEqual([[1, 11, 'reference', 'matched'], [2, 12, 'reference', 'quantity'], [3, 13, 'reference', 'amount'], [4, 14, 'reference', 'matched']]);
    expect(out).toMatchObject({ matched: 2, unmatched_ours: [], unmatched_theirs: [] });
  });

  it('does not pair the same reference across accounts', () => {
    const out = matchTransactions([o(1, { reference: 'X', account_id: 2 })], [t(11, { reference: 'X' })]);
    expect(out.pairs).toEqual([]);
    expect(out.unmatched_ours.map((x) => x.id)).toEqual([1]);
    expect(out.unmatched_theirs.map((x) => x.id)).toEqual([11]);
  });

  it('falls back to account, security, date, quantity and amount, ignoring signs', () => {
    const out = matchTransactions([o(1, { quantity: '40', amount: '474' })], [t(11, { quantity: '-40', amount: '474.00', reference: 'THEIR-REF' })]);
    expect(pairs(out)).toEqual([[1, 11, 'attributes', 'matched']]);
  });

  it('accepts an amount within the tolerance and refuses one outside it', () => {
    const ours = [o(1, { amount: '-25195.34' })];
    expect(pairs(matchTransactions(ours, [t(11, { amount: '25195.84' })], { tolerance: '0.5' }))).toEqual([[1, 11, 'attributes', 'matched']]);
    const out = matchTransactions(ours, [t(11, { amount: '25195.85' })], { tolerance: '0.5' });
    expect(out.pairs).toEqual([]);
    expect([out.unmatched_ours.length, out.unmatched_theirs.length]).toEqual([1, 1]);
    // A statement row without an amount is matched on the other attributes alone.
    expect(pairs(matchTransactions(ours, [t(11, { amount: null })]))).toEqual([[1, 11, 'attributes', 'matched']]);
  });

  it('leaves what is on one side only unmatched', () => {
    const out = matchTransactions([o(1), o(2, { date: '2025-03-17' })], [t(11), t(12, { security_id: 8 }), t(13, { quantity: '5' })]);
    expect(pairs(out)).toEqual([[1, 11, 'attributes', 'matched']]);
    expect(out.unmatched_ours.map((x) => x.id)).toEqual([2]);
    expect(out.unmatched_theirs.map((x) => x.id)).toEqual([12, 13]);
  });

  it('uses each row once when several candidates fit, taking the closest amount and then the lowest id', () => {
    // Two identical purchases in the books, three on the statement: the third has nothing left to pair with.
    let out = matchTransactions([o(2), o(1)], [t(11), t(12), t(13)]);
    expect(pairs(out)).toEqual([[1, 11, 'attributes', 'matched'], [2, 12, 'attributes', 'matched']]);
    expect(out.unmatched_theirs.map((x) => x.id)).toEqual([13]);

    // Two of ours within tolerance: the closer amount wins, not the first.
    out = matchTransactions([o(1, { amount: '-1000.40' }), o(2, { amount: '-1000.10' })], [t(11, { amount: '1000.00' })], { tolerance: '0.5' });
    expect(pairs(out)).toEqual([[2, 11, 'attributes', 'matched']]);
    expect(out.unmatched_ours.map((x) => x.id)).toEqual([1]);

    // One of ours, two statement rows: the first in the file takes it.
    out = matchTransactions([o(1)], [t(11), t(12)]);
    expect(pairs(out)).toEqual([[1, 11, 'attributes', 'matched']]);
    expect(out.unmatched_theirs.map((x) => x.id)).toEqual([12]);
  });

  it('keeps a reference pair out of the second pass', () => {
    // Ours #1 carries the reference; the statement row without one must take ours #2, not #1.
    const out = matchTransactions([o(1, { reference: 'R' }), o(2)], [t(11), t(12, { reference: 'R' })]);
    expect(pairs(out)).toEqual([[1, 12, 'reference', 'matched'], [2, 11, 'attributes', 'matched']]);
  });
});

describe('withinTolerance and toleranceOf', () => {
  it('allows the absolute figure or the percentage of the statement figure, whichever is wider', () => {
    // 0.25% of 2,000 on the statement is 5; the absolute tolerance is 2.
    const t = { abs: '2', pct: '0.25' };
    expect(withinTolerance('2005', '2000', t)).toBe(true); // 5 = 0.25% of 2,000
    expect(withinTolerance('1995', '2000', t)).toBe(true);
    expect(withinTolerance('2005.01', '2000', t)).toBe(false);
    // 0.25% of 400 is 1, so the absolute 2 is what allows a difference of 2 here.
    expect(withinTolerance('402', '400', t)).toBe(true);
    expect(withinTolerance('402.000001', '400', t)).toBe(false);
    expect(withinTolerance('100', '100.5', '0.5')).toBe(true);
    expect(withinTolerance('100', '100.51', '0.5')).toBe(false);
  });

  it('never matches a figure against nothing by percentage', () => {
    expect(withinTolerance('3', '0', { abs: '0', pct: '100' })).toBe(false);
    expect(withinTolerance('3', '0', { abs: '3', pct: '0' })).toBe(true);
    // The percentage is of the statement's figure, not ours: 10% of 100 is 10, 10% of 111 is 11.1.
    expect(withinTolerance('111', '100', { pct: '10' })).toBe(false);
    expect(withinTolerance('100', '111', { pct: '10' })).toBe(true);
  });

  it('gives a security type its own rule and everything else the default', () => {
    const rules = { default: { abs: '1', pct: '0' }, by_type: { 7: { abs: '0.001', pct: '0.5' } } };
    expect(toleranceOf(rules, 7)).toEqual({ abs: '0.001', pct: '0.5' });
    expect(toleranceOf(rules, 8)).toEqual({ abs: '1', pct: '0' });
    expect(toleranceOf(rules)).toEqual({ abs: '1', pct: '0' });
    expect(toleranceOf(null, 7)).toEqual({ abs: '0', pct: '0' });
    expect(toleranceOf({ default: { abs: '1' }, by_type: {} }, 'constructor')).toEqual({ abs: '1', pct: '0' });
  });

  it('compareBalances takes a tolerance per line', () => {
    const tolerance = (item) => (item.type === 'fund' ? { abs: '0.01' } : { abs: '0' });
    const out = compareBalances(
      [{ key: 'A|1', value: '100.005', type: 'fund' }, { key: 'A|2', value: '100.005', type: 'equity' }],
      [{ key: 'A|1', value: '100' }, { key: 'A|2', value: '100' }], { tolerance });
    expect(out.lines.map((l) => l.status)).toEqual(['matched', 'quantity']);
  });
});

describe('ageBucket', () => {
  it('puts each age in its bucket, edges included', () => {
    expect(ageBuckets().map((b) => b.key)).toEqual(['d0_1', 'd2_3', 'd4_7', 'd8_30', 'd31']);
    expect([0, 1, 2, 3, 4, 7, 8, 30, 31, 400].map(ageBucket)).toEqual(['d0_1', 'd0_1', 'd2_3', 'd2_3', 'd4_7', 'd4_7', 'd8_30', 'd8_30', 'd31', 'd31']);
    expect(ageBucket(-3)).toBe('d0_1'); // a statement dated after today
  });
});

describe('matchTransactions: several lines against one, and a date window', () => {
  const row = (id, o = {}) => ({ id, account_id: 1, security_id: 9, date: '2025-03-10', quantity: '100', amount: '1000', reference: null, type: 'BUY', ...o });

  it('matches part fills on the statement that add up to one book entry', () => {
    // Books: one buy of 100 for 1,000.00. Statement: fills of 60 (600.10) and 40 (399.95) = 100 for 1,000.05.
    const ours = [row(1)];
    const theirs = [row(11, { quantity: '60', amount: '600.10' }), row(12, { quantity: '40', amount: '399.95' })];
    const exact = matchTransactions(ours, theirs, { groups: true });
    expect(exact.groups).toEqual([]); // amounts differ by 0.05 and nothing is allowed
    expect(exact.unmatched_theirs).toHaveLength(2);
    const out = matchTransactions(ours, theirs, { groups: true, tolerance: '0.05' });
    expect(out.groups).toHaveLength(1);
    expect(out.groups[0]).toMatchObject({ one: 'ours', ours: [ours[0]], theirs });
    expect(out).toMatchObject({ unmatched_ours: [], unmatched_theirs: [], matched: 1 });
    // Without `groups` the three rows stay unmatched, as before.
    expect(matchTransactions(ours, theirs, { tolerance: '0.05' })).toMatchObject({ matched: 0, unmatched_ours: ours, unmatched_theirs: theirs });
  });

  it('picks the lines that add up and leaves the rest', () => {
    // 100 = 70 + 30; the line of 25 belongs to nothing.
    const ours = [row(1)];
    const theirs = [row(11, { quantity: '70', amount: '700' }), row(12, { quantity: '25', amount: '250' }), row(13, { quantity: '30', amount: '300' })];
    const out = matchTransactions(ours, theirs, { groups: true });
    expect(out.groups[0].theirs.map((t) => t.id)).toEqual([11, 13]);
    expect(out.unmatched_theirs.map((t) => t.id)).toEqual([12]);
  });

  it('matches several book entries of one type against one statement line, never a buy with a sell', () => {
    const theirs = [row(21, { quantity: '150', amount: '1500', type: null })];
    const buys = [row(1, { quantity: '100', amount: '1000' }), row(2, { quantity: '50', amount: '500' })];
    expect(matchTransactions(buys, theirs, { groups: true }).groups[0]).toMatchObject({ one: 'theirs', ours: buys });
    const mixed = [row(1, { quantity: '100', amount: '1000' }), row(2, { quantity: '50', amount: '500', type: 'SELL' })];
    expect(matchTransactions(mixed, theirs, { groups: true })).toMatchObject({ groups: [], matched: 0 });
  });

  it('does not group across dates, securities or accounts, and a one-to-one match comes first', () => {
    const ours = [row(1), row(2, { quantity: '60', amount: '600' })];
    const theirs = [row(11, { quantity: '60', amount: '600' }), row(12, { quantity: '40', amount: '400' }), row(13, { quantity: '60', amount: '600', date: '2025-03-11' })];
    const out = matchTransactions(ours, theirs, { groups: true });
    // 60 pairs one to one with book entry 2; 40 alone does not make 100 and the 60 of the next day is not added to it.
    expect(out.pairs.map((p) => [p.ours.id, p.theirs.id])).toEqual([[2, 11]]);
    expect(out.groups).toEqual([]);
    expect(out.unmatched_ours.map((o) => o.id)).toEqual([1]);
  });

  it('pairs rows a day apart only with a date window, and the same date first', () => {
    const ours = [row(1, { date: '2025-03-10' }), row(2, { date: '2025-03-11' })];
    const theirs = [row(11, { date: '2025-03-11' }), row(12, { date: '2025-03-12' })];
    expect(matchTransactions(ours, theirs).pairs.map((p) => [p.ours.id, p.theirs.id, p.by])).toEqual([[2, 11, 'attributes']]);
    const out = matchTransactions(ours, theirs, { dateWindow: 2 });
    expect(out.pairs.map((p) => [p.ours.id, p.theirs.id, p.by])).toEqual([[2, 11, 'attributes'], [1, 12, 'date_window']]);
    expect(matchTransactions(ours, [row(12, { date: '2025-03-14' })], { dateWindow: 2 }).pairs).toEqual([]);
  });

  it('uses the tolerance of each book entry, as a percentage too', () => {
    // 0.1% of the statement amount 10,000 is 10: 10,009 matches and 10,011 does not.
    const toleranceFor = () => ({ abs: '0', pct: '0.1' });
    const theirs = [row(11, { amount: '10000' })];
    expect(matchTransactions([row(1, { amount: '10009' })], theirs, { toleranceFor }).matched).toBe(1);
    expect(matchTransactions([row(1, { amount: '10011' })], theirs, { toleranceFor }).matched).toBe(0);
  });
});
