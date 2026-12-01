import { describe, expect, it } from 'vitest';
import { parsePaste, parseDate, rowPayload } from './batch.js';
import { EMPTY_VALUES, autoGross, buildPayload, missingFields, plainError } from './payload.js';
import { familyForType, fieldsFor, typesForFamily } from './txnTypes.js';
import { TYPES, typeOf } from '../testData.js';

describe('fields per transaction type', () => {
  it('a buy needs security, quantity, price, charges and a broker', () => {
    const f = fieldsFor(typeOf('BUY'), { familyId: 'equity' });
    expect(f).toMatchObject({ security: true, securityRequired: true, quantity: true, price: true, gross: true, grossIsAmount: false, brokerage: true, taxes: true, broker: true, capital_treatment: true, accrued_interest: false, cost_override: false });
  });

  it('accrued interest appears only for debt', () => {
    expect(fieldsFor(typeOf('BUY'), { familyId: 'debt' }).accrued_interest).toBe(true);
    expect(fieldsFor(typeOf('BUY'), { familyId: 'equity', securityFamily: 'debt' }).accrued_interest).toBe(true);
    expect(fieldsFor(typeOf('BUY'), { familyId: 'debt', securityFamily: 'equity' }).accrued_interest).toBe(false);
  });

  it('a capital deposit is an amount with no security, quantity or treatment choice', () => {
    const f = fieldsFor(typeOf('DEPOSIT'), { familyId: 'cash' });
    expect(f).toMatchObject({ security: false, quantity: false, price: false, gross: true, grossIsAmount: true, brokerage: false, broker: false, capital_treatment: false });
  });

  it('a transfer in takes total cost and original acquisition date, and no charges', () => {
    const f = fieldsFor(typeOf('SEC_IN'), { familyId: 'equity' });
    expect(f).toMatchObject({ quantity: true, price: true, gross: false, brokerage: false, taxes: false, cost_override: true, acquired_date: true, capital_treatment: false });
  });

  it('offers only manual types, grouped into entry families', () => {
    expect(typesForFamily(TYPES, 'equity').map((t) => t.code)).toEqual(['BUY', 'SELL', 'SEC_IN']);
    expect(typesForFamily(TYPES, 'cash').map((t) => t.code)).toEqual(['DEPOSIT']);
    expect(typesForFamily(TYPES, 'income').map((t) => t.code)).toEqual(['DIVIDEND']);
    expect(TYPES.some((t) => t.code === 'CA_IN')).toBe(true);
    expect(['cash', 'equity', 'fund', 'debt', 'derivative', 'income', 'ipo'].flatMap((f) => typesForFamily(TYPES, f)).some((t) => t.code === 'CA_IN')).toBe(false);
    expect(familyForType(typeOf('BUY'), 'debt')).toBe('debt');
    expect(familyForType(typeOf('DEPOSIT'))).toBe('cash');
  });
});

