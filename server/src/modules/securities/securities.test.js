import { beforeAll, describe, expect, it } from 'vitest';
import { api, loginAs, makeBenchmark, makePrice, makeSecurity, resetDb, uid } from '../../../test/helpers.js';
import { insert, query } from '../../db.js';

const db = { query };
const idOf = async (table, code) => (await query(`select id from ${table} where code = $1`, [code])).rows[0].id;
const paths = (res) => (res.body.error.details || []).map((d) => d.path).sort();

describe('security master rules', () => {
  let admin;
  let types;
  beforeAll(async () => {
    await resetDb();
    admin = await api();
    types = {
      share: await idOf('security_type', 'SHARE'), bond: await idOf('security_type', 'BOND'), fd: await idOf('security_type', 'FD'),
      tbill: await idOf('security_type', 'MMD'), fut: await idOf('security_type', 'FUT'), opt: await idOf('security_type', 'OPT'),
      fund: await idOf('security_type', 'MF_EQ'),
      listed: await idOf('security_subtype', 'EQ_LISTED'), corpBond: await idOf('security_subtype', 'BOND_CORP'),
    };
  });

  it('creates an equity, upper-cases the ISIN and applies defaults', async () => {
    const res = await admin.post('/api/securities', { code: 'ALPHA', name: 'Alpha Industries', isin: ' inx000a01011 ', security_type_id: types.share, security_subtype_id: types.listed });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ isin: 'INX000A01011', lot_size: '1.000000', currency: 'INR', active: true, approval_status: 'pending', ext_refs: {} });
  });

  it('rejects a detailed type that belongs to another security type', async () => {
    const res = await admin.post('/api/securities', { code: 'MIX1', name: 'Mixed up', security_type_id: types.share, security_subtype_id: types.corpBond });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation');
    expect(paths(res)).toEqual(['security_subtype_id']);
  });

  it('needs maturity and coupon terms for debt and deposits', async () => {
    const missing = await admin.post('/api/securities', { code: 'BND1', name: 'Northfield 8.5% 2030', security_type_id: types.bond });
    expect(missing.status).toBe(400);
    expect(paths(missing)).toEqual(['coupon_frequency', 'coupon_rate', 'maturity_date']);

    const terms = { code: 'BND1', name: 'Northfield 8.5% 2030', security_type_id: types.bond, security_subtype_id: types.corpBond, face_value: '1000',
      coupon_rate: '8.5', coupon_frequency: 2, issue_date: '2025-01-15', maturity_date: '2030-01-15' };
    const negative = await admin.post('/api/securities', { ...terms, coupon_rate: '-1' });
    expect(paths(negative)).toEqual(['coupon_rate']);
    const backwards = await admin.post('/api/securities', { ...terms, maturity_date: '2024-12-31' });
    expect(paths(backwards)).toEqual(['maturity_date']);
    const badFrequency = await admin.post('/api/securities', { ...terms, coupon_frequency: 3 });
    expect(paths(badFrequency)).toEqual(['coupon_frequency']);

    const ok = await admin.post('/api/securities', terms);
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ coupon_rate: '8.500000', coupon_frequency: 2, day_count: 'ACT/365', maturity_date: '2030-01-15' });

    // A partial update is checked against the stored row.
    const cleared = await admin.put(`/api/securities/${ok.body.id}`, { maturity_date: null });
    expect(cleared.status).toBe(400);
    expect(paths(cleared)).toEqual(['maturity_date']);
    const renamed = await admin.put(`/api/securities/${ok.body.id}`, { name: 'Northfield 8.5% Jan 2030' });
    expect(renamed.status).toBe(200);

    const deposit = await admin.post('/api/securities', { code: 'FD1', name: 'Harbour Bank deposit', security_type_id: types.fd, coupon_rate: '7', coupon_frequency: 0 });
    expect(paths(deposit)).toEqual(['maturity_date']);
    const bill = await admin.post('/api/securities', { code: 'TB1', name: 'Treasury bill 91 day', security_type_id: types.tbill });
    expect(paths(bill)).toEqual(['maturity_date']);
  });

  it('needs underlying, expiry and kind for derivatives, and a strike for options', async () => {
    const underlying = await makeSecurity({ code: 'UNDER1', name: 'Underlying Ltd' });
    const bare = await admin.post('/api/securities', { code: 'FUT1', name: 'Underlying Jun future', security_type_id: types.fut });
    expect(paths(bare)).toEqual(['derivative_kind', 'expiry_date', 'underlying_id']);

    const base = { underlying_id: underlying.id, expiry_date: '2025-06-26', lot_size: '250' };
    const wrongKind = await admin.post('/api/securities', { ...base, code: 'FUT1', name: 'Underlying Jun future', security_type_id: types.fut, derivative_kind: 'call' });
    expect(paths(wrongKind)).toEqual(['derivative_kind']);
    const future = await admin.post('/api/securities', { ...base, code: 'FUT1', name: 'Underlying Jun future', security_type_id: types.fut, derivative_kind: 'future' });
    expect(future.status).toBe(201);
    expect(future.body.underlying_id).toBe(underlying.id);

    const option = { ...base, code: 'OPT1', name: 'Underlying Jun 500 call', security_type_id: types.opt, derivative_kind: 'call' };
    expect(paths(await admin.post('/api/securities', option))).toEqual(['strike']);
    expect(paths(await admin.post('/api/securities', { ...option, strike: '0' }))).toEqual(['strike']);
    expect(paths(await admin.post('/api/securities', { ...option, strike: '500', derivative_kind: 'future' }))).toEqual(['derivative_kind']);
    expect(paths(await admin.post('/api/securities', { ...option, strike: '500', underlying_id: 999999 }))).toEqual(['underlying_id']);
    const created = await admin.post('/api/securities', { ...option, strike: '500' });
    expect(created.status).toBe(201);
    expect(created.body.strike).toBe('500.000000');
    const self = await admin.put(`/api/securities/${created.body.id}`, { underlying_id: created.body.id });
    expect(paths(self)).toEqual(['underlying_id']);
  });

  it('needs a plan option for funds', async () => {
    const fund = { code: 'MF1', name: 'Meadow Equity Fund - Direct', security_type_id: types.fund, fund_plan: 'direct' };
    expect(paths(await admin.post('/api/securities', fund))).toEqual(['fund_option']);
    expect(paths(await admin.post('/api/securities', { ...fund, fund_option: 'monthly' }))).toEqual(['fund_option']);
    const ok = await admin.post('/api/securities', { ...fund, fund_option: 'growth' });
    expect(ok.status).toBe(201);
  });

  it('runs maker-checker on securities', async () => {
    const maker = await loginAs('operations');
    const checker = await loginAs('checker');
    const created = await maker.post('/api/securities', { code: 'BETA', name: 'Beta Works', security_type_id: types.share });
    expect(created.body.approval_status).toBe('pending');
    expect((await maker.post(`/api/securities/${created.body.id}/approve`)).status).toBe(403);
    const rejected = await checker.post(`/api/securities/${created.body.id}/reject`, { reason: 'Wrong ISIN' });
    expect(rejected.body).toMatchObject({ approval_status: 'rejected', rejection_reason: 'Wrong ISIN' });
    const edited = await maker.put(`/api/securities/${created.body.id}`, { isin: 'INX000B01019' });
    expect(edited.body).toMatchObject({ approval_status: 'pending', rejection_reason: null });
    const approved = await checker.post(`/api/securities/${created.body.id}/approve`);
    expect(approved.body).toMatchObject({ approval_status: 'approved', approved_by: checker.user.id });
    const pending = await admin.get('/api/securities', { approval_status: 'approved', q: 'beta' });
    expect(pending.body.rows.map((r) => r.code)).toEqual(['BETA']);
  });

  it('labels refs and hides the long tail of terms from the list view', async () => {
    const list = await admin.get('/api/securities', { q: 'ALPHA' });
    expect(list.body.rows[0]).toMatchObject({ security_type_id__label: 'Shares', security_subtype_id__label: 'Listed equity' });
    const meta = (await admin.get('/api/meta/resources')).body;
    const def = meta.find((r) => r.name === 'securities');
    expect(def).toMatchObject({ approval: true, group: 'Securities' });
    const listed = def.fields.filter((f) => f.list).map((f) => f.name);
    expect(listed).toEqual(['code', 'name', 'isin', 'security_type_id', 'security_subtype_id', 'sector', 'active']);
    for (const f of ['coupon_rate', 'maturity_date', 'underlying_id', 'strike', 'expiry_date', 'fund_option', 'ext_refs']) {
      expect(def.fields.map((x) => x.name)).toContain(f);
    }
    for (const n of ['asset-classes', 'security-types', 'security-subtypes', 'issuers', 'registrars', 'debt-schedules', 'dimensions', 'dimension-values',
      'security-dimension-values', 'rating-agencies', 'rating-grades', 'security-ratings', 'prices', 'fx-rates', 'benchmarks', 'benchmark-components', 'benchmark-values']) {
      expect(meta.map((r) => r.name)).toContain(n);
    }
  });

  it('maintains the type hierarchy and filters children by parent', async () => {
    // These three tables are seeded reference data that resetDb() keeps, so use fresh codes and tidy up.
    const [acCode, typeCode, subCode] = [uid('AC'), uid('TY'), uid('SU')];
    const ac = await admin.post('/api/asset-classes', { code: acCode, name: 'Private markets', sort_order: 45 });
    const type = await admin.post('/api/security-types', { asset_class_id: ac.body.id, code: typeCode, name: 'Private equity', family: 'other' });
    expect(type.status).toBe(201);
    expect((await admin.post('/api/security-types', { asset_class_id: ac.body.id, code: uid('TY'), name: 'Bad', family: 'crypto' })).status).toBe(400);
    expect((await admin.post('/api/security-types', { asset_class_id: ac.body.id, code: 'SHARE', name: 'Duplicate', family: 'equity' })).status).toBe(409);
    const sub = await admin.post('/api/security-subtypes', { security_type_id: type.body.id, code: subCode, name: 'Direct stake' });
    const subs = await admin.get('/api/security-subtypes', { security_type_id: type.body.id });
    expect(subs.body.rows.map((r) => r.code)).toEqual([subCode]);
    expect(subs.body.rows[0]).toMatchObject({ security_type_id__label: 'Private equity', equity_oriented: false });
    // In use, so it cannot be removed until its children are gone.
    expect((await admin.delete(`/api/security-types/${type.body.id}`)).status).toBe(409);
    expect((await admin.delete(`/api/security-subtypes/${sub.body.id}`)).status).toBe(204);
    expect((await admin.delete(`/api/security-types/${type.body.id}`)).status).toBe(204);
    expect((await admin.delete(`/api/asset-classes/${ac.body.id}`)).status).toBe(204);
    const seeded = await admin.get('/api/asset-classes', { pageSize: 100 });
    expect(seeded.body.rows.slice(0, 3).map((r) => r.code)).toEqual(['EQ', 'FI', 'HY']);
  });

  it('checks classification, schedule, rating and benchmark children', async () => {
    const sec = await makeSecurity({ name: 'Gamma Mills' });
    const cap = (await admin.post('/api/dimensions', { code: 'CAP', name: 'Market cap' })).body;
    const sector = (await admin.post('/api/dimensions', { code: 'SECTOR', name: 'Sector' })).body;
    const large = (await admin.post('/api/dimension-values', { dimension_id: cap.id, code: 'LARGE', name: 'Large cap' })).body;
    const banks = (await admin.post('/api/dimension-values', { dimension_id: sector.id, code: 'BANK', name: 'Banks' })).body;
    expect((await admin.post('/api/dimension-values', { dimension_id: cap.id, code: 'LARGE', name: 'Again' })).status).toBe(409);
    const crossParent = await admin.post('/api/dimension-values', { dimension_id: cap.id, code: 'MEGA', name: 'Mega cap', parent_id: banks.id });
    expect(paths(crossParent)).toEqual(['parent_id']);
    expect((await admin.post('/api/dimension-values', { dimension_id: cap.id, code: 'MEGA', name: 'Mega cap', parent_id: large.id })).status).toBe(201);

    const wrong = await admin.post('/api/security-dimension-values', { security_id: sec.id, dimension_id: cap.id, dimension_value_id: banks.id });
    expect(paths(wrong)).toEqual(['dimension_value_id']);
    const right = await admin.post('/api/security-dimension-values', { security_id: sec.id, dimension_id: cap.id, dimension_value_id: large.id });
    expect(right.body.valid_from).toBe('1900-01-01');

    const schedule = await admin.post('/api/debt-schedules', { security_id: sec.id, date: '2026-01-15', kind: 'call', amount: '1000' });
    expect(schedule.status).toBe(201);
    expect((await admin.post('/api/debt-schedules', { security_id: sec.id, date: '2026-01-15', kind: 'bonus' })).status).toBe(400);
    expect((await admin.get('/api/debt-schedules', { security_id: sec.id })).body.total).toBe(1);

    const agency = (await admin.post('/api/rating-agencies', { code: 'RA1', name: 'Summit Ratings' })).body;
    const grade = (await admin.post('/api/rating-grades', { rating_agency_id: agency.id, grade: 'AA+', rank: 2 })).body;
    const rating = await admin.post('/api/security-ratings', { security_id: sec.id, rating_grade_id: grade.id, valid_from: '2025-01-01' });
    expect(rating.status).toBe(201);
    expect((await admin.get('/api/security-ratings', { security_id: sec.id })).body.rows[0].rating_grade_id__label).toBe('AA+');

    const index = await makeBenchmark({ name: 'Broad Market 500' });
    const blend = (await admin.post('/api/benchmarks', { code: 'BLEND1', name: 'Balanced 60/40', kind: 'blend' })).body;
    expect((await admin.post('/api/benchmark-components', { benchmark_id: index.id, component_id: blend.id, weight: '50' })).status).toBe(422);
    expect(paths(await admin.post('/api/benchmark-components', { benchmark_id: blend.id, component_id: blend.id, weight: '50' }))).toEqual(['component_id']);
    expect(paths(await admin.post('/api/benchmark-components', { benchmark_id: blend.id, component_id: index.id, weight: '0' }))).toEqual(['weight']);
    expect((await admin.post('/api/benchmark-components', { benchmark_id: blend.id, component_id: index.id, weight: '60' })).status).toBe(201);
    expect(paths(await admin.post('/api/benchmark-values', { benchmark_id: index.id, date: '2025-01-01', value: '-5' }))).toEqual(['value']);
    expect((await admin.post('/api/benchmark-values', { benchmark_id: index.id, date: '2025-01-01', value: '1000' })).status).toBe(201);
    expect((await admin.post('/api/benchmark-values', { benchmark_id: index.id, date: '2025-01-01', value: '1001' })).status).toBe(409);
  });

  it('rejects prices and exchange rates that are not positive', async () => {
    const sec = await makeSecurity();
    for (const close of ['0', '-12.5']) {
      const res = await admin.post('/api/prices', { security_id: sec.id, date: '2025-03-28', close });
      expect(res.status).toBe(400);
      expect(paths(res)).toEqual(['close']);
    }
    expect(paths(await admin.post('/api/prices', { security_id: sec.id, date: '2025-03-28', close: '10', settle: '0' }))).toEqual(['settle']);
    const ok = await admin.post('/api/prices', { security_id: sec.id, date: '2025-03-28', close: '101.255' });
    expect(ok.body).toMatchObject({ close: '101.255000', source: 'manual' });
    expect(paths(await admin.put(`/api/prices/${ok.body.id}`, { close: '0' }))).toEqual(['close']);
    expect((await admin.post('/api/prices', { security_id: sec.id, date: '2025-03-28', close: '102' })).status).toBe(409);
    expect((await admin.post('/api/prices', { security_id: sec.id, date: '2025-03-28', close: '102', source: 'vendor' })).status).toBe(201);
    expect((await admin.get('/api/prices', { security_id: sec.id })).body.total).toBe(2);

    const fx = await admin.post('/api/fx-rates', { from_ccy: 'usd', to_ccy: 'inr', date: '2025-03-28', rate: '85.5' });
    expect(fx.body).toMatchObject({ from_ccy: 'USD', to_ccy: 'INR', rate: '85.50000000' });
    expect(paths(await admin.post('/api/fx-rates', { from_ccy: 'USD', to_ccy: 'INR', date: '2025-03-29', rate: '0' }))).toEqual(['rate']);
    expect(paths(await admin.post('/api/fx-rates', { from_ccy: 'USD', to_ccy: 'usd', date: '2025-03-29', rate: '1' }))).toEqual(['to_ccy']);
    expect((await admin.get('/api/fx-rates', { lookup: 1 })).body).toEqual([{ id: fx.body.id, label: 'USD/INR' }]);
  });
});

