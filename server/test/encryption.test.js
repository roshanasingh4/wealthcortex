// Encryption at rest for sensitive fields: the primitives, the key rules, the CRUD engine, the hand-written
// queries that match on those columns, and the script that encrypts what was stored before.
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptExisting } from '../src/cli/encrypt-data.js';
import { checkConfig, config, loadConfig } from '../src/config.js';
import { insert, query, update } from '../src/db.js';
import { blindIndex, blindIndexes, currentKeyId, decrypt, encrypt, isEncrypted, keyIdOf } from '../src/lib/datakey.js';
import { dataKeyId, dataKeyProblem, devDataKey, parseDataKey } from '../src/lib/securityConfig.js';
import { ENCRYPTED_COLUMNS, mask, protectRow, redact, revealRow } from '../src/lib/sensitive.js';
import { LOOKUPS } from '../src/modules/imports/lookups.js';
import { defaultBank, getAccountFull } from '../src/modules/clients/accounts.js';
import { closeDb, getApp, loginAs, makeAccount, makeBank, makeCustodian, makeOwner, resetDb } from './helpers.js';

const db = { query };
const raw = async (sql, params) => (await query(sql, params)).rows;
const key = () => crypto.randomBytes(32).toString('base64');
const dev = { test: false, production: false };
const prod = { test: false, production: true };
const JWT = 'k9Jd82hQpXz7LmN4vBt6YwRc3FgHs5Ae1UoIiP0qZx';

let admin; let viewer;
beforeAll(async () => {
  await resetDb();
  await getApp();
  admin = await loginAs('admin');
  viewer = await loginAs('viewer');
});
afterAll(closeDb);

describe('the data key', () => {
  it('must be 32 random bytes in base64, and never the development key', () => {
    expect(parseDataKey(key())).toHaveLength(32);
    expect(parseDataKey(crypto.randomBytes(32).toString('base64url'))).toHaveLength(32);
    for (const bad of ['', 'short', crypto.randomBytes(16).toString('base64'), crypto.randomBytes(33).toString('base64'), 'not base64 at all !!!!!!!!!!!!!!!!!!!!!!!!!!!!']) {
      expect(parseDataKey(bad), bad).toBeNull();
    }
    expect(dataKeyProblem('')).toMatch(/not set/);
    expect(dataKeyProblem(Buffer.alloc(32, 7).toString('base64'))).toMatch(/too little variety/);
    expect(dataKeyProblem(devDataKey().toString('base64'))).toMatch(/development key/);
    expect(dataKeyProblem(key())).toBeNull();
  });

  it('is required in production, and the development key is refused there', () => {
    for (const bad of [undefined, '', 'change-me', devDataKey().toString('base64')]) {
      const cfg = loadConfig({ NODE_ENV: 'production', JWT_SECRET: JWT, WC_DATA_KEY: bad }, prod);
      expect(() => cfg.dataKeys, String(bad)).toThrow(/Refusing to run in production: WC_DATA_KEY/);
    }
    const k = key();
    const good = loadConfig({ NODE_ENV: 'production', JWT_SECRET: JWT, WC_DATA_KEY: k }, prod);
    expect(good.dataKeys.current.id).toBe(dataKeyId(parseDataKey(k)));
    expect(good.usingDevDataKey).toBe(false);
  });

  it('falls back to a fixed development key outside production, with a loud warning', () => {
    const cfg = loadConfig({}, dev);
    expect(cfg.usingDevDataKey).toBe(true);
    expect(cfg.dataKeys.current.id).toBe(dataKeyId(devDataKey()));
    expect(checkConfig(cfg).join('\n')).toMatch(/WC_DATA_KEY is not set.*development key/);
    expect(() => loadConfig({ WC_DATA_KEY: 'nonsense' }, dev).dataKeys).toThrow(/32 random bytes/);
  });

  it('never appears in a serialised config', () => {
    const k = key();
    const cfg = loadConfig({ WC_DATA_KEY: k, WC_DATA_KEYS_OLD: key(), OIDC_CLIENT_SECRET: 'provider-secret-value' }, dev);
    void cfg.dataKeys;
    const text = JSON.stringify(cfg);
    expect(text).not.toContain(k);
    expect(text).not.toContain('provider-secret-value');
    expect(text).not.toContain(cfg.dataKeys.current.encryption.toString('base64'));
  });
});

