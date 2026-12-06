import { describe, expect, it } from 'vitest';
import { explain, fieldsFor, KINDS, payloadFromValues, plainNumber, termsSummary, valuesFromRow } from './kinds.js';

const names = (kind, values = {}) => fieldsFor(kind, { fraction_handling: 'drop', ...values }).map((f) => f.name);

describe('fields by kind', () => {
  it('every kind has its own set of fields', () => {
    for (const { value } of KINDS) expect(fieldsFor(value, {}).length).toBeGreaterThan(0);
    expect(names('dividend')).toEqual(['ex_date', 'record_date', 'payment_date', 'rate', 'rate_is_percent', 'tds_rate', 'tds_threshold', 'tds_rate_non_resident', 'taxable']);
    expect(names('bonus')).toEqual(['ex_date', 'record_date', 'effective_date', 'ratio_new', 'ratio_old', 'fraction_handling']);
    expect(names('rights')).toEqual(['ex_date', 'record_date', 'ratio_new', 'ratio_old']);
    expect(names('name_change')).toEqual(['effective_date', 'new_name', 'new_code', 'new_isin']);
    expect(names('demerger')).toContain('cost_split_pct');
    expect(names('merger')).toContain('new_security_id');
  });

  it('asks for the fraction price only when fractions are paid in cash', () => {
    expect(names('bonus')).not.toContain('fraction_rate');
    expect(names('bonus', { fraction_handling: 'cash' })).toContain('fraction_rate');
  });

  it('labels the ratio and the rate in the words of the kind', () => {
    const label = (kind, name) => fieldsFor(kind, {}).find((f) => f.name === name).label;
    expect(label('bonus', 'ratio_new')).toBe('Bonus shares');
    expect(label('split', 'ratio_old')).toBe('Old shares');
    expect(label('dividend', 'rate')).toBe('Dividend per share');
    expect(label('redemption', 'rate')).toBe('Redemption price per unit');
  });
});

describe('explain', () => {
  it('describes a bonus issue', () => {
    expect(explain({ kind: 'bonus', ratio_old: '2', ratio_new: '1', fraction_handling: 'drop' })).toBe(
      'Each holder receives 1 bonus share for every 2 held. Cost of the original shares is unchanged; bonus shares come in at zero cost and keep the acquisition date of the shares they were issued on. Fractions of a share are dropped.');
  });

  it('describes a dividend with tax and a percent of face value', () => {
    expect(explain({ kind: 'dividend', rate: '2.5', payment_date: '2025-01-31', tds_rate: '10' })).toBe(
      'Each holder receives 2.50 a share on the shares held at the close of the day before the ex-date, paid on 31 Jan 2025. Holdings and cost are unchanged. Tax of 10% is deducted and posted as a separate transaction.');
    expect(explain({ kind: 'dividend', rate: '50', rate_is_percent: true })).toMatch(/receives 50% of face value a share/);
  });

  it('describes splits and consolidations differently', () => {
    expect(explain({ kind: 'split', ratio_old: '1', ratio_new: '5' })).toMatch(/^Every 1 share becomes 5\. Each lot's quantity is multiplied and its cost per share divided/);
    expect(explain({ kind: 'split', ratio_old: '10', ratio_new: '1', fraction_handling: 'cash', fraction_rate: '100' })).toMatch(/Every 10 shares become 1\..*reduced.*paid in cash at 100\.00 a share/);
  });

  it('names the new security for mergers and demergers', () => {
    expect(explain({ kind: 'merger', ratio_old: '3', ratio_new: '2' }, { newSecurity: 'Fjord Holdings' })).toMatch(/Every 3 shares held are exchanged for 2 of Fjord Holdings\. The cost and acquisition date of each lot carry over/);
    expect(explain({ kind: 'demerger', ratio_old: '4', ratio_new: '1', cost_split_pct: '25.000000' }, { newSecurity: 'Garnet Renewables' })).toMatch(
      /Holders keep their shares and receive 1 share of Garnet Renewables for every 4 held\. 25% of the cost of each lot moves to the new shares/);
  });

  it('says what the other kinds do', () => {
    expect(explain({ kind: 'rights', ratio_old: '4', ratio_new: '1' })).toMatch(/records the entitlement only/);
    expect(explain({ kind: 'capital_reduction', rate: '3' })).toMatch(/reduces the cost of each lot, never below zero; anything received above a lot's cost is a realized gain/);
    expect(explain({ kind: 'redemption', redemption_pct: '40', include_accrued: true })).toMatch(/^40% of each holding is redeemed at the security's redemption or face value.*accrued and not yet received is paid with it/);
    expect(explain({ kind: 'coupon' })).toMatch(/face value × coupon rate ÷ payments a year/);
    expect(explain({ kind: 'fund_dividend', rate: '1.2', payout_option: 'reinvest', reinvest_price: '25.5' })).toMatch(/reinvested in new units at a NAV of 25\.5000/);
    expect(explain({ kind: 'name_change', new_name: 'Kestrel Digital' })).toBe('The security is named Kestrel Digital. No transactions are posted and holdings are unchanged.');
  });

  it('asks for what is missing instead of guessing', () => {
    expect(explain({ kind: 'bonus' })).toBe('Enter the ratio to see what each holder receives.');
    expect(explain({ kind: 'dividend' })).toBe('Enter the dividend per share to see what each holder receives.');
    expect(explain({})).toBe('Choose a kind to see what will happen.');
  });
});

describe('values and payload', () => {
  it('sends only what the kind uses and clears the rest', () => {
    const body = payloadFromValues({ ...valuesFromRow(null), security_id: 4, kind: 'bonus', ex_date: '2025-01-15', ratio_old: '2', ratio_new: '1', rate: '9', payment_date: '2025-02-01', tds_rate: '10' });
    expect(body).toMatchObject({ security_id: 4, kind: 'bonus', ex_date: '2025-01-15', ratio_old: '2', ratio_new: '1', fraction_handling: 'drop', rate: null, payment_date: null, tds_rate: null, fraction_rate: null, payload: {} });
  });

  it('puts a name change in the payload', () => {
    const body = payloadFromValues({ ...valuesFromRow(null), security_id: 4, kind: 'name_change', effective_date: '2025-03-01', new_name: ' Kestrel Digital ', new_code: 'KESTDIG' });
    expect(body.payload).toEqual({ name: 'Kestrel Digital', code: 'KESTDIG' });
    expect(body.ex_date).toBeNull();
  });

  it('reads a stored row back into form values', () => {
    const v = valuesFromRow({ kind: 'bonus', security_id: 4, ratio_old: '2.000000', ratio_new: '1.000000', fraction_handling: 'cash', fraction_rate: '120.500000', taxable: true, payload: {} });
    expect(v).toMatchObject({ ratio_old: '2', ratio_new: '1', fraction_rate: '120.5', fraction_handling: 'cash' });
    expect(plainNumber('10.000000')).toBe('10');
    expect(termsSummary({ kind: 'bonus', ratio_old: '2.000000', ratio_new: '1.000000' })).toBe('1 for 2');
    expect(termsSummary({ kind: 'split', ratio_old: '1.000000', ratio_new: '5.000000' })).toBe('1 become 5');
    expect(termsSummary({ kind: 'dividend', rate: '2.500000' })).toBe('2.50 a unit');
  });
});
