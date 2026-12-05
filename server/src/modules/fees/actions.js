// The fee actions that need a second approver (lib/secondApproval.js): a credit note against a posted invoice,
// and cancelling a posted fee run. One user asks with a reason; a different checker or administrator approves, and
// the service function runs inside the approval's transaction.
import { many, one } from '../../db.js';
import { notFound, rule } from '../../http.js';
import { formatInr } from '../../lib/money.js';
import { registerActionKind } from '../../lib/secondApproval.js';
import { assertPostedRunCancellable, cancelFeeRun, checkCreditNote, getFeeRun, issueCreditNote } from './service.js';

export const CREDIT_NOTE = 'fee_credit_note';
export const RUN_CANCEL = 'fee_run_cancel';

const invoiceRow = (db, id) => one(db, 'select i.*, a.code as account_code from invoice i join account a on a.id = i.account_id where i.id = $1', [id]);

export function registerFeeActions() {
  registerActionKind({
    kind: CREDIT_NOTE,
    label: 'Fee credit note',
    targetTable: 'invoice',
    async target(db, id) {
      const invoice = await invoiceRow(db, id);
      if (!invoice) throw notFound('Invoice');
      return { label: `Invoice ${invoice.number} (${invoice.account_code})`, accountIds: [invoice.account_id], what: 'Invoice', path: `/fees/invoices?invoice=${invoice.id}` };
    },
    async check(db, { targetId, payload, reason }) {
      const invoice = await invoiceRow(db, targetId);
      const { credit, tax } = checkCreditNote(invoice, { amount: payload.amount, reason, date: payload.date });
      return {
        payload: { amount: credit.toFixed(2), ...(payload.date ? { date: payload.date } : {}) },
        summary: `Credit ${formatInr(credit)} of fees and ${formatInr(tax)} of tax back to the account`,
      };
    },
    execute: (tx, request, user) => issueCreditNote(tx, request.target_id, { amount: request.payload.amount, date: request.payload.date, reason: request.reason }, user),
  });

  registerActionKind({
    kind: RUN_CANCEL,
    label: 'Cancel a posted fee run',
    targetTable: 'fee_run',
    async target(db, id) {
      const run = await one(db, 'select id, period_from, period_to from fee_run where id = $1', [id]);
      if (!run) throw notFound('Fee run');
      const accounts = await many(db, 'select distinct account_id from invoice where fee_run_id = $1', [id]);
      return { label: `Fee run ${run.id} (${run.period_from} to ${run.period_to})`, accountIds: accounts.map((r) => r.account_id), what: 'Fee run', path: `/fees/runs/${run.id}` };
    },
    async check(db, { targetId }) {
      const run = await getFeeRun(db, targetId);
      if (run.status !== 'posted') throw rule(`This run is ${run.status}; only a posted run needs a second approver to cancel`);
      await assertPostedRunCancellable(db, run);
      const posted = run.invoices.filter((i) => i.status === 'posted');
      return { payload: {}, summary: `Reverse ${posted.length} posted invoice${posted.length === 1 ? '' : 's'}, ${formatInr(run.total)} in all` };
    },
    execute: (tx, request, user) => cancelFeeRun(tx, request.target_id, { reason: request.reason }, user),
  });
}