describe('encrypt and decrypt', () => {
  it('round-trips, with a new nonce every time and a versioned, key-named format', () => {
    const a = encrypt('ABCDE1234F', 'owner.tax_id');
    const b = encrypt('ABCDE1234F', 'owner.tax_id');
    expect(a).toMatch(/^enc:v1:[0-9a-f]{8}:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]+$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain('ABCDE');
    expect(decrypt(a, 'owner.tax_id')).toBe('ABCDE1234F');
    expect(decrypt(b, 'owner.tax_id')).toBe('ABCDE1234F');
    expect(keyIdOf(a)).toBe(currentKeyId());
    expect(decrypt(encrypt('खाता ₹ 12345', 'x.y'), 'x.y')).toBe('खाता ₹ 12345');
  });

  it('leaves empty values and values that were never encrypted alone', () => {
    expect(encrypt(null, 'x.y')).toBeNull();
    expect(encrypt('', 'x.y')).toBe('');
    expect(decrypt(null, 'x.y')).toBeNull();
    expect(decrypt('PLAIN1234X', 'x.y')).toBe('PLAIN1234X');
    expect(isEncrypted('PLAIN1234X')).toBe(false);
  });

  it('refuses a value that was altered, or moved to another column', () => {
    const value = encrypt('1100998877', 'account_bank.account_no');
    expect(() => decrypt(value, 'account_custody.client_id')).toThrow(/could not be decrypted/);
    const parts = value.split(':');
    const body = Buffer.from(parts[4], 'base64url');
    body[0] ^= 1;
    expect(() => decrypt([...parts.slice(0, 4), body.toString('base64url')].join(':'), 'account_bank.account_no')).toThrow(/could not be decrypted/);
    expect(() => decrypt('enc:v1:zz', 'account_bank.account_no')).toThrow(/malformed/);
  });

  it('reads values written with an old key once that key is listed, and says which key is missing otherwise', () => {
    const oldKey = key();
    const newKey = key();
    const before = loadConfig({ WC_DATA_KEY: oldKey }, dev);
    const after = loadConfig({ WC_DATA_KEY: newKey, WC_DATA_KEYS_OLD: oldKey }, prod);
    const forgotten = loadConfig({ WC_DATA_KEY: newKey }, prod);
    const stored = encrypt('ROTATE1234R', 'owner.tax_id', before);
    expect(decrypt(stored, 'owner.tax_id', after)).toBe('ROTATE1234R');
    expect(keyIdOf(encrypt('ROTATE1234R', 'owner.tax_id', after))).toBe(after.dataKeys.current.id);
    expect(after.dataKeys.current.id).not.toBe(before.dataKeys.current.id);
    expect(() => decrypt(stored, 'owner.tax_id', forgotten)).toThrow(new RegExp(`key ${before.dataKeys.current.id}.*WC_DATA_KEYS_OLD`));
    // while both keys are configured a search looks under both
    expect(blindIndexes('ROTATE1234R', 'owner.tax_id', after)).toEqual([blindIndex('ROTATE1234R', 'owner.tax_id', after), blindIndex('ROTATE1234R', 'owner.tax_id', before)]);
  });

  it('the blind index ignores case and surrounding spaces, differs per column, and is keyed', () => {
    const index = blindIndex('abcde1234f', 'owner.tax_id');
    expect(index).toMatch(/^[0-9a-f]{64}$/);
    expect(blindIndex('  ABCDE1234F ', 'owner.tax_id')).toBe(index);
    expect(blindIndex('ABCDE1234G', 'owner.tax_id')).not.toBe(index);
    expect(blindIndex('ABCDE1234F', 'account_holder.tax_id')).not.toBe(index);
    expect(blindIndex('ABCDE1234F', 'owner.tax_id', loadConfig({ WC_DATA_KEY: key() }, dev))).not.toBe(index);
    expect(index).not.toBe(crypto.createHash('sha256').update('ABCDE1234F').digest('hex'));
    expect(blindIndex('', 'owner.tax_id')).toBeNull();
    expect(blindIndex(null, 'owner.tax_id')).toBeNull();
  });

  it('protectRow and revealRow are each other\'s inverse and leave other tables alone', () => {
    const row = protectRow('owner', { name: 'Sample Owner', tax_id: 'ABCDE1234F' });
    expect(isEncrypted(row.tax_id)).toBe(true);
    expect(row.tax_id_bidx).toBe(blindIndex('ABCDE1234F', 'owner.tax_id'));
    expect(protectRow('owner', row).tax_id, 'already encrypted: kept as it is').toBe(row.tax_id);
    expect(revealRow('owner', { ...row })).toEqual({ name: 'Sample Owner', tax_id: 'ABCDE1234F' });
    expect(protectRow('owner', { name: 'x', tax_id: null })).toEqual({ name: 'x', tax_id: null, tax_id_bidx: null });
    const other = { tax_id: 'FIRMTAX01' };
    expect(protectRow('broker', other)).toBe(other);
    expect(protectRow('owner', { name: 'only the name' })).toEqual({ name: 'only the name' });
  });
});

