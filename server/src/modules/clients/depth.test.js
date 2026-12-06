// Identifier checks (duplicates found through the blind index), KYC validity, nominee and bank detail rules.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, loginAs, makeAccount, makeBank, makeFamilyGroup, makeOwner, resetDb } from '../../../test/helpers.js';
import { insert, query, withTx } from '../../db.js';
import { addDays, addYears, today } from '../../lib/dates.js';
import { defaultBank, expireLapsedKyc, kycReview } from './accounts.js';
import { IFSC_SHAPE, isMinorOn, TAX_ID_SHAPE } from './resources.js';

const db = { query };
const rows = async (sql, params) => (await query(sql, params)).rows;
const setParam = (key, value) => query('update parameter set value = $2 where key = $1', [key, value]);
let ops;

beforeAll(async () => {
  await resetDb();
  ops = await loginAs('operations');
});
afterAll(async () => {
  await setParam('validate_tax_id_format', 'false');
  await setParam('allow_duplicate_tax_id', 'false');
});

describe('shapes', () => {
  it('tax ID, branch code and the age of majority', () => {
    expect(TAX_ID_SHAPE.test('ABCDE1234F')).toBe(true);
    expect(TAX_ID_SHAPE.test('ABCDE1234')).toBe(false);
    expect(TAX_ID_SHAPE.test('ABCD01234F')).toBe(false);
    expect(IFSC_SHAPE.test('ABCD0123456')).toBe(true);
    expect(IFSC_SHAPE.test('ABCD1123456')).toBe(false);
    // 18 on the birthday itself
    expect(isMinorOn('2007-03-15', '2025-03-14')).toBe(true);
    expect(isMinorOn('2007-03-15', '2025-03-15')).toBe(false);
    expect(isMinorOn(null, '2025-03-15')).toBe(false);
  });
});