describe('security routes', () => {
  let admin;
  beforeAll(async () => {
    await resetDb();
    admin = await api();
  });

  it('upserts prices in bulk and reports each bad row', async () => {
    const a = await makeSecurity({ code: 'BULKA', isin: 'INX000C01017' });
    const b = await makeSecurity({ code: 'BULKB' });
    const twin1 = await makeSecurity({ code: 'TWIN1', isin: 'INX000D01015' });
    await makeSecurity({ code: 'TWIN2', isin: 'INX000D01015' });
    await makePrice(a.id, '2025-03-27', '90');

    const res = await admin.post('/api/prices/bulk', [
      { security_id: a.id, date: '2025-03-27', close: '91.5' }, // replaces the manual price
      { security_code: 'BULKB', date: '2025-03-27', close: 250, source: 'vendor' },
      { isin: 'inx000c01017', date: '2025-03-28', close: '92', settle: '92.1' },
      { security_code: 'NOPE', date: '2025-03-27', close: '1' },
      { security_id: b.id, date: '2025-03-27', close: '0' },
      { security_id: b.id, date: '27/03/2025', close: 'abc' },
      { date: '2025-03-27', close: '5' },
      { isin: 'INX000D01015', date: '2025-03-27', close: '5' },
      'not a row',
      { security_id: twin1.id, date: '2025-03-27', close: '77' },
      { security_id: twin1.id, date: '2025-03-27', close: '78' }, // same key again in one file
    ]);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ received: 11, inserted: 3, updated: 2, failed: 6 });
    expect(res.body.errors.map((e) => e.index)).toEqual([3, 4, 5, 6, 7, 8]);
    expect(res.body.errors[0].message).toBe('Unknown security');
    expect(res.body.errors[1].details).toEqual([{ path: 'close', message: 'Must be greater than zero' }]);
    expect(res.body.errors[2].details.map((d) => d.path)).toEqual(['date', 'close']);
    expect(res.body.errors[4].message).toMatch(/more than one security/);

    const stored = (await query('select security_id, date, source, close, settle from price order by security_id, date, source')).rows;
    expect(stored).toEqual([
      { security_id: a.id, date: '2025-03-27', source: 'manual', close: '91.500000', settle: null },
      { security_id: a.id, date: '2025-03-28', source: 'manual', close: '92.000000', settle: '92.100000' },
      { security_id: b.id, date: '2025-03-27', source: 'vendor', close: '250.000000', settle: null },
      { security_id: twin1.id, date: '2025-03-27', source: 'manual', close: '78.000000', settle: null },
    ]);
    const log = (await query("select after, user_id from audit_log where entity = 'price' and action = 'bulk_upsert'")).rows;
    expect(log).toEqual([{ after: { received: 11, inserted: 3, updated: 2, failed: 6 }, user_id: admin.user.id }]);

    const wrapped = await admin.post('/api/prices/bulk', { rows: [{ security_id: b.id, date: '2025-03-28', close: '251' }] });
    expect(wrapped.body).toMatchObject({ received: 1, inserted: 1, updated: 0, failed: 0, errors: [] });
    expect((await admin.post('/api/prices/bulk', { security_id: b.id })).status).toBe(400);
    const viewer = await loginAs('viewer');
    expect((await viewer.post('/api/prices/bulk', [])).status).toBe(403);
  });

  it('lists active securities with a missing or stale price', async () => {
    const date = '2025-03-31';
    const fresh = await makeSecurity({ name: 'A fresh' });
    const edge = await makeSecurity({ name: 'B five days' });
    const stale = await makeSecurity({ name: 'C six days' });
    const never = await makeSecurity({ name: 'D never priced' });
    const later = await makeSecurity({ name: 'E priced later only' });
    const inactive = await makeSecurity({ name: 'F inactive', active: false });
    const cash = await makeSecurity({ subtype: 'CASH_BANK', name: 'G cash' });
    const matured = await makeSecurity({ subtype: 'BOND_CORP', name: 'H matured bond', maturity_date: '2025-01-31' });
    const live = await makeSecurity({ subtype: 'BOND_CORP', name: 'I live bond', maturity_date: '2031-01-31' });
    await makePrice(fresh.id, '2025-03-28', '10');
    await makePrice(edge.id, '2025-03-26', '11');
    await makePrice(stale.id, '2025-03-20', '12');
    await makePrice(stale.id, '2025-03-25', '12.5', { source: 'vendor' });
    await makePrice(later.id, '2025-04-02', '13');
    void inactive; void cash; void matured;

    const res = await admin.get('/api/prices/missing', { date });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ date, stale_after_days: 5 });
    const mine = res.body.rows.filter((r) => /^[A-I] /.test(r.name));
    expect(mine.map((r) => r.name)).toEqual(['C six days', 'D never priced', 'E priced later only', 'I live bond']);
    expect(mine[0]).toEqual({ id: stale.id, code: stale.code, name: 'C six days', isin: null, family: 'equity', last_price_date: '2025-03-25', last_close: '12.500000', days_stale: 6 });
    expect(mine[1]).toMatchObject({ id: never.id, last_price_date: null, last_close: null, days_stale: null });
    expect(mine[3]).toMatchObject({ id: live.id, family: 'debt' });

    // Once the later price is in range the security drops off the list.
    const after = await admin.get('/api/prices/missing', { date: '2025-04-03' });
    expect(after.body.rows.map((r) => r.id)).not.toContain(later.id);
    expect(after.body.rows.map((r) => r.id)).toContain(fresh.id);
    expect((await admin.get('/api/prices/missing', { date: '31-03-2025' })).status).toBe(400);
  });

  it('returns a security with its names, classification, ratings and latest price', async () => {
    const issuer = await insert(db, 'issuer', { code: 'ISS1', name: 'Delta Holdings' });
    const registrar = await insert(db, 'registrar', { code: 'REG1', name: 'Quill Registry' });
    const sec = await makeSecurity({ subtype: 'BOND_CORP', code: 'DELTA29', name: 'Delta 9% 2029', issuer_id: issuer.id, registrar_id: registrar.id,
      coupon_rate: '9', coupon_frequency: 1, maturity_date: '2029-06-30' });
    const dim = await insert(db, 'dimension', { code: 'LISTING', name: 'Listing status' });
    const listed = await insert(db, 'dimension_value', { dimension_id: dim.id, code: 'LISTED', name: 'Listed' });
    const unlisted = await insert(db, 'dimension_value', { dimension_id: dim.id, code: 'UNLISTED', name: 'Unlisted' });
    const suspended = await insert(db, 'dimension_value', { dimension_id: dim.id, code: 'SUSP', name: 'Suspended' });
    await insert(db, 'security_dimension_value', { security_id: sec.id, dimension_id: dim.id, dimension_value_id: unlisted.id });
    await insert(db, 'security_dimension_value', { security_id: sec.id, dimension_id: dim.id, dimension_value_id: listed.id, valid_from: '2024-06-01' });
    await insert(db, 'security_dimension_value', { security_id: sec.id, dimension_id: dim.id, dimension_value_id: suspended.id, valid_from: '2999-01-01' });
    const [agencyA, agencyB] = [await insert(db, 'rating_agency', { code: 'AGA', name: 'Agency A' }), await insert(db, 'rating_agency', { code: 'AGB', name: 'Agency B' })];
    const aAA = await insert(db, 'rating_grade', { rating_agency_id: agencyA.id, grade: 'AA', rank: 3 });
    const aA = await insert(db, 'rating_grade', { rating_agency_id: agencyA.id, grade: 'A', rank: 6 });
    const bAAA = await insert(db, 'rating_grade', { rating_agency_id: agencyB.id, grade: 'AAA', rank: 1 });
    await insert(db, 'security_rating', { security_id: sec.id, rating_grade_id: aAA.id, valid_from: '2023-01-01' });
    await insert(db, 'security_rating', { security_id: sec.id, rating_grade_id: aA.id, valid_from: '2024-09-01' });
    await insert(db, 'security_rating', { security_id: sec.id, rating_grade_id: bAAA.id, valid_from: '2024-03-01' });
    await insert(db, 'debt_schedule', { security_id: sec.id, date: '2027-06-30', kind: 'call', amount: '1000' });
    await makePrice(sec.id, '2025-03-27', '1012.5');
    await makePrice(sec.id, '2025-03-28', '1015.25', { source: 'vendor' });

    const res = await admin.get(`/api/securities/${sec.id}/full`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: sec.id, code: 'DELTA29', family: 'debt', security_type_name: 'Bonds and debentures', security_subtype_name: 'Corporate bond',
      asset_class_code: 'FI', asset_class_name: 'Fixed income', issuer_name: 'Delta Holdings', registrar_name: 'Quill Registry', exchange_name: null,
      latest_price: { date: '2025-03-28', close: '1015.250000', settle: null, source: 'vendor' },
      latest_rating: { agency_code: 'AGA', grade: 'A', rank: 6, valid_from: '2024-09-01' },
    });
    expect(res.body.dimensions).toEqual([{ dimension_id: dim.id, dimension_code: 'LISTING', dimension_name: 'Listing status',
      dimension_value_id: listed.id, value_code: 'LISTED', value_name: 'Listed', valid_from: '2024-06-01' }]);
    expect(res.body.ratings.map((r) => [r.agency_code, r.grade])).toEqual([['AGA', 'A'], ['AGB', 'AAA']]);
    expect(res.body.debt_schedule).toEqual([expect.objectContaining({ date: '2027-06-30', kind: 'call', amount: '1000.000000' })]);

    // Looking back in time uses what was in force then.
    const then = await admin.get(`/api/securities/${sec.id}/full`, { as_of: '2024-04-30' });
    expect(then.body.dimensions[0].value_code).toBe('UNLISTED');
    expect(then.body.latest_rating).toMatchObject({ agency_code: 'AGB', grade: 'AAA' });
    expect(then.body.latest_price).toBeNull();
    expect((await admin.get('/api/securities/999999/full')).status).toBe(404);
  });

  it('searches by code, name and ISIN with the latest price', async () => {
    const zen = await makeSecurity({ code: 'ZENITH', name: 'Zenith Motors', isin: 'INX000Z01018' });
    const fund = await makeSecurity({ subtype: 'MF_EQ_OPEN', code: 'MFZEN', name: 'Zenith Growth Fund', fund_option: 'growth' });
    await makeSecurity({ code: 'ZOLD', name: 'Zenith Old Line', active: false });
    await makePrice(zen.id, '2025-03-27', '410');
    await makePrice(zen.id, '2025-03-28', '415.5');

    const byName = await admin.get('/api/securities/search', { q: 'enith' });
    expect(byName.status).toBe(200);
    expect(byName.body).toEqual([
      { id: fund.id, code: 'MFZEN', name: 'Zenith Growth Fund', isin: null, family: 'fund', price: null, price_date: null },
      { id: zen.id, code: 'ZENITH', name: 'Zenith Motors', isin: 'INX000Z01018', family: 'equity', price: '415.500000', price_date: '2025-03-28' },
    ]);
    // An exact code match comes first.
    expect((await admin.get('/api/securities/search', { q: 'ZENITH' })).body.map((r) => r.code)).toEqual(['ZENITH', 'MFZEN']);
    expect((await admin.get('/api/securities/search', { q: '000z01' })).body.map((r) => r.code)).toEqual(['ZENITH']);
    expect((await admin.get('/api/securities/search', { q: 'zenith', family: 'fund' })).body.map((r) => r.code)).toEqual(['MFZEN']);
    expect((await admin.get('/api/securities/search', { q: 'zenith', all: 1 })).body.map((r) => r.code)).toContain('ZOLD');
    // "%" and "_" are matched literally, not as wildcards.
    expect((await admin.get('/api/securities/search', { q: '%' })).body.map((r) => r.name)).toEqual(['Delta 9% 2029']);
    expect((await admin.get('/api/securities/search', { q: '_' })).body).toEqual([]);

    for (let i = 0; i < 30; i++) await makeSecurity({ name: `Filler ${String(i).padStart(2, '0')}` });
    const capped = await admin.get('/api/securities/search', { q: 'filler' });
    expect(capped.body).toHaveLength(25);
    expect((await admin.get('/api/securities/search')).body).toHaveLength(25);

    // Several families at once, a larger limit, and the price as of a date.
    expect((await admin.get('/api/securities/search', { q: 'zenith', family: 'fund,equity' })).body.map((r) => r.code)).toEqual(['ZENITH', 'MFZEN']);
    expect((await admin.get('/api/securities/search', { q: 'zenith', family: 'debt, deposit' })).body).toEqual([]);
    expect((await admin.get('/api/securities/search', { q: 'filler', limit: 200 })).body).toHaveLength(30);
    expect((await admin.get('/api/securities/search', { q: 'filler', limit: 7 })).body).toHaveLength(7);
    for (const limit of [0, 201, 'many', 2.5]) {
      const bad = await admin.get('/api/securities/search', { limit });
      expect(bad.status).toBe(400);
      expect(bad.body.error.details).toEqual([{ path: 'limit', message: 'From 1 to 200' }]);
    }
    const asOf = (date) => admin.get('/api/securities/search', { q: 'ZENITH', family: 'equity', as_of: date }).then((r) => [r.body[0].price, r.body[0].price_date]);
    expect(await asOf('2025-03-27')).toEqual(['410.000000', '2025-03-27']);
    expect(await asOf('2025-04-30')).toEqual(['415.500000', '2025-03-28']);
    expect(await asOf('2025-03-01')).toEqual([null, null]);
    expect((await admin.get('/api/securities/search', { as_of: 'last week' })).status).toBe(400);
  });

  it('pages the price grid with the last price on or before the date', async () => {
    const all = await admin.get('/api/securities/price-grid', { date: '2025-03-27', q: 'zenith' });
    expect(all.status).toBe(200);
    expect(all.body).toMatchObject({ date: '2025-03-27', total: 2, page: 1, pageSize: 50 });
    expect(all.body.rows.map((r) => [r.code, r.family, r.price, r.price_date, r.price_source])).toEqual([
      ['ZENITH', 'equity', '410.000000', '2025-03-27', 'manual'], ['MFZEN', 'fund', null, null, null], // the exact code first, as in the search
    ]);
    // A later date picks up the later price; an earlier one has none yet.
    expect((await admin.get('/api/securities/price-grid', { date: '2025-03-31', q: 'ZENITH' })).body.rows[0]).toMatchObject({ code: 'ZENITH', price: '415.500000', price_date: '2025-03-28' });
    expect((await admin.get('/api/securities/price-grid', { date: '2025-03-01', q: 'ZENITH' })).body.rows[0]).toMatchObject({ code: 'ZENITH', price: null, price_date: null });
    // Every match can be reached page by page, unlike the search.
    const first = await admin.get('/api/securities/price-grid', { date: '2025-03-31', q: 'filler', pageSize: 20 });
    const second = await admin.get('/api/securities/price-grid', { date: '2025-03-31', q: 'filler', pageSize: 20, page: 2 });
    expect(first.body).toMatchObject({ total: 30, page: 1, pageSize: 20 });
    expect(first.body.rows).toHaveLength(20);
    expect(second.body.rows).toHaveLength(10);
    expect(new Set([...first.body.rows, ...second.body.rows].map((r) => r.id)).size).toBe(30);
    expect(first.body.rows.map((r) => r.name)).toEqual([...first.body.rows.map((r) => r.name)].sort());
    expect((await admin.get('/api/securities/price-grid', { date: '2025-03-31', family: 'fund,debt' })).body.rows.every((r) => ['fund', 'debt'].includes(r.family))).toBe(true);
    expect((await admin.get('/api/securities/price-grid', { date: '2025-03-31', q: 'zenith' })).body.rows.map((r) => r.code)).not.toContain('ZOLD'); // inactive
    expect((await admin.get('/api/securities/price-grid', { date: '2025-03-31', q: 'zenith', all: 1 })).body.rows.map((r) => r.code)).toContain('ZOLD');
    expect((await admin.get('/api/securities/price-grid', { date: '31/03/2025' })).status).toBe(400);
    expect((await admin.get('/api/securities/price-grid')).body.date).toMatch(/^\d{4}-\d{2}-\d{2}$/); // today by default
  });
});