describe('in the database', () => {
  let owner; let account; let bank; let custody;
  beforeAll(async () => {
    owner = await makeOwner({ tax_id: 'STORE1234S', date_of_birth: '1971-03-04' });
    account = await makeAccount({ owner_id: owner.id, kyc_ref: 'KYC-000123' });
    bank = await insert(db, 'account_bank', { account_id: account.id, bank_id: (await makeBank()).id, account_no: '000123456789', is_default: true });
    custody = await insert(db, 'account_custody', { account_id: account.id, custodian_id: (await makeCustodian()).id, client_id: 'IN30012345678901', is_default: true });
    await insert(db, 'account_holder', { account_id: account.id, name: 'Second Holder', tax_id: 'HOLDR5678H' });
  });

  it('every column marked sensitive holds ciphertext and a blind index, never the value', async () => {
    const stored = {
      owner: (await raw('select tax_id as value, tax_id_bidx as bidx from owner where id = $1', [owner.id]))[0],
      account: (await raw('select kyc_ref as value, kyc_ref_bidx as bidx from account where id = $1', [account.id]))[0],
      account_bank: (await raw('select account_no as value, account_no_bidx as bidx from account_bank where id = $1', [bank.id]))[0],
      account_custody: (await raw('select client_id as value, client_id_bidx as bidx from account_custody where id = $1', [custody.id]))[0],
      account_holder: (await raw('select tax_id as value, tax_id_bidx as bidx from account_holder where account_id = $1', [account.id]))[0],
    };
    const plain = { owner: 'STORE1234S', account: 'KYC-000123', account_bank: '000123456789', account_custody: 'IN30012345678901', account_holder: 'HOLDR5678H' };
    expect(Object.keys(stored).sort()).toEqual(Object.keys(ENCRYPTED_COLUMNS).sort());
    for (const [table, row] of Object.entries(stored)) {
      const column = ENCRYPTED_COLUMNS[table][0];
      expect(isEncrypted(row.value), table).toBe(true);
      expect(row.value).not.toContain(plain[table]);
      expect(decrypt(row.value, `${table}.${column}`)).toBe(plain[table]);
      expect(row.bidx).toBe(blindIndex(plain[table], `${table}.${column}`));
    }
    // insert() hands back a readable row without the index column
    expect(owner.tax_id).toBe('STORE1234S');
    expect(owner).not.toHaveProperty('tax_id_bidx');
  });

  it('the screens still get the value: in full for people who edit, masked for everyone else', async () => {
    const full = (await admin.get(`/api/owners/${owner.id}`)).body;
    expect(full.tax_id).toBe('STORE1234S');
    expect(full).not.toHaveProperty('tax_id_bidx');
    expect((await viewer.get(`/api/owners/${owner.id}`)).body.tax_id).toBe(mask('STORE1234S'));
    const listed = (await admin.get('/api/owners', { id: owner.id })).body.rows[0];
    expect(listed.tax_id).toBe(mask('STORE1234S'));
    expect(JSON.stringify(listed)).not.toMatch(/enc:v1|bidx/);
    expect((await admin.get('/api/account-banks', { lookup: 1, account_id: account.id })).body[0].label).toBe(mask('000123456789'));
    const everything = (await admin.get(`/api/accounts/${account.id}/full`)).body;
    expect([everything.kyc_ref, everything.banks[0].account_no, everything.custody[0].client_id, everything.holders[0].tax_id])
      .toEqual(['KYC-000123', '000123456789', 'IN30012345678901', 'HOLDR5678H']);
    expect(JSON.stringify(everything)).not.toMatch(/enc:v1|_bidx/);
    const masked = (await viewer.get(`/api/accounts/${account.id}/full`)).body;
    expect([masked.kyc_ref, masked.banks[0].account_no, masked.custody[0].client_id, masked.holders[0].tax_id])
      .toEqual([mask('KYC-000123'), mask('000123456789'), mask('IN30012345678901'), mask('HOLDR5678H')]);
    expect((await defaultBank(db, account.id)).account_no).toBe('000123456789');
    expect((await getAccountFull(db, account.id)).kyc_ref).toBe('KYC-000123');
  });

  it('a search finds the whole value (any case), never a part of it', async () => {
    expect((await viewer.get('/api/owners', { q: 'store1234s' })).body.rows.map((r) => r.id)).toEqual([owner.id]);
    expect((await viewer.get('/api/owners', { q: ' STORE1234S ' })).body.total).toBe(1);
    for (const part of ['STORE', '1234S', 'STORE1234', 'enc:v1']) expect((await viewer.get('/api/owners', { q: part })).body.total, part).toBe(0);
    // the other search columns still match in part
    expect((await viewer.get('/api/owners', { q: owner.code.slice(0, 4) })).body.total).toBeGreaterThanOrEqual(1);
    // filters on the column work the same way
    expect((await admin.get('/api/owners', { tax_id: 'Store1234s' })).body.rows.map((r) => r.id)).toEqual([owner.id]);
    expect((await admin.get('/api/owners', { tax_id: 'STORE' })).body.total).toBe(0);
    expect((await admin.get('/api/account-banks', { q: '000123456789' })).body.rows.map((r) => r.id)).toEqual([bank.id]);
    expect((await admin.get('/api/account-banks', { q: '0001234' })).body.total).toBe(0);
  });

  it('create and edit through the API encrypt, keep the index in step, and audit only the masked value', async () => {
    const created = await admin.post('/api/owners', { family_group_id: owner.family_group_id, code: 'OWENC1', name: 'Encrypted Owner', tax_id: 'FIRST1111A' });
    expect(created.status).toBe(201);
    expect(created.body.tax_id).toBe('FIRST1111A');
    const id = created.body.id;
    const first = (await raw('select tax_id, tax_id_bidx from owner where id = $1', [id]))[0];
    expect(isEncrypted(first.tax_id)).toBe(true);
    const edited = await admin.put(`/api/owners/${id}`, { tax_id: 'SECOND2222B' });
    expect(edited.body.tax_id).toBe('SECOND2222B');
    const second = (await raw('select tax_id, tax_id_bidx from owner where id = $1', [id]))[0];
    expect(second.tax_id_bidx).toBe(blindIndex('SECOND2222B', 'owner.tax_id'));
    expect(second.tax_id_bidx).not.toBe(first.tax_id_bidx);
    expect((await admin.get('/api/owners', { q: 'FIRST1111A' })).body.total).toBe(0);
    expect((await admin.get('/api/owners', { q: 'SECOND2222B' })).body.total).toBe(1);
    // an edit of another field leaves the stored ciphertext exactly as it was
    await admin.put(`/api/owners/${id}`, { name: 'Renamed Owner' });
    expect((await raw('select tax_id from owner where id = $1', [id]))[0].tax_id).toBe(second.tax_id);
    // clearing the value clears the index
    await admin.put(`/api/owners/${id}`, { tax_id: '' });
    expect((await raw('select tax_id, tax_id_bidx from owner where id = $1', [id]))[0]).toEqual({ tax_id: null, tax_id_bidx: null });
    const log = JSON.stringify(await raw("select before, after from audit_log where entity = 'owner' and entity_id = $1", [id]));
    expect(log).toContain(mask('SECOND2222B'));
    for (const never of ['FIRST1111A', 'SECOND2222B', 'enc:v1', 'bidx']) expect(log, never).not.toContain(never);
  });

  it('a value that reaches the audit log still encrypted is not shown as if it were masked', () => {
    expect(redact({ tax_id: encrypt('ABCDE1234F', 'owner.tax_id'), tax_id_bidx: 'abc', name: 'x' })).toEqual({ tax_id: '[encrypted]', name: 'x' });
  });

  it('import matching finds accounts by custody id and bank account number through the index', async () => {
    const byCustody = await LOOKUPS.account_or_custody.load(db, ['IN30012345678901', 'NOPE']);
    expect(byCustody.get('IN30012345678901')).toMatchObject({ id: account.id });
    expect(byCustody.has('NOPE')).toBe(false);
    const byBank = await LOOKUPS.account_or_bank.load(db, ['000123456789', account.code.toUpperCase()]);
    expect(byBank.get('000123456789')).toMatchObject({ id: account.id });
    expect(byBank.get(account.code.toUpperCase())).toMatchObject({ id: account.id });
  });

  describe('values stored before encryption was switched on', () => {
    let legacy; let legacyBank;
    beforeAll(async () => {
      legacy = await makeOwner({ name: 'Legacy Owner' });
      await query('update owner set tax_id = $2, tax_id_bidx = null where id = $1', [legacy.id, 'LEGAC9999L']);
      const legacyAccount = await makeAccount({ owner_id: legacy.id });
      legacyBank = await insert(db, 'account_bank', { account_id: legacyAccount.id, bank_id: (await makeBank()).id, account_no: 'x' });
      await query('update account_bank set account_no = $2, account_no_bidx = null where id = $1', [legacyBank.id, '555000111']);
    });

    it('are still read, masked, searched and matched', async () => {
      expect((await admin.get(`/api/owners/${legacy.id}`)).body.tax_id).toBe('LEGAC9999L');
      expect((await admin.get('/api/owners', { id: legacy.id })).body.rows[0].tax_id).toBe(mask('LEGAC9999L'));
      expect((await admin.get('/api/owners', { q: 'legac9999l' })).body.rows.map((r) => r.id)).toEqual([legacy.id]);
      expect((await admin.get('/api/owners', { q: 'C9999L' })).body.total).toBe(0);
      expect((await LOOKUPS.account_or_bank.load(db, ['555000111'])).get('555000111')).toMatchObject({ id: legacyBank.account_id });
    });

    it('are encrypted by db:encrypt, which changes nothing the second time', async () => {
      const dry = await encryptExisting(db, { dryRun: true });
      expect(dry.find((r) => r.table === 'owner')).toMatchObject({ encrypted: 1 });
      expect((await raw('select tax_id from owner where id = $1', [legacy.id]))[0].tax_id, 'a dry run writes nothing').toBe('LEGAC9999L');

      const report = await encryptExisting(db);
      expect(report.find((r) => r.table === 'owner')).toMatchObject({ encrypted: 1, rekeyed: 0 });
      expect(report.find((r) => r.table === 'account_bank')).toMatchObject({ encrypted: 1 });
      const row = (await raw('select tax_id, tax_id_bidx from owner where id = $1', [legacy.id]))[0];
      expect(isEncrypted(row.tax_id)).toBe(true);
      expect(row.tax_id_bidx).toBe(blindIndex('LEGAC9999L', 'owner.tax_id'));
      expect((await admin.get(`/api/owners/${legacy.id}`)).body.tax_id).toBe('LEGAC9999L');
      expect((await admin.get('/api/owners', { q: 'LEGAC9999L' })).body.total).toBe(1);

      const again = await encryptExisting(db);
      expect(again.every((r) => r.encrypted === 0 && r.rekeyed === 0 && r.reindexed === 0)).toBe(true);
      expect((await raw('select tax_id from owner where id = $1', [legacy.id]))[0].tax_id).toBe(row.tax_id);
    });
  });

  it('key rotation: values under an old key are read, found, and moved to the current key by db:encrypt', async () => {
    const old = loadConfig({ WC_DATA_KEY: key() }, dev);
    const entry = old.dataKeys.current;
    const rotated = await makeOwner({ name: 'Rotated Owner' });
    await query('update owner set tax_id = $2, tax_id_bidx = $3 where id = $1',
      [rotated.id, encrypt('ROTAT7777R', 'owner.tax_id', old), blindIndex('ROTAT7777R', 'owner.tax_id', old)]);
    // without the old key the value cannot be read, and the request fails rather than show something wrong
    expect((await admin.get(`/api/owners/${rotated.id}`)).status).toBe(500);
    config.dataKeys.ring.set(entry.id, entry); // what WC_DATA_KEYS_OLD does at start-up
    try {
      expect((await admin.get(`/api/owners/${rotated.id}`)).body.tax_id).toBe('ROTAT7777R');
      expect((await admin.get('/api/owners', { q: 'ROTAT7777R' })).body.rows.map((r) => r.id)).toEqual([rotated.id]);
      const report = await encryptExisting(db);
      expect(report.find((r) => r.table === 'owner')).toMatchObject({ rekeyed: 1, encrypted: 0 });
    } finally {
      config.dataKeys.ring.delete(entry.id);
    }
    // the old key is gone again: everything still reads, because nothing depends on it any more
    const row = (await raw('select tax_id, tax_id_bidx from owner where id = $1', [rotated.id]))[0];
    expect(keyIdOf(row.tax_id)).toBe(currentKeyId());
    expect(row.tax_id_bidx).toBe(blindIndex('ROTAT7777R', 'owner.tax_id'));
    expect((await admin.get(`/api/owners/${rotated.id}`)).body.tax_id).toBe('ROTAT7777R');
    expect((await admin.get('/api/owners', { q: 'rotat7777r' })).body.total).toBe(1);
  });

  it('update() through the database helper encrypts too', async () => {
    const o = await makeOwner({ tax_id: 'BEFOR1111B' });
    const updated = await update(db, 'owner', o.id, { tax_id: 'AFTER2222A' });
    expect(updated.tax_id).toBe('AFTER2222A');
    const row = (await raw('select tax_id, tax_id_bidx from owner where id = $1', [o.id]))[0];
    expect(decrypt(row.tax_id, 'owner.tax_id')).toBe('AFTER2222A');
    expect(row.tax_id_bidx).toBe(blindIndex('AFTER2222A', 'owner.tax_id'));
  });
});
