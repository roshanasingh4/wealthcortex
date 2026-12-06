import { describe, expect, it } from 'vitest';
import { FIELDS_BY_KIND, explain, fieldsFor, payloadFromValues, valuesFromRow } from './kinds.js';

describe('tax deducted by threshold and residency', () => {
  it('is asked for on the kinds that pay income, and on no other', () => {
    for (const kind of ['dividend', 'fund_dividend', 'coupon']) {
      expect(FIELDS_BY_KIND[kind]).toEqual(expect.arrayContaining(['tds_rate', 'tds_threshold', 'tds_rate_non_resident']));
      expect(fieldsFor(kind).map((f) => f.name)).toEqual(expect.arrayContaining(['tds_threshold', 'tds_rate_non_resident']));
    }
    for (const kind of ['bonus', 'split', 'merger', 'redemption']) expect(FIELDS_BY_KIND[kind]).not.toContain('tds_threshold');
  });

  it('is explained in the summary of what will happen', () => {
    const base = { kind: 'dividend', rate: '12.5', tds_rate: '10' };
    expect(explain({ ...base, tds_threshold: '5000', tds_rate_non_resident: '20' })).toContain('Tax of 10% is deducted from accounts receiving more than 5000 and posted as a separate transaction. Non-resident accounts are taxed at 20%.');
    expect(explain(base)).toContain('Tax of 10% is deducted and posted as a separate transaction.');
    expect(explain(base)).not.toContain('Non-resident');
  });

  it('is sent for a dividend and cleared for a kind that does not use it', () => {
    const values = { ...valuesFromRow(null), security_id: 4, ex_date: '2025-03-10', rate: '12.5', tds_rate: '10', tds_threshold: '5000', tds_rate_non_resident: '20' };
    expect(payloadFromValues({ ...values, kind: 'dividend' })).toMatchObject({ tds_rate: '10', tds_threshold: '5000', tds_rate_non_resident: '20' });
    expect(payloadFromValues({ ...values, kind: 'bonus', ratio_old: '1', ratio_new: '1' })).toMatchObject({ tds_threshold: null, tds_rate_non_resident: null });
    expect(valuesFromRow({ kind: 'dividend', tds_threshold: '5000.0000', tds_rate_non_resident: '20.000000', payload: {} })).toMatchObject({ tds_threshold: '5000', tds_rate_non_resident: '20' });
  });
});
