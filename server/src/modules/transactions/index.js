// Transaction entry, search, reversal and amendment. All accounting lives in service.js / engine.js.

import { requireRole } from '../../auth.js';
import { withTx } from '../../db.js';
import { asyncHandler, badRequest, notFound } from '../../http.js';
import { visibility } from '../../lib/access.js';
import { accountsFromRequest } from '../../lib/coverage.js';
import { today } from '../../lib/dates.js';
import {
  INPUT_FIELDS, REASON_MAX, TRANSFER_PREFIX, amendTransaction, booksLockedThrough, getTransaction, listTransactions, listTxnTypes, postTransaction,
  postTransactions, previewTransaction, reverseTransaction, reverseTransfer, settlementDate, transferLegs, transferSecurities, unsettledTrades,
} from './service.js';

export * from './service.js';

// Who may do what:
// - Reading follows the user's coverage: the list is limited to the accounts the user may see and a transaction of
//   any other account answers 404, exactly like one that does not exist.
// - Posting, previewing, batches, reversing and amending need `admin` or `operations`, and the account written to
//   must be inside the user's coverage (404 otherwise, the same answer as an account that does not exist).
// - A request body supplies the fields of the transaction itself and nothing else: where a transaction came from
//   (`source`, `source_ref`, `batch_id`) is set by the server, so the API cannot pose as an import, a fee run or a
//   corporate action. Other modules post through the service functions, which take those fields.
const WRITE_ROLES = ['admin', 'operations'];
const MAX_BATCH_ROWS = 500;
const SERVER_SET = ['source', 'source_ref', 'batch_id'];
const BODY_FIELDS = INPUT_FIELDS.filter((f) => !SERVER_SET.includes(f));

/** The transaction fields of a request body, as a new plain object. Anything that is not a plain object is passed on for the service to refuse. */
function inputOf(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  return Object.fromEntries(BODY_FIELDS.filter((f) => Object.prototype.hasOwnProperty.call(body, f)).map((f) => [f, body[f]]));
}

/** The reason for a reversal or an amendment: short text, or a 400. */
function reasonOf(body, { fallback = null } = {}) {
  const reason = body && typeof body === 'object' ? body.reason : undefined;
  if ((reason === undefined || reason === null || reason === '') && fallback) return fallback;
  if (typeof reason !== 'string' || !reason.trim()) throw badRequest('Some fields are not valid', [{ path: 'reason', message: 'Give a reason' }]);
  if (reason.length > REASON_MAX) throw badRequest('Some fields are not valid', [{ path: 'reason', message: `At most ${REASON_MAX} characters` }]);
  return reason.trim();
}

/**
 * The user must be allowed to see the account they are writing to. For a user limited to some clients, any account
 * outside them is a 404 whether or not it exists, so account ids cannot be probed.
 */
async function assertAccountInScope(db, user, accountId) {
  const id = Number(accountId);
  if (!Number.isInteger(id) || id <= 0) return; // the service reports the missing or malformed id
  const vis = await visibility(db, user);
  if (vis.restricted && !vis.accountSet.has(id)) throw notFound('Account');
}

async function loadInScope(db, user, id) {
  if (!/^\d{1,15}$/.test(String(id)) || Number(id) <= 0) throw notFound('Transaction');
  const txn = await getTransaction(db, Number(id));
  const vis = await visibility(db, user);
  if (!txn || (vis.restricted && !vis.accountSet.has(txn.account_id))) throw notFound('Transaction');
  return txn;
}

