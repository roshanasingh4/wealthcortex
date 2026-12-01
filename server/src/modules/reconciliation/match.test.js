import { describe, expect, it } from 'vitest';
import { compareBalances, matchTransactions } from './match.js';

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