describe('buildPayload', () => {
  const values = { ...EMPTY_VALUES, account_id: 1, security_id: 9, trade_date: '2026-12-01', quantity: '100', price: '250.5', brokerage: '25', narration: ' first lot ' };

  it('works out gross and leaves it to the server unless typed over', () => {
    expect(autoGross(typeOf('BUY'), values)).toBe('25050.00');
    expect(buildPayload(typeOf('BUY'), values, { familyId: 'equity' })).toEqual({
      account_id: 1, type: 'BUY', trade_date: '2026-12-01', security_id: 9, quantity: '100', price: '250.5', brokerage: '25', capital_treatment: 'cash', narration: 'first lot',
    });
    expect(buildPayload(typeOf('BUY'), { ...values, gross_amount: '25000' }, { familyId: 'equity', grossEdited: true }).gross_amount).toBe('25000');
  });

  it('sends only what the type shows', () => {
    const body = buildPayload(typeOf('DEPOSIT'), { ...values, gross_amount: '500000' }, { familyId: 'cash' });
    expect(body).toEqual({ account_id: 1, type: 'DEPOSIT', trade_date: '2026-12-01', gross_amount: '500000', narration: 'first lot' });
  });

  it('uses the account default for the capital treatment until one is chosen', () => {
    expect(buildPayload(typeOf('BUY'), values, { familyId: 'equity', defaultTreatment: 'capital' }).capital_treatment).toBe('capital');
    expect(buildPayload(typeOf('BUY'), { ...values, capital_treatment: 'cash' }, { familyId: 'equity', defaultTreatment: 'capital' }).capital_treatment).toBe('cash');
  });

  it('lists what is missing before a preview', () => {
    expect(missingFields(typeOf('BUY'), EMPTY_VALUES, { familyId: 'equity' })).toEqual(['Account', 'Security', 'Trade date', 'Quantity']);
    expect(missingFields(typeOf('DEPOSIT'), { ...EMPTY_VALUES, account_id: 1, trade_date: '2026-12-01' }, { familyId: 'cash' })).toEqual(['Amount']);
    expect(missingFields(typeOf('BUY'), values, { familyId: 'equity' })).toEqual([]);
  });
});

describe('plainError', () => {
  it('spells out selling more than is held', () => {
    const out = plainError({ status: 422, message: 'SELL of 99999 on 2026-11-15 (transaction 12) exceeds the quantity held on that date (300)', details: [{ path: 'quantity', message: 'Only 300 held on 2026-11-15' }] });
    expect(out.title).toBe('This is more than the account holds');
    expect(out.lines[0]).toContain('Only 300 held on 15 Nov 2026');
  });

  it('otherwise lists the server messages against field names', () => {
    const out = plainError({ status: 422, message: 'Buy needs a security', details: [{ path: 'security_id', message: 'Required' }] });
    expect(out).toEqual({ title: 'Buy needs a security', lines: ['Security: Required'] });
  });
});

describe('batch grid helpers', () => {
  it('reads dates written day first', () => {
    expect(parseDate('12/03/2026')).toBe('2026-03-12');
    expect(parseDate('5-Jan-2026')).toBe('2026-01-05');
    expect(parseDate('2026-03-12')).toBe('2026-03-12');
    expect(parseDate('soon')).toBe('');
  });

  it('parses tab-separated rows, skipping a heading line and cleaning numbers', () => {
    const rows = parsePaste('Account\tType\tSecurity\tDate\tQty\tPrice\nAC001\tbuy\tALPHA\t12/03/2026\t1,000\t250.50\nAC002\tCapital deposit\t\t13/03/2026\t\t\t5,00,000\n', TYPES);
    expect(rows).toEqual([
      { account: 'AC001', type: 'BUY', security: 'ALPHA', date: '2026-03-12', quantity: '1000', price: '250.50' },
      { account: 'AC002', type: 'DEPOSIT', security: '', date: '2026-03-13', quantity: '', price: '', amount: '500000' },
    ]);
  });

  it('builds a row body once its codes are known', () => {
    const row = { key: 'a', account: 'ac001', type: 'BUY', security: 'alpha', date: '2026-03-12', quantity: '10', price: '250', amount: '', charges: '5' };
    expect(rowPayload(row, TYPES, { accounts: {}, securities: {} })).toEqual({ state: 'checking' });
    expect(rowPayload(row, TYPES, { accounts: { AC001: null }, securities: {} })).toEqual({ state: 'incomplete', message: 'No account with code ac001' });
    expect(rowPayload(row, TYPES, { accounts: { AC001: { id: 1 } }, securities: { ALPHA: { id: 9 } } })).toEqual({
      state: 'ready',
      body: { account_id: 1, type: 'BUY', trade_date: '2026-03-12', security_id: 9, quantity: '10', price: '250', brokerage: '5' },
    });
    expect(rowPayload({ ...row, quantity: '' }, TYPES, { accounts: {}, securities: {} })).toEqual({ state: 'incomplete', message: 'Give the quantity' });
  });
});