describe('owner tax ID', () => {
  it('finds a duplicate through the blind index, whatever the case it was typed in', async () => {
    const group = await makeFamilyGroup();
    const first = await ops.post('/api/owners', { family_group_id: group.id, code: 'OW-D1', name: 'Kavya Menon', tax_id: 'zzzpk4321q ' });
    expect(first.status).toBe(201);
    // Stored encrypted: the column itself does not hold the identifier.
    const [stored] = await rows('select tax_id, tax_id_bidx from owner where id = $1', [first.body.id]);
    expect(stored.tax_id).not.toContain('ZZZPK4321Q');
    expect(stored.tax_id_bidx).toBeTruthy();

    const again = await ops.post('/api/owners', { family_group_id: group.id, code: 'OW-D2', name: 'K Menon', tax_id: 'ZZZPK4321Q' });
    expect(again.status).toBe(409);
    expect(again.body.error.message).toMatch(/Owner OW-D1 \(Kavya Menon\) already has this tax ID/);
    expect(again.body.error.details).toEqual([{ path: 'tax_id', message: 'Already used by owner OW-D1' }]);

    // Saving the same owner again is not a duplicate of itself; another owner cannot take the ID by an edit.
    expect((await ops.put(`/api/owners/${first.body.id}`, { name: 'Kavya R Menon', tax_id: 'ZZZPK4321Q' })).status).toBe(200);
    const other = await ops.post('/api/owners', { family_group_id: group.id, code: 'OW-D3', name: 'Rohan Menon', tax_id: 'ZZZPR1111A' });
    expect((await ops.put(`/api/owners/${other.body.id}`, { tax_id: 'ZZZPK4321Q' })).status).toBe(409);
    // Owners without a tax ID never collide.
    expect((await ops.post('/api/owners', { family_group_id: group.id, code: 'OW-D4', name: 'No ID one' })).status).toBe(201);
    expect((await ops.post('/api/owners', { family_group_id: group.id, code: 'OW-D5', name: 'No ID two' })).status).toBe(201);

    await setParam('allow_duplicate_tax_id', 'true');
    expect((await ops.post('/api/owners', { family_group_id: group.id, code: 'OW-D6', name: 'Allowed twin', tax_id: 'ZZZPK4321Q' })).status).toBe(201);
    await setParam('allow_duplicate_tax_id', 'false');
  });

  it('checks the shape only when the parameter is on', async () => {
    const group = await makeFamilyGroup();
    expect((await ops.post('/api/owners', { family_group_id: group.id, code: 'OW-S1', name: 'Loose', tax_id: 'TEMP-01' })).status).toBe(201);
    await setParam('validate_tax_id_format', 'true');
    const bad = await ops.post('/api/owners', { family_group_id: group.id, code: 'OW-S2', name: 'Strict', tax_id: 'TEMP-02' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details[0].path).toBe('tax_id');
    expect((await ops.post('/api/owners', { family_group_id: group.id, code: 'OW-S3', name: 'Strict', tax_id: 'zzzps0002b' })).status).toBe(201);
    await setParam('validate_tax_id_format', 'false');
  });
});

describe('joint holders', () => {
  it('a tax ID is used once per account, and not the owner\'s own', async () => {
    const group = await makeFamilyGroup();
    const owner = (await ops.post('/api/owners', { family_group_id: group.id, code: 'OW-H1', name: 'Ira Bose', tax_id: 'ZZZPI0001C' })).body;
    const account = await makeAccount({ owner_id: owner.id, holding_mode: 'joint' });
    expect((await ops.post('/api/account-holders', { account_id: account.id, name: 'Dev Bose', tax_id: 'ZZZPD0002C' })).status).toBe(201);
    const twice = await ops.post('/api/account-holders', { account_id: account.id, seq: 3, name: 'D Bose', tax_id: 'zzzpd0002c' });
    expect(twice.status).toBe(422);
    expect(twice.body.error.message).toMatch(/Another holder of this account/);
    const self = await ops.post('/api/account-holders', { account_id: account.id, seq: 3, name: 'Ira Bose', tax_id: 'ZZZPI0001C' });
    expect(self.status).toBe(422);
    expect(self.body.error.message).toMatch(/account's owner \(OW-H1\)/);
    // The same person may be a holder on another account.
    const second = await makeAccount({ owner_id: (await makeOwner()).id });
    expect((await ops.post('/api/account-holders', { account_id: second.id, name: 'Dev Bose', tax_id: 'ZZZPD0002C' })).status).toBe(201);
    expect((await ops.post('/api/account-holders', { account_id: second.id, name: 'Unborn', date_of_birth: addDays(today(), 1) })).status).toBe(400);
  });
});

describe('nominees', () => {
  it('a nominee under 18 needs a guardian', async () => {
    const account = await makeAccount();
    const child = addYears(today(), -10);
    const bad = await ops.post('/api/account-nominees', { account_id: account.id, name: 'Anaya', relationship: 'Daughter', share_pct: '50', date_of_birth: child });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details).toEqual([{ path: 'guardian_name', message: 'This nominee is under 18, so name a guardian' }]);
    const ok = await ops.post('/api/account-nominees', {
      account_id: account.id, name: 'Anaya', relationship: 'Daughter', share_pct: '50', date_of_birth: child, guardian_name: 'Leela', guardian_relationship: 'Mother',
    });
    expect(ok.status).toBe(201);
    expect((await ops.post('/api/account-nominees', { account_id: account.id, name: 'Kabir', share_pct: '50', date_of_birth: addYears(today(), -30) })).status).toBe(201);
    // Removing the guardian from a minor is refused; so is a guardian's relationship without a guardian.
    expect((await ops.put(`/api/account-nominees/${ok.body.id}`, { guardian_name: '' })).status).toBe(400);
    expect((await ops.post('/api/account-nominees', { account_id: (await makeAccount()).id, name: 'Zoya', guardian_relationship: 'Aunt' })).status).toBe(400);
    expect((await ops.post('/api/account-nominees', { account_id: (await makeAccount()).id, name: 'Zoya', date_of_birth: addDays(today(), 2) })).status).toBe(400);
  });
});

describe('account banks', () => {
  it('checks the branch code, and a bank account no longer in use is not the default', async () => {
    const account = await makeAccount();
    const bank = await makeBank();
    const bad = await ops.post('/api/account-banks', { account_id: account.id, bank_id: bank.id, account_no: '000111222', ifsc: 'ABC0123' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details[0].path).toBe('ifsc');
    const first = await ops.post('/api/account-banks', { account_id: account.id, bank_id: bank.id, account_no: '000111222', ifsc: 'zzzz0000123', holder_name: 'Sample Holder', is_default: true });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ ifsc: 'ZZZZ0000123', active: true });
    const second = await ops.post('/api/account-banks', { account_id: account.id, bank_id: bank.id, account_no: '000333444' });
    expect((await defaultBank(db, account.id)).id).toBe(first.body.id);

    expect((await ops.put(`/api/account-banks/${first.body.id}`, { active: false })).status).toBe(400);
    expect((await ops.put(`/api/account-banks/${first.body.id}`, { active: false, is_default: false })).status).toBe(200);
    // Only one bank account is still in use, so it is the one to use.
    expect((await defaultBank(db, account.id)).id).toBe(second.body.id);
  });
});

