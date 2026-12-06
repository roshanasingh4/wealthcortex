import request from 'supertest';
import { createApp } from '../src/app.js';
import { hashPassword, startSession } from '../src/auth.js';
import { insert, pool, query } from '../src/db.js';

let appPromise;
/** The Express app (built once per test file). */
export const getApp = () => (appPromise ??= createApp());

let seq = 0;
/** Unique suffix for codes within a test run. */
export const uid = (prefix = 'X') => `${prefix}${Date.now().toString(36).slice(-4)}${(++seq).toString(36)}`.toUpperCase();

/** Empty every non-reference table. Reference tables are those commented 'reference' in migrations. */
export async function resetDb() {
  const { rows } = await query(`
    select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and c.relname <> 'schema_migrations'
      and coalesce(obj_description(c.oid, 'pg_class'), '') <> 'reference'`);
  if (rows.length) await query(`truncate ${rows.map((r) => `"${r.name}"`).join(', ')} restart identity cascade`);
}

export async function createUser({ login = uid('user').toLowerCase(), roles = ['admin'], name = 'Test User', password = 'password123' } = {}) {
  const user = await insert({ query }, 'app_user', { login, name, roles, password_hash: await hashPassword(password) });
  // A real session, as after signing in (tokens without a session row are refused).
  return { ...user, token: await startSession(user), password };
}

function client(app, token) {
  const call = (method) => (url, body) => {
    let r = request(app)[method](url).set('Authorization', `Bearer ${token}`);
    if (body !== undefined) r = method === 'get' ? r.query(body) : r.send(body);
    return r;
  };
  return { get: call('get'), post: call('post'), put: call('put'), delete: call('delete'), token, raw: () => request(app) };
}

/** Supertest client logged in as a new user with the given role(s). */
export async function loginAs(...roles) {
  const app = await getApp();
  const user = await createUser({ roles: roles.length ? roles : ['admin'] });
  return Object.assign(client(app, user.token), { user });
}

/** Supertest client logged in as a new admin. */
export const api = () => loginAs('admin');

// ---- factories (direct inserts; everything is approved and active) ----

const db = { query };

export const makeFirm = (o = {}) => insert(db, 'firm', { name: 'Sample Capital Advisors', base_currency: 'INR', ...o });
export const makeBranch = (o = {}) => insert(db, 'branch', { code: uid('BR'), name: 'Head office', ...o });
export const makeStaff = (o = {}) => insert(db, 'staff', { code: uid('ST'), name: 'Sample Staff', role: 'fund_manager', ...o });
export const makeStrategy = (o = {}) => insert(db, 'strategy', { code: uid('STR'), name: 'Core Equity', ...o });
export const makeBroker = (o = {}) => insert(db, 'broker', { code: uid('BRK'), name: 'Sample Broking', ...o });
export const makeBank = (o = {}) => insert(db, 'bank', { code: uid('BNK'), name: 'Sample Bank', ...o });
export const makeCustodian = (o = {}) => insert(db, 'custodian', { code: uid('CUS'), name: 'Sample Custody', ...o });
export const makeExchange = (o = {}) => insert(db, 'exchange', { code: uid('EX'), name: 'Sample Exchange', ...o });
export const makeBenchmark = (o = {}) => insert(db, 'benchmark', { code: uid('BM'), name: 'Sample Index', ...o });
export const makeFamilyGroup = (o = {}) => insert(db, 'family_group', { code: uid('FG'), name: 'Sample Family', ...o });

export async function makeOwner(o = {}) {
  const family_group_id = o.family_group_id ?? (await makeFamilyGroup()).id;
  return insert(db, 'owner', { code: uid('OW'), name: 'Sample Owner', ...o, family_group_id });
}

export async function makeAccount(o = {}) {
  const owner_id = o.owner_id ?? (await makeOwner()).id;
  return insert(db, 'account', {
    code: uid('AC'), name: 'Sample Account', status: 'active', inception_date: '2024-04-01', ...o, owner_id,
  });
}

/** Create a security. `subtype` is a security_subtype code, e.g. 'EQ_LISTED', 'BOND_CORP', 'MF_EQ_OPEN'. */
export async function makeSecurity({ subtype = 'EQ_LISTED', ...o } = {}) {
  const { rows } = await query('select id, security_type_id from security_subtype where code = $1', [subtype]);
  if (!rows[0]) throw new Error(`Unknown subtype ${subtype}`);
  return insert(db, 'security', {
    code: uid('SEC'), name: 'Sample Security', security_subtype_id: rows[0].id, security_type_id: rows[0].security_type_id, ...o,
  });
}

export const makePrice = (security_id, date, close, o = {}) => insert(db, 'price', { security_id, date, close, source: 'manual', ...o });

export async function txnTypeId(code) {
  const { rows } = await query('select id from txn_type where code = $1', [code]);
  if (!rows[0]) throw new Error(`Unknown txn type ${code}`);
  return rows[0].id;
}

/** A firm, strategy, family, owner, active account, a listed equity and a bank, ready to transact. */
export async function seedBasics() {
  const firm = await makeFirm({ processing_date: '2025-03-31' });
  const fundManager = await makeStaff({ role: 'fund_manager' });
  const strategy = await makeStrategy({ fund_manager_id: fundManager.id });
  const group = await makeFamilyGroup();
  const owner = await makeOwner({ family_group_id: group.id });
  const account = await makeAccount({ owner_id: owner.id, strategy_id: strategy.id });
  const equity = await makeSecurity({ name: 'Alpha Industries' });
  const broker = await makeBroker();
  const bank = await makeBank();
  return { firm, fundManager, strategy, group, owner, account, equity, broker, bank };
}

export const closeDb = () => pool.end();

// ---- accounting factories ----

/** A corporate bond. Unlisted (always short term) unless given an exchange_id, which makes it long term after 12 months. */
export const makeBond = (o = {}) => makeSecurity({ subtype: 'BOND_CORP', name: 'Sample Bond 8% 2030', face_value: '1000', coupon_rate: '8', coupon_frequency: 2, ...o });

/** A stock future with a contract multiplier. */
export const makeFuture = (o = {}) => makeSecurity({ subtype: 'FUT_STOCK', name: 'Sample Future', derivative_kind: 'future', multiplier: '50', ...o });

/** Post a transaction through the accounting service in its own database transaction. Returns { txn, lots, closures, ledger }. */
export async function postTxn(input, user = null) {
  const { withTx } = await import('../src/db.js');
  const { postTransaction } = await import('../src/modules/transactions/service.js');
  return withTx((tx) => postTransaction(tx, input, user));
}

/** Net ledger movement of one transaction per ledger account code: { BANK: '-1000.0000', INVESTMENTS: '1000.0000' } (debit positive). */
export async function ledgerOf(txnId) {
  const { rows } = await query(`
    select la.code, sum(le.debit - le.credit) as net from ledger_entry le join ledger_account la on la.id = le.ledger_account_id
    where le.txn_id = $1 group by la.code`, [txnId]);
  return Object.fromEntries(rows.map((r) => [r.code, r.net]));
}
