// Words and small rules shared by the feed screens.
import { hasRole } from '../../lib/auth.jsx';

export const GROUP_ORDER = ['Prices', 'Security master', 'Corporate actions', 'Registrar transactions'];

const RUN_STATUS = { preview: 'Waiting to be loaded', committed: 'Loaded', discarded: 'Discarded', failed: 'Failed' };
const BATCH_STATUS = {
  validated: 'Checked, not posted', pending_approval: 'Awaiting approval', approved: 'Approved, not posted yet', posting: 'Posting', posted: 'Posted',
  rejected: 'Rejected', deleted: 'Deleted', failed: 'Posting failed',
};

/** One label for where a run stands: its own status, or its batch's once it has one. */
export function runStatus(run) {
  if (!run) return { status: '', label: '' };
  if (run.status === 'committed' && run.batch_status) return { status: run.batch_status, label: BATCH_STATUS[run.batch_status] || run.batch_status };
  return { status: run.status === 'preview' ? 'pending' : run.status, label: RUN_STATUS[run.status] || run.status };
}

export const ITEM_TABS = [
  { id: 'unmatched', label: 'Not matched' },
  { id: 'new', label: 'Not in the master' },
  { id: 'error', label: 'Could not be read' },
  { id: 'skipped', label: 'Left out' },
  { id: 'ignored', label: 'Set aside' },
  { id: 'loaded', label: 'Chosen to add' },
];

/** Lines of the file behind each kind of outcome, from the run's item counts. */
export function countsByStatus(run) {
  const out = {};
  for (const c of run?.item_counts || []) out[c.status] = (out[c.status] || 0) + c.items;
  return out;
}

export const canWrite = (user) => hasRole(user, 'admin', 'operations');

export const plural = (n, one, many = `${one}s`) => `${Number(n).toLocaleString('en-IN')} ${Number(n) === 1 ? one : many}`;

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** What loading this run will do, in plain words. */
export function commitConsequence(run, rows) {
  const n = plural(rows, 'row');
  switch (run.kind) {
    case 'price':
    case 'derivative_price':
      return `${plural(rows, 'price')} will be saved straight away. A price already stored for the same security, date and source is replaced.`;
    case 'master':
      return `${plural(rows, 'security', 'securities')} will go to a checker for approval before anything is added or changed.`;
    case 'corporate_action':
      return `${plural(rows, 'corporate action')} will be created as drafts once a checker approves the file. Nothing is applied to accounts.`;
    case 'transaction':
      return `${plural(rows, 'transaction')} will wait for a checker. Once approved and posted they change holdings and cash; a transaction already in the books is skipped.`;
    default:
      return `${n} will be handed to Import data as a batch, where rows can be corrected and the batch approved, posted or reconciled.`;
  }
}

/** What happened after a commit, and what is left to do. */
export function afterCommit(run) {
  switch (run.batch_status) {
    case 'posted': return { tone: 'success', text: `${plural(run.batch_posted_rows ?? 0, 'row')} posted.${run.batch_skipped_rows ? ` ${plural(run.batch_skipped_rows, 'row')} already in the books ${run.batch_skipped_rows === 1 ? 'was' : 'were'} skipped.` : ''}` };
    case 'pending_approval': return { tone: 'info', text: `${plural(run.batch_valid_rows ?? 0, 'row')} waiting for a checker to approve. Someone other than you has to approve the batch; it is posted after that.` };
    case 'approved': return { tone: 'info', text: 'Approved. Post the batch to finish.' };
    case 'validated':
      return run.template_target === 'statement'
        ? { tone: 'info', text: `${plural(run.batch_valid_rows ?? 0, 'row')} ready to compare with the books. Start a reconciliation from the batch.` }
        : { tone: 'warning', text: `${plural(run.batch_error_rows ?? 0, 'row')} of the batch ${run.batch_error_rows === 1 ? 'needs' : 'need'} completing before it can be submitted. Open the batch to correct ${run.batch_error_rows === 1 ? 'it' : 'them'}.` };
    case 'failed': return { tone: 'error', text: 'Posting failed and nothing was saved. Open the batch to post it again.' };
    case 'deleted': return { tone: 'warning', text: 'The batch this file became has been deleted, so the file can be loaded again.' };
    case 'rejected': return { tone: 'warning', text: 'A checker rejected the batch. Nothing was posted; the file can be loaded again.' };
    default: return { tone: 'info', text: 'Handed to Import data.' };
  }
}