describe('KYC validity', () => {
  it('rejects dates that cannot be right', async () => {
    const owner = await makeOwner();
    const base = { owner_id: owner.id, name: 'KYC rules' };
    const future = await ops.post('/api/accounts', { ...base, code: 'KYC-1', kyc_verified_on: addDays(today(), 1) });
    expect(future.body.error.details[0].path).toBe('kyc_verified_on');
    const backwards = await ops.post('/api/accounts', { ...base, code: 'KYC-2', kyc_verified_on: '2024-06-01', kyc_valid_until: '2024-05-31' });
    expect(backwards.body.error.details[0].path).toBe('kyc_valid_until');
    const lapsed = await ops.post('/api/accounts', { ...base, code: 'KYC-3', kyc_status: 'verified', kyc_verified_on: '2020-06-01', kyc_valid_until: addDays(today(), -1) });
    expect(lapsed.status).toBe(400);
    expect(lapsed.body.error.details[0].message).toMatch(/This date has passed/);
    const ok = await ops.post('/api/accounts', { ...base, code: 'KYC-4', kyc_status: 'verified', kyc_verified_on: '2024-06-01', kyc_valid_until: addDays(today(), 400) });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ kyc_status: 'verified', stt_treatment: 'cost' });
  });

  it('lists what needs review and expires what has lapsed, without touching approval', async () => {
    await query('delete from account');
    const asOf = '2025-06-30';
    const due = await makeAccount({ code: 'KR-DUE', kyc_status: 'verified', kyc_valid_until: '2025-07-20' });
    const lapsed = await makeAccount({ code: 'KR-LAPSED', kyc_status: 'verified', kyc_valid_until: '2025-06-29' });
    const pending = await makeAccount({ code: 'KR-PENDING' });
    await makeAccount({ code: 'KR-FINE', kyc_status: 'verified', kyc_valid_until: '2025-08-15' });
    await makeAccount({ code: 'KR-OPEN-ENDED', kyc_status: 'verified' });
    await makeAccount({ code: 'KR-CLOSED', status: 'closed', kyc_status: 'expired' });
    await makeAccount({ code: 'KR-LAST-DAY', kyc_status: 'verified', kyc_valid_until: asOf });

    const review = await kycReview(db, { asOf });
    expect(review.within_days).toBe(30);
    expect(review.rows.map((r) => [r.code, r.review, r.days_left])).toEqual([
      ['KR-PENDING', 'pending', null], ['KR-LAPSED', 'lapsed', -1], ['KR-LAST-DAY', 'due', 0], ['KR-DUE', 'due', 20],
    ]);
    expect(review.totals).toEqual({ pending: 1, expired: 0, lapsed: 1, due: 2 });
    expect((await kycReview(db, { asOf, withinDays: 60 })).rows.map((r) => r.code)).toContain('KR-FINE');
    expect((await kycReview(db, { asOf, accountIds: [due.id] })).rows.map((r) => r.code)).toEqual(['KR-DUE']);

    // Valid until the 30th means still valid on the 30th.
    const done = await withTx((tx) => expireLapsedKyc(tx, asOf, ops.user));
    expect(done.expired.map((a) => a.code)).toEqual(['KR-LAPSED']);
    const [after] = await rows('select kyc_status, approval_status from account where id = $1', [lapsed.id]);
    expect(after).toEqual({ kyc_status: 'expired', approval_status: 'approved' });
    const [log] = await rows("select action, user_id from audit_log where entity = 'account' and entity_id = $1 and action = 'kyc_expire'", [lapsed.id]);
    expect(log.user_id).toBe(ops.user.id);
    expect((await withTx((tx) => expireLapsedKyc(tx, asOf, ops.user))).expired).toEqual([]);
    expect((await kycReview(db, { asOf })).totals).toEqual({ pending: 1, expired: 1, lapsed: 0, due: 2 });
    expect(pending.kyc_status).toBe('pending');
  });

  it('routes: anyone reads their own clients, only write roles expire', async () => {
    const viewer = await loginAs('viewer');
    const list = await viewer.get('/api/clients/kyc-review', { as_of: '2025-06-30', within_days: 0 });
    expect(list.status).toBe(200);
    expect(list.body.rows.map((r) => r.code)).toEqual(['KR-PENDING', 'KR-LAPSED', 'KR-LAST-DAY']);
    expect((await viewer.get('/api/clients/kyc-review', { within_days: 'many' })).status).toBe(400);
    expect((await viewer.get('/api/clients/kyc-review', { as_of: 'soon' })).status).toBe(400);
    expect((await viewer.post('/api/clients/kyc-expire')).status).toBe(403);

    const scoped = await loginAs('operations');
    const [{ id }] = await rows("select id from account where code = 'KR-DUE'");
    await insert(db, 'user_scope', { user_id: scoped.user.id, scope_kind: 'account', scope_id: id });
    expect((await scoped.get('/api/clients/kyc-review', { as_of: '2025-06-30' })).body.rows.map((r) => r.code)).toEqual(['KR-DUE']);
    // Every dated one has lapsed by today; the scoped user can expire only their own.
    const res = await scoped.post('/api/clients/kyc-expire');
    expect(res.body.expired.map((a) => a.code)).toEqual(['KR-DUE']);
    const admin = await api();
    // The administrator sees every account: the two others whose date has passed by today (never the open-ended one).
    expect((await admin.post('/api/clients/kyc-expire')).body.expired.map((a) => a.code).sort()).toEqual(['KR-FINE', 'KR-LAST-DAY']);
  });
});
