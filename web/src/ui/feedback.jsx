import { errorMessage } from '../lib/api.js';
import { humanize } from '../lib/format.js';
import { Button } from './Button.jsx';
import './feedback.css';

/** <Spinner label="Loading holdings" />  The label is read by screen readers and shown beside the mark. */
export function Spinner({ label = 'Loading', size = 'md', hideLabel = false }) {
  return (
    <span className={`wc-spinner wc-spinner--${size}`} role="status">
      <span className="wc-spinner__mark" aria-hidden="true" />
      <span className={hideLabel ? 'visually-hidden' : 'wc-spinner__label'}>{label}</span>
    </span>
  );
}

/**
 * Says what is missing and what to do next.
 * <EmptyState title="No brokers yet" description="Add the brokers you trade through."
 *             action={<LinkButton to="/r/brokers/new" variant="primary">New broker</LinkButton>} />
 */
export function EmptyState({ title, description, action, compact = false }) {
  return (
    <div className={['wc-empty', compact && 'wc-empty--compact'].filter(Boolean).join(' ')}>
      <p className="wc-empty__title">{title}</p>
      {description ? <p className="wc-empty__text">{description}</p> : null}
      {action ? <div className="wc-empty__action">{action}</div> : null}
    </div>
  );
}

/**
 * Says what went wrong and offers the way out.
 * <ErrorState error={query.error} onRetry={query.refetch} />
 * `error` may be an ApiError, an Error or a string. `title` overrides the heading.
 */
export function ErrorState({ error, title = 'This could not be loaded', onRetry, compact = false }) {
  const message = typeof error === 'string' ? error : errorMessage(error);
  return (
    <div className={['wc-empty wc-empty--error', compact && 'wc-empty--compact'].filter(Boolean).join(' ')} role="alert">
      <p className="wc-empty__title">{title}</p>
      <p className="wc-empty__text">{message}</p>
      {onRetry ? (
        <div className="wc-empty__action">
          <Button onClick={() => onRetry()}>Try again</Button>
        </div>
      ) : null}
    </div>
  );
}

const TONES = {
  pending: 'pending',
  awaiting_approval: 'pending',
  pending_approval: 'pending',
  submitted: 'pending',
  approved: 'good',
  active: 'good',
  posted: 'good',
  completed: 'good',
  settled: 'good',
  matched: 'good',
  open: 'good',
  rejected: 'bad',
  error: 'bad',
  failed: 'bad',
  unmatched: 'bad',
  closed: 'neutral',
  reversed: 'neutral',
  inactive: 'neutral',
  suspended: 'neutral',
  cancelled: 'neutral',
  draft: 'neutral',
};

/**
 * <StatusBadge status={row.approval_status} />
 * Known statuses map to the palette: ochre for pending, green for approved / active /
 * posted, brick for rejected / error, grey for closed / reversed. Unknown statuses are
 * grey. `label` overrides the text; `tone` ('pending' | 'good' | 'bad' | 'neutral')
 * overrides the colour.
 */
export function StatusBadge({ status, label, tone }) {
  if (status === null || status === undefined || status === '') return null;
  const key = String(status).toLowerCase();
  const resolved = tone || TONES[key] || 'neutral';
  return (
    <span className={`wc-status wc-status--${resolved}`}>
      <span className="wc-status__mark" aria-hidden="true" />
      {label || humanize(key)}
    </span>
  );
}
