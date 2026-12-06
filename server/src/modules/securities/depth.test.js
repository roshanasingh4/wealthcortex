// ISIN shape, listing status, former identifiers, price source priority and price change checks.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, loginAs, makePrice, makeSecurity, resetDb } from '../../../test/helpers.js';
import { query, withTx } from '../../db.js';
import { addDays, today } from '../../lib/dates.js';
import { bulkSetPrices, searchSecurities, priceGrid } from './index.js';
import { findStalePrices, getPrice, getPrices, priceChanges } from './prices.js';
import { ISIN_SHAPE } from './resources.js';

const db = { query };
const rows = async (sql, params) => (await query(sql, params)).rows;
const setParam = (key, value) => query('update parameter set value = $2 where key = $1', [key, value]);
let admin;

beforeAll(async () => {
  await resetDb();
  admin = await api();
});
afterAll(async () => {
  await setParam('price_source_priority', '');
  await setParam('price_change_alert_pct', '20');
});

describe('security master', () => {
  it('checks the shape of an ISIN', async () => {
    expect(ISIN_SHAPE.test('INX000A01011')).toBe(true);
    expect(ISIN_SHAPE.test('INX000A0101')).toBe(false);
    expect(ISIN_SHAPE.test('1NX000A01011')).toBe(false);
    expect(ISIN_SHAPE.test('INX000A0101X')).toBe(false);
    const s = await makeSecurity();
    const bad = await admin.put(`/api/securities/${s.id}`, { isin: 'INX-000-A01' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details).toEqual([{ path: 'isin', message: 'An ISIN is twelve characters: two letters, nine letters or digits and a final digit' }]);
    expect((await admin.put(`/api/securities/${s.id}`, { isin: 'inx000q01017' })).body.isin).toBe('INX000Q01017');
    expect((await admin.put(`/api/securities/${s.id}`, { isin: '' })).body.isin).toBeNull();
  });

  it('dates a change of listing status, and leaves delisted securities out of the missing-price list', async () => {
    const s = await makeSecurity({ name: 'Quartz Fabrics' });
    expect(s.listing_status).toBe('listed');
    expect((await findStalePrices(db, today(), [s.id])).map((r) => r.id)).toEqual([s.id]);
    const res = await admin.put(`/api/securities/${s.id}`, { listing_status: 'delisted' });
    expect(res.body).toMatchObject({ listing_status: 'delisted', listing_status_date: today() });
    expect(await findStalePrices(db, today(), [s.id])).toEqual([]);
    expect((await admin.put(`/api/securities/${s.id}`, { listing_status: 'gone' })).status).toBe(400);
    expect((await admin.put(`/api/securities/${s.id}`, { listing_status_date: addDays(today(), 3) })).status).toBe(400);
    const given = await admin.put(`/api/securities/${s.id}`, { listing_status: 'suspended', listing_status_date: '2025-02-01' });
    expect(given.body.listing_status_date).toBe('2025-02-01');
    expect((await admin.put(`/api/securities/${s.id}`, { settlement_days: 45 })).body.error.details[0].path).toBe('settlement_days');
    expect((await admin.put(`/api/securities/${s.id}`, { settlement_days: 2 })).body.settlement_days).toBe(2);
  });
});

describe('former identifiers', () => {
  it('an edit keeps the old code and ISIN, and searches and price files still find the security by them', async () => {
    const s = await makeSecurity({ code: 'OLDCODE', name: 'Ridge Alloys', isin: 'INX000R01016' });
    const edited = await admin.put(`/api/securities/${s.id}`, { code: 'NEWCODE', isin: 'INX000R01024', sector: 'Metals' });
    expect(edited.status).toBe(200);
    const history = await rows('select kind, value, valid_until, note from security_identifier_history where security_id = $1 order by kind', [s.id]);
    expect(history).toEqual([
      { kind: 'code', value: 'OLDCODE', valid_until: addDays(today(), -1), note: 'Edited in the security master' },
      { kind: 'isin', value: 'INX000R01016', valid_until: addDays(today(), -1), note: 'Edited in the security master' },
    ]);
    // An edit that changes no identifier records nothing more.
    await admin.put(`/api/securities/${s.id}`, { sector: 'Steel' });
    expect((await rows('select count(*)::int as n from security_identifier_history where security_id = $1', [s.id]))[0].n).toBe(2);

    expect((await searchSecurities(db, 'oldcode', { all: true })).map((r) => r.code)).toEqual(['NEWCODE']);
    expect((await searchSecurities(db, 'INX000R01016', { all: true })).map((r) => r.code)).toEqual(['NEWCODE']);
    // Only a whole former identifier matches, not part of one.
    expect(await searchSecurities(db, 'OLDCO', { all: true })).toEqual([]);

    const out = await withTx((tx) => bulkSetPrices(tx, [
      { isin: 'INX000R01016', date: '2025-03-03', close: '81.50' },
      { security_code: 'oldcode', date: '2025-03-04', close: '82' },
      { security_code: 'NEVERWAS', date: '2025-03-04', close: '82' },
    ], admin.user));
    expect(out).toMatchObject({ received: 3, inserted: 2, failed: 1, held: 0 });
    expect(out.errors[0]).toMatchObject({ index: 2, message: 'Unknown security' });
    expect((await getPrice(db, s.id, '2025-03-04')).close).toBe('82.000000');

    const full = await admin.get(`/api/securities/${s.id}/full`);
    expect(full.body.former_identifiers.map((f) => [f.kind, f.value]).sort()).toEqual([['code', 'OLDCODE'], ['isin', 'INX000R01016']]);
    const manual = await admin.post('/api/security-identifier-history', { security_id: s.id, kind: 'isin', value: 'not an isin', valid_until: '2020-01-01' });
    expect(manual.status).toBe(400);
    expect((await admin.post('/api/security-identifier-history', { security_id: s.id, kind: 'code', value: ' older ', valid_until: '2020-01-01' })).body.value).toBe('OLDER');
  });

  it('an old code that two securities used is not guessed at', async () => {
    const a = await makeSecurity({ code: 'TWIN-A' });
    const b = await makeSecurity({ code: 'TWIN-B' });
    for (const s of [a, b]) await query("insert into security_identifier_history (security_id, kind, value, valid_until) values ($1, 'code', 'SHARED', '2024-01-01')", [s.id]);
    const out = await withTx((tx) => bulkSetPrices(tx, [{ security_code: 'SHARED', date: '2025-03-03', close: '10' }], admin.user));
    expect(out.errors[0].message).toMatch(/used by more than one security/);
  });
});

describe('price source priority', () => {
  it('picks the preferred source among a day\'s prices, and the latest day whatever its source', async () => {
    const s = await makeSecurity({ code: 'PRIO1', name: 'Priority Test One' });
    const other = await makeSecurity({ code: 'PRIO2', name: 'Priority Test Two' });
    await makePrice(s.id, '2025-04-01', '100', { source: 'exchange' });
    await makePrice(s.id, '2025-04-01', '101', { source: 'vendor' });
    await makePrice(s.id, '2025-04-01', '102', { source: 'manual' });
    await makePrice(other.id, '2025-04-01', '50', { source: 'manual' });
    // No preference: the price entered last.
    expect((await getPrice(db, s.id, '2025-04-01')).close).toBe('102.000000');
    expect((await getPrices(db, [s.id, other.id], '2025-04-01')).get(s.id).close).toBe('102.000000');

    await setParam('price_source_priority', 'exchange, vendor');
    expect((await getPrice(db, s.id, '2025-04-01')).source).toBe('exchange');
    const many = await getPrices(db, [s.id, other.id], '2025-04-02');
    expect(many.get(s.id)).toEqual({ close: '100.000000', date: '2025-04-01' });
    expect(many.get(other.id)).toEqual({ close: '50.000000', date: '2025-04-01' }); // a source not listed still counts
    expect((await searchSecurities(db, 'PRIO1'))[0].price).toBe('100.000000');
    expect((await priceGrid(db, '2025-04-01', { q: 'PRIO1' })).rows[0]).toMatchObject({ price: '100.000000', price_source: 'exchange' });

    // A later day with only a lower-ranked source is still the latest price.
    await makePrice(s.id, '2025-04-02', '104', { source: 'manual' });
    expect((await getPrice(db, s.id, '2025-04-03')).close).toBe('104.000000');
    await setParam('price_source_priority', 'vendor');
    expect((await getPrice(db, s.id, '2025-04-01')).close).toBe('101.000000');
    await setParam('price_source_priority', '');
  });
});

describe('price change checks', () => {
  it('flags a price that moved more than the alert percentage, and can hold it back', async () => {
    const s = await makeSecurity({ code: 'MOVER' });
    const calm = await makeSecurity({ code: 'CALM' });
    const fresh = await makeSecurity({ code: 'FRESH' });
    await makePrice(s.id, '2025-05-02', '100');
    await makePrice(calm.id, '2025-05-02', '200');

    // 100 -> 125 is +25%; 200 -> 238 is +19%; nothing to compare a first price with.
    expect(await priceChanges(db, [
      { security_id: s.id, date: '2025-05-05', close: '125' }, { security_id: calm.id, date: '2025-05-05', close: '238' }, { security_id: fresh.id, date: '2025-05-05', close: '9' },
    ])).toEqual([
      { previous_date: '2025-05-02', previous_close: '100.000000', change_pct: '25.00', flagged: true },
      { previous_date: '2025-05-02', previous_close: '200.000000', change_pct: '19.00', flagged: false },
      null,
    ]);

    const ops = await loginAs('operations');
    const body = [
      { security_code: 'MOVER', date: '2025-05-05', close: '125' }, { security_code: 'CALM', date: '2025-05-05', close: '238' }, { security_code: 'FRESH', date: '2025-05-05', close: '9' },
    ];
    const held = await ops.post('/api/prices/bulk', { rows: body, hold_outliers: true });
    expect(held.body).toMatchObject({ received: 3, inserted: 2, held: 1, failed: 0 });
    expect(held.body.warnings).toEqual([{
      index: 0, security_id: s.id, security_code: 'MOVER', date: '2025-05-05', close: '125', previous_date: '2025-05-02', previous_close: '100.000000', change_pct: '25.00', held: true,
    }]);
    expect((await getPrice(db, s.id, '2025-05-05')).date).toBe('2025-05-02');

    // Sent again without holding: saved, and still pointed out.
    const saved = await ops.post('/api/prices/bulk', [body[0]]);
    expect(saved.body).toMatchObject({ inserted: 1, held: 0 });
    expect(saved.body.warnings[0]).toMatchObject({ change_pct: '25.00', held: false });
    expect((await getPrice(db, s.id, '2025-05-05')).close).toBe('125.000000');

    // A fall is flagged like a rise; exactly the limit is not; 0 switches the check off.
    expect((await priceChanges(db, [{ security_id: s.id, date: '2025-05-06', close: '99' }]))[0]).toMatchObject({ change_pct: '-20.80', flagged: true });
    expect((await priceChanges(db, [{ security_id: s.id, date: '2025-05-06', close: '100' }]))[0]).toMatchObject({ change_pct: '-20.00', flagged: false });
    await setParam('price_change_alert_pct', '0');
    expect((await priceChanges(db, [{ security_id: s.id, date: '2025-05-06', close: '10' }]))[0].flagged).toBe(false);
    await setParam('price_change_alert_pct', '20');
  });
});
