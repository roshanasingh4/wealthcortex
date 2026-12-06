// Shared rules for the import screens: which lifecycle actions a user may take, how file
// headings match template fields, and the words used for statuses and consequences.
import { hasRole } from '../../lib/auth.jsx';

export const BATCH_STATUSES = ['validated', 'pending_approval', 'approved', 'posting', 'posted', 'rejected', 'failed', 'deleted'];

const STATUS_LABELS = {
  uploaded: 'Uploaded', validated: 'Validated', pending_approval: 'Awaiting approval', approved: 'Approved', posting: 'Posting',
  posted: 'Posted', rejected: 'Rejected', deleted: 'Deleted', failed: 'Failed',
};
export const statusLabel = (status) => STATUS_LABELS[status] || status;

/** '2.1 KB', '4.0 MB': a file's size in words. */
export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** The three steps of an import, as the Stepper shows them on the upload screens and on a batch under review. */
export const FLOW_STEPS = [
  { id: 'choose', label: 'Choose template and file' },
  { id: 'map', label: 'Map columns' },
  { id: 'review', label: 'Review and post' },
];

/** Lower-case letters and digits only, the same rule the server uses to compare headings. */
export const normalizeHeading = (value) => String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * The lifecycle actions open to this user for this batch, in the order they are shown:
 * validate, submit, approve, reject, post, reconcile, delete_posted, discard.
 */
export function batchActions(batch, user) {
  if (!batch || !user) return [];
  const canWrite = hasRole(user, 'admin', 'operations');
  const canCheck = hasRole(user, 'admin', 'checker');
  const own = batch.uploaded_by === user.id;
  const out = [];
  switch (batch.status) {
    case 'uploaded':
    case 'validated':
      if (!canWrite) break;
      out.push('validate');
      if (!batch.postable) out.push('reconcile');
      else if (batch.requires_approval) out.push('submit');
      else out.push('post');
      out.push('discard');
      break;
    case 'pending_approval':
      if (canCheck && !own) out.push('approve', 'reject');
      if (canWrite) out.push('discard');
      break;
    case 'approved':
      if (canWrite) out.push('post');
      if (canCheck && !own) out.push('reject');
      if (canWrite) out.push('discard');
      break;
    case 'failed':
      if (canWrite && batch.postable) out.push('post');
      if (canWrite) out.push('discard');
      break;
    case 'posted':
      if (canWrite) out.push('delete_posted');
      break;
    case 'rejected':
      if (canWrite) out.push('discard');
      break;
    default:
  }
  return out;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What posting or deleting does, in plain words, by what the template creates. */
export function consequence(action, batch) {
  const n = batch.valid_rows;
  const errors = batch.error_rows ? ` ${plural(batch.error_rows, 'row')} with errors ${batch.error_rows === 1 ? 'is' : 'are'} left out.` : '';
  const target = batch.template_target;
  if (action === 'submit') return `${plural(n, 'valid row')} will wait for a checker to approve. Rows cannot be corrected after this.${errors}`;
  if (action === 'approve') return `${plural(n, 'row')} can then be posted to the books. Check the file and the rows before you approve.`;
  if (action === 'reject') return 'Nothing has been posted. The batch is closed, and the file can be loaded again once it is corrected.';
  if (action === 'discard') return 'Nothing from this batch has been posted. It is removed from the list, and the same file can be loaded again.';
  if (action === 'post') {
    if (target === 'transaction') return `${plural(n, 'transaction')} will be posted to client accounts, changing their holdings and cash. A row whose reference is already in the books is skipped.${errors}`;
    if (target === 'price') return `${plural(n, 'price')} will be saved. A price that already exists for the same security, date and source is replaced.${errors}`;
    if (target === 'benchmark_value') return `${plural(n, 'benchmark value')} will be saved, replacing any value already stored for the same date.${errors}`;
    if (target === 'master') return `${plural(n, 'record')} will be created, or updated where the code already exists.${errors}`;
    if (target === 'corporate_action') return `${plural(n, 'corporate action')} will be created as drafts for review. Nothing is applied to accounts yet.${errors}`;
    if (target === 'deal') return `${plural(n, 'fill')} will be entered as deals on their blocks, allocated over the orders and posted to client accounts. A fill whose broker reference is already dealt on its block is skipped.${errors}`;
    return `${plural(n, 'row')} will be posted.${errors}`;
  }
  if (action === 'delete_posted') {
    const p = batch.posted_rows;
    if (target === 'transaction') return `Each of the ${plural(p, 'transaction')} this batch posted is reversed with a linked entry, so holdings and cash go back to what they were. If a later transaction depends on one of them, nothing is changed and you are told which rows are in the way.`;
    if (target === 'price' || target === 'benchmark_value') return `The ${plural(p, 'value')} this batch saved are removed, and any it replaced are put back. Valuations for those dates change.`;
    if (target === 'master') return `The ${plural(p, 'record')} this batch created are deleted and the ones it changed are put back. If any of them is already in use, nothing is changed and you are told which rows are in the way.`;
    if (target === 'deal') return `Each of the ${plural(p, 'deal')} this batch entered is cancelled: its transactions are reversed and the fills are taken off the orders and blocks, which can then be dealt again.`;
    return `Everything this batch posted (${plural(p, 'row')}) is undone.`;
  }
  return '';
}

export const ACTION_LABELS = {
  validate: 'Validate again', submit: 'Submit for approval', approve: 'Approve', reject: 'Reject', post: 'Post', reconcile: 'Start reconciliation',
  delete_posted: 'Delete posted data', discard: 'Discard batch',
};
