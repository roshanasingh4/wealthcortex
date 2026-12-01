// Transaction entry, search, reversal and amendment. All accounting lives in service.js / engine.js.

import { requireRole } from '../../auth.js';
import { withTx } from '../../db.js';
import { asyncHandler, badRequest, forbidden, notFound } from '../../http.js';
import { accountsFromRequest, resolveAccounts } from '../../lib/coverage.js';
import { isDate } from '../../lib/dates.js';
import {
  amendTransaction, getTransaction, listTransactions, listTxnTypes, postTransaction, postTransactions, previewTransaction, reverseTransaction,
} from './service.js';

export * from './service.js';

const WRITE_ROLES = ['admin', 'operations'];

/** The user must be allowed to see the account they are writing to. */
async function assertAccountInScope(db, user, accountId) {
  const id = Number(accountId);
  if (!Number.isInteger(id) || id <= 0) return; // the service reports the missing or malformed id
  const exists = (await db.query('select 1 from account where id = $1', [id])).rowCount;
  if (exists && !(await resolveAccounts(db, user, 'account', id)).length) throw forbidden('This account is outside your coverage');
}

async function loadInScope(db, user, id) {
  const txnId = Number(id);
  if (!Number.isInteger(txnId) || txnId <= 0) throw notFound('Transaction');
  const txn = await getTransaction(db, txnId);
  if (!txn || !(await resolveAccounts(db, user, 'account', txn.account_id)).length) throw notFound('Transaction');
  return txn;
}

export default {
  name: 'transactions',
  register(router) {
    router.get('/txn-types', asyncHandler(async (req, res) => res.json(await listTxnTypes(req.db))));

    router.get('/transactions', asyncHandler(async (req, res) => {
      const q = req.query;
      for (const k of ['from', 'to']) if (q[k] && !isDate(q[k])) throw badRequest('Dates must be YYYY-MM-DD', [{ path: k, message: 'Not a date' }]);
      const accountIds = await accountsFromRequest(req.db, req);
      res.json(await listTransactions(req.db, accountIds, q));
    }));

    router.post('/transactions/preview', requireRole(...WRITE_ROLES), asyncHandler(async (req, res) => {
      // { ...input, amends_txn_id } previews an amendment: computed as if that transaction were reversed first.
      const { amends_txn_id: amendsTxnId, reason, ...input } = req.body || {};
      if (amendsTxnId !== undefined && amendsTxnId !== null && amendsTxnId !== '') {
        const original = await loadInScope(req.db, req.user, amendsTxnId);
        if (input.account_id) await assertAccountInScope(req.db, req.user, input.account_id);
        return res.json(await withTx((tx) => previewTransaction(tx, input, req.user, { amends_txn_id: original.id })));
      }
      await assertAccountInScope(req.db, req.user, input.account_id);
      res.json(await withTx((tx) => previewTransaction(tx, input, req.user)));
    }));

    router.post('/transactions/batch', requireRole(...WRITE_ROLES), asyncHandler(async (req, res) => {
      const inputs = req.body?.transactions;
      if (!Array.isArray(inputs) || !inputs.length) throw badRequest('Send { transactions: [...] }', [{ path: 'transactions', message: 'Required' }]);
      for (const id of new Set(inputs.map((i) => i?.account_id))) await assertAccountInScope(req.db, req.user, id);
      res.status(201).json({ rows: await withTx((tx) => postTransactions(tx, inputs, req.user)) });
    }));

    router.post('/transactions', requireRole(...WRITE_ROLES), asyncHandler(async (req, res) => {
      await assertAccountInScope(req.db, req.user, req.body?.account_id);
      res.status(201).json(await withTx((tx) => postTransaction(tx, req.body, req.user)));
    }));

    router.get('/transactions/:id', asyncHandler(async (req, res) => res.json(await loadInScope(req.db, req.user, req.params.id))));

    router.post('/transactions/:id/reverse', requireRole(...WRITE_ROLES), asyncHandler(async (req, res) => {
      const txn = await loadInScope(req.db, req.user, req.params.id);
      res.json(await withTx((tx) => reverseTransaction(tx, txn.id, req.user, req.body?.reason)));
    }));

    router.put('/transactions/:id', requireRole(...WRITE_ROLES), asyncHandler(async (req, res) => {
      const txn = await loadInScope(req.db, req.user, req.params.id);
      const { reason, ...input } = req.body || {};
      if (input.account_id) await assertAccountInScope(req.db, req.user, input.account_id);
      res.json(await withTx((tx) => amendTransaction(tx, txn.id, input, req.user, reason || 'Amended')));
    }));
  },
};