export default {
  name: 'transactions',
  register(router) {
    router.get('/txn-types', asyncHandler(async (req, res) => res.json(await listTxnTypes(req.db))));

    router.get('/transactions', asyncHandler(async (req, res) => {
      // Repeated query parameters arrive as lists; the last one counts, as in the generic lists.
      const q = Object.fromEntries(Object.entries(req.query).map(([k, v]) => [k, Array.isArray(v) ? v[v.length - 1] : v]));
      const accountIds = await accountsFromRequest(req.db, req, q);
      res.json(await listTransactions(req.db, accountIds, q));
    }));

    // ---- settlement, closed periods and transfers (registered before /transactions/:id) ----
    const one = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
    const optionalId = (v, path) => {
      if (v === undefined || v === null || v === '') return null;
      if (!/^\d{1,15}$/.test(String(v)) || Number(v) <= 0) throw badRequest('Some fields are not valid', [{ path, message: 'Must be a record id' }]);
      return Number(v);
    };

    router.get('/transactions/settlement-date', asyncHandler(async (req, res) => {
      res.json(await settlementDate(req.db, {
        trade_date: one(req.query.trade_date), security_id: optionalId(one(req.query.security_id), 'security_id'), exchange_id: optionalId(one(req.query.exchange_id), 'exchange_id'),
      }));
    }));

    router.get('/transactions/books-lock', asyncHandler(async (req, res) => res.json({ locked_through: await booksLockedThrough(req.db) })));

    router.get('/transactions/unsettled', asyncHandler(async (req, res) => {
      const q = Object.fromEntries(Object.entries(req.query).map(([k, v]) => [k, one(v)]));
      const accountIds = await accountsFromRequest(req.db, req, q);
      res.json(await unsettledTrades(req.db, accountIds, q.as_of || today()));
    }));

    router.post('/transactions/transfer', requireRole(...WRITE_ROLES), asyncHandler(async (req, res) => {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const input = Object.fromEntries(['from_account_id', 'to_account_id', 'security_id', 'trade_date', 'quantity', 'price', 'narration']
        .filter((f) => Object.prototype.hasOwnProperty.call(body, f)).map((f) => [f, body[f]]));
      // Both accounts must be the user's to see: a transfer writes to each of them.
      await assertAccountInScope(req.db, req.user, input.from_account_id);
      await assertAccountInScope(req.db, req.user, input.to_account_id);
      res.status(201).json(await withTx((tx) => transferSecurities(tx, input, req.user)));
    }));

    router.post('/transactions/transfer/reverse', requireRole(...WRITE_ROLES), asyncHandler(async (req, res) => {
      const reason = reasonOf(req.body);
      const ref = typeof req.body.transfer_ref === 'string' ? req.body.transfer_ref : '';
      const legs = await transferLegs(req.db, ref.startsWith(TRANSFER_PREFIX) ? ref : `${TRANSFER_PREFIX}${ref}`);
      if (!legs.length) throw notFound('Transfer');
      const vis = await visibility(req.db, req.user);
      if (vis.restricted && legs.some((l) => !vis.accountSet.has(l.account_id))) throw notFound('Transfer');
      res.json(await withTx((tx) => reverseTransfer(tx, legs[0].source_ref, req.user, reason)));
    }));

    router.post('/transactions/preview', requireRole(...WRITE_ROLES), asyncHandler(async (req, res) => {
      // { ...input, amends_txn_id } previews an amendment: computed as if that transaction were reversed first.
      const amendsTxnId = req.body && typeof req.body === 'object' ? req.body.amends_txn_id : undefined;
      const input = inputOf(req.body);
      if (amendsTxnId !== undefined && amendsTxnId !== null && amendsTxnId !== '') {
        const original = await loadInScope(req.db, req.user, amendsTxnId);
        if (input?.account_id) await assertAccountInScope(req.db, req.user, input.account_id);
        return res.json(await withTx((tx) => previewTransaction(tx, input, req.user, { amends_txn_id: original.id })));
      }
      await assertAccountInScope(req.db, req.user, input?.account_id);
      res.json(await withTx((tx) => previewTransaction(tx, input, req.user)));
    }));

    router.post('/transactions/batch', requireRole(...WRITE_ROLES), asyncHandler(async (req, res) => {
      const rows = req.body?.transactions;
      if (!Array.isArray(rows) || !rows.length) throw badRequest('Send { transactions: [...] }', [{ path: 'transactions', message: 'Required' }]);
      if (rows.length > MAX_BATCH_ROWS) throw badRequest(`Send at most ${MAX_BATCH_ROWS} transactions at a time`, [{ path: 'transactions', message: 'Too many rows' }]);
      const inputs = rows.map(inputOf);
      for (const id of new Set(inputs.map((i) => (i && typeof i === 'object' ? i.account_id : undefined)))) await assertAccountInScope(req.db, req.user, id);
      res.status(201).json({ rows: await withTx((tx) => postTransactions(tx, inputs, req.user)) });
    }));

    router.post('/transactions', requireRole(...WRITE_ROLES), asyncHandler(async (req, res) => {
      const input = inputOf(req.body);
      await assertAccountInScope(req.db, req.user, input?.account_id);
      res.status(201).json(await withTx((tx) => postTransaction(tx, input, req.user)));
    }));

    router.get('/transactions/:id', asyncHandler(async (req, res) => res.json(await loadInScope(req.db, req.user, req.params.id))));

    router.post('/transactions/:id/reverse', requireRole(...WRITE_ROLES), asyncHandler(async (req, res) => {
      const reason = reasonOf(req.body);
      const txn = await loadInScope(req.db, req.user, req.params.id);
      res.json(await withTx((tx) => reverseTransaction(tx, txn.id, req.user, reason)));
    }));

    router.put('/transactions/:id', requireRole(...WRITE_ROLES), asyncHandler(async (req, res) => {
      const reason = reasonOf(req.body, { fallback: 'Amended' });
      const txn = await loadInScope(req.db, req.user, req.params.id);
      // source, source_ref and batch_id are not in the input, so the replacement keeps the original's.
      const input = inputOf(req.body) ?? {};
      if (input.account_id) await assertAccountInScope(req.db, req.user, input.account_id);
      res.json(await withTx((tx) => amendTransaction(tx, txn.id, input, req.user, reason)));
    }));
  },
};
