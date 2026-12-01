import { CircleAlert, CircleCheck, Inbox, Info, LockKeyhole, RotateCw, TriangleAlert, X } from 'lucide-react';
import { errorMessage } from '../lib/api.js';
import { formatPct, humanize } from '../lib/format.js';
import { Button } from './Button.jsx';
import { Tooltip } from './overlay.jsx';
import { cx } from './cx.js';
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
 * Says what is missing and what to do next: an icon, a title, one sentence, one action.
 * <EmptyState icon={Landmark} title="No brokers yet" description="Add the brokers you trade through."
 *             action={<LinkButton to="/r/brokers/new" variant="primary">New broker</LinkButton>} />
 * `icon` is a lucide icon component (default: an inbox). `compact` is for tables and cards.
 */
export function EmptyState({ icon: Icon = Inbox, title, description, action, compact = false, className }) {
  return (
    <div className={cx('wc-empty', compact && 'wc-empty--compact', className)}>
      {Icon ? <Icon className="wc-empty__icon" size={compact ? 24 : 32} strokeWidth={1.25} aria-hidden="true" /> : null}
      <p className="wc-empty__title">{title}</p>
      {description ? <p className="wc-empty__text">{description}</p> : null}
      {action ? <div className="wc-empty__action">{action}</div> : null}
    </div>
  );
}

/**
 * The designed answer to "the server says no" (403): a lock, one plain title, and why.
 * <NoAccess reason={permission.reason} />                 a page or a tab the user may not open
 * <NoAccess title="You do not have access to the audit log" reason="…" action={<LinkButton to="/">Go to home</LinkButton>} />
 * It is not an error: nothing failed and trying again will not help, so there is no retry.
 * ErrorState draws this by itself for a 403, so a table or a page that passes its query
 * error along needs no special case.
 */
export function NoAccess({ title = 'You do not have access to this', reason, action, compact = false, className }) {
  const why = reason ? (/[.!?]$/.test(reason) ? reason : `${reason}.`) : 'Your role does not allow it.';
  return (
    <div className={cx('wc-empty wc-empty--noaccess', compact && 'wc-empty--compact', className)} role="status">
      <LockKeyhole className="wc-empty__icon" size={compact ? 24 : 32} strokeWidth={1.25} aria-hidden="true" />
      <p className="wc-empty__title">{title}</p>
      <p className="wc-empty__text">
        {why}
        {/administrator/i.test(why) ? '' : ' Ask an administrator if you need it.'}
      </p>
      {action ? <div className="wc-empty__action">{action}</div> : null}
    </div>
  );
}

/**
 * Says what went wrong and offers the way out.
 * <ErrorState error={query.error} onRetry={query.refetch} />
 * `error` may be an ApiError, an Error or a string. `title` overrides the heading.
 * A 403 is not a failure: it is drawn as <NoAccess> with the server's reason and no retry.
 * A 404 gets no retry either: the record is gone, and asking again will not bring it back.
 */
export function ErrorState({ error, title = 'This could not be loaded', onRetry, compact = false, className }) {
  if (error && typeof error === 'object' && error.status === 403) {
    return <NoAccess reason={errorMessage(error)} compact={compact} className={className} />;
  }
  const message = typeof error === 'string' ? error : errorMessage(error);
  if (error && typeof error === 'object' && error.status === 404) onRetry = undefined;
  return (
    <div className={cx('wc-empty wc-empty--error', compact && 'wc-empty--compact', className)} role="alert">
      <CircleAlert className="wc-empty__icon" size={compact ? 24 : 32} strokeWidth={1.25} aria-hidden="true" />
      <p className="wc-empty__title">{title}</p>
      <p className="wc-empty__text">{message}</p>
      {onRetry ? (
        <div className="wc-empty__action">
          <Button icon={RotateCw} onClick={() => onRetry()}>
            Try again
          </Button>
        </div>
      ) : null}
    </div>
  );
}

// Status → tone. The mapping is the one in docs/design.md; add a status here rather
// than passing `tone` at every call site.
export const STATUS_TONES = {
  // positive: finished and good
  active: 'positive',
  approved: 'positive',
  posted: 'positive',
  done: 'positive',
  published: 'positive',
  completed: 'positive',
  complete: 'positive',
  settled: 'positive',
  matched: 'positive',
  applied: 'positive',
  paid: 'positive',
  filled: 'positive',
  resolved: 'positive',
  success: 'positive',
  open: 'positive',
  allotted: 'positive',
  filed: 'positive',
  valid: 'positive',
  orders_created: 'positive',
  // warning: waiting on someone
  pending: 'warning',
  draft: 'warning',
  awaiting: 'warning',
  awaiting_approval: 'warning',
  pending_approval: 'warning',
  submitted: 'warning',
  part_filled: 'warning',
  partially_filled: 'warning',
  partial: 'warning',
  paused: 'warning',
  due: 'warning',
  // Announced or keyed in, with the next step still to come: a distribution declared but not
  // paid, a deal entered but not allocated, a file uploaded but not checked.
  declared: 'warning',
  entered: 'warning',
  uploaded: 'warning',
  not_started: 'warning',
  // negative: went wrong
  rejected: 'negative',
  failed: 'negative',
  error: 'negative',
  overdue: 'negative',
  unmatched: 'negative',
  breached: 'negative',
  locked: 'negative',
  // Stopped by a check and waiting for someone to clear it (an order that failed its checks).
  blocked: 'negative',
  expired: 'negative',
  // neutral: over, with no judgement
  closed: 'neutral',
  cancelled: 'neutral',
  canceled: 'neutral',
  reversed: 'neutral',
  superseded: 'neutral',
  skipped: 'neutral',
  inactive: 'neutral',
  suspended: 'neutral',
  archived: 'neutral',
  deleted: 'neutral',
  discarded: 'neutral',
  explained: 'neutral',
  // info: in motion
  running: 'info',
  sent: 'info',
  verified: 'info',
  queued: 'info',
  processing: 'info',
  in_progress: 'info',
  validated: 'info',
  acknowledged: 'info',
  // Part of the way through a flow that is moving by itself or is in someone's hands.
  allocated: 'info',
  reviewed: 'info',
  posting: 'info',
};

// The first version's tone names, still accepted, and the class each tone used to carry.
const OLD_TONES = { pending: 'warning', good: 'positive', bad: 'negative' };
const LEGACY_CLASS = { warning: 'pending', positive: 'good', negative: 'bad', neutral: 'neutral', info: 'info', accent: 'accent' };

/** The tone a status maps to: 'positive' | 'warning' | 'negative' | 'neutral' | 'info'. */
export function statusTone(status) {
  if (status === null || status === undefined) return 'neutral';
  return STATUS_TONES[String(status).toLowerCase().replace(/[\s-]+/g, '_')] || 'neutral';
}

/**
 * A pill with a tone and an optional leading dot or icon.
 * <Badge tone="info">Beta</Badge>   <Badge tone="positive" dot>Live</Badge>   <Badge icon={Lock}>Read only</Badge>
 * tone: 'neutral' (default) | 'positive' | 'warning' | 'negative' | 'info' | 'accent'
 * variant: 'subtle' (default, tinted) | 'outline'
 * tooltip: a sentence shown on hover and keyboard focus (the badge then takes focus);
 * `title` also works for a plain browser tooltip.
 */
export function Badge({ tone = 'neutral', dot = false, icon: Icon, variant = 'subtle', tooltip, className, children, ...rest }) {
  const resolved = OLD_TONES[tone] || tone;
  if (tooltip) {
    return (
      <Tooltip content={tooltip}>
        <Badge tone={tone} dot={dot} icon={Icon} variant={variant} className={className} tabIndex={0} {...rest}>
          {children}
        </Badge>
      </Tooltip>
    );
  }
  return (
    <span className={cx('wc-badge', `wc-badge--${resolved}`, variant === 'outline' && 'wc-badge--outline', className)} {...rest}>
      {dot ? <span className="wc-badge__dot" aria-hidden="true" /> : null}
      {Icon ? <Icon size={12} strokeWidth={2} aria-hidden="true" /> : null}
      {children}
    </span>
  );
}

/**
 * <StatusBadge status={row.approval_status} />
 * A pill with a dot. Known statuses map to a tone (see TONES above and docs/design.md):
 * active / approved / posted / done → positive, pending / draft / awaiting → warning,
 * rejected / failed / overdue → negative, closed / cancelled / reversed → neutral,
 * running / sent / verified → info. Unknown statuses are neutral.
 * `label` overrides the text. `tone` overrides the colour wherever the same word means
 * something else ("open" is good for an account and a warning for an alert:
 * <StatusBadge status="open" tone="warning" />).
 * `tooltip` explains the status on hover and keyboard focus; `title` gives a plain browser tooltip.
 */
export function StatusBadge({ status, label, tone, tooltip, title, className }) {
  if (status === null || status === undefined || status === '') return null;
  const key = String(status).toLowerCase();
  const resolved = OLD_TONES[tone] || tone || statusTone(key);
  const badge = (
    <span className={cx('wc-badge wc-status', `wc-badge--${resolved}`, `wc-status--${LEGACY_CLASS[resolved] || resolved}`, className)} title={title} tabIndex={tooltip ? 0 : undefined}>
      <span className="wc-badge__dot wc-status__mark" aria-hidden="true" />
      {label || humanize(key)}
    </span>
  );
  return tooltip ? <Tooltip content={tooltip}>{badge}</Tooltip> : badge;
}

/**
 * A placeholder block the size of the content that is loading.
 * <Skeleton width={120} height={20} />   <Skeleton width="60%" />   <Skeleton circle width={28} />
 */
export function Skeleton({ width, height = 14, circle = false, radius, className, style }) {
  const size = (v) => (typeof v === 'number' ? `${v}px` : v);
  return <span className={cx('wc-skeleton', className)} aria-hidden="true" style={{ width: size(width), height: size(circle ? width : height), borderRadius: circle ? '50%' : radius, ...style }} />;
}

/** Lines of placeholder text; the last line is shorter. <SkeletonText lines={3} /> */
export function SkeletonText({ lines = 3, className }) {
  return (
    <span className={cx('wc-skeleton-text', className)} aria-hidden="true">
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton key={i} width={i === lines - 1 && lines > 1 ? '60%' : '100%'} height={12} />
      ))}
    </span>
  );
}

const WIDTHS = ['72%', '48%', '60%', '36%', '54%', '66%', '42%'];

/**
 * A framed placeholder for a table that has not loaded: <SkeletonTable rows={8} columns={5} />
 * DataTable shows its own skeleton rows while `loading`; use this when the columns are not known yet.
 */
export function SkeletonTable({ rows = 6, columns = 4, label = 'Loading', className }) {
  return (
    <div className={cx('wc-skeleton-table', className)} role="status">
      <span className="visually-hidden">{label}</span>
      <div className="wc-skeleton-table__row wc-skeleton-table__row--head" style={{ '--cols': columns }}>
        {Array.from({ length: columns }, (_, c) => (
          <Skeleton key={c} width="40%" height={10} />
        ))}
      </div>
      {Array.from({ length: rows }, (_, r) => (
        <div key={r} className="wc-skeleton-table__row" style={{ '--cols': columns }}>
          {Array.from({ length: columns }, (_, c) => (
            <Skeleton key={c} width={WIDTHS[(r + c * 3) % WIDTHS.length]} height={12} />
          ))}
        </div>
      ))}
    </div>
  );
}

function hash(text) {
  let h = 0;
  for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) >>> 0;
  return h;
}

/** 'Northfield Capital Advisors' → 'NC', 'admin' → 'A' */
export function initials(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  if (words.length === 1) return words[0].slice(0, 1).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

/**
 * Initials on a tinted tile; the colour is derived from the name, so it is stable.
 * <Avatar name="Asha Menon" />   <Avatar name={firm.name} size={24} square />
 * size in px (default 24). `square` gives the rounded-square tile used for firms and accounts.
 */
export function Avatar({ name, size = 24, square = false, className, title }) {
  const text = String(name || '');
  return (
    <span
      className={cx('wc-avatar', `wc-avatar--${hash(text) % 7}`, square && 'wc-avatar--square', className)}
      style={{ width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.42)) }}
      title={title}
      aria-hidden="true"
    >
      {initials(text)}
    </span>
  );
}

/** A key hint: <Kbd>⌘K</Kbd>   <Kbd>/</Kbd> */
export function Kbd({ children, className, ...rest }) {
  return (
    <kbd className={cx('wc-kbd', className)} {...rest}>
      {children}
    </kbd>
  );
}

/**
 * Several banners one under another, 8px apart, with the usual space under the last.
 * It renders nothing when it has no banners, so `{cond ? <Banner /> : null}` children are fine.
 * <BannerStack wide>{approval.notices}{error ? <Banner tone="error">…</Banner> : null}</BannerStack>
 */
export function BannerStack({ children, wide = false, className }) {
  return <div className={cx('wc-bannerstack', wide && 'wc-bannerstack--wide', className)}>{children}</div>;
}

const BANNER_ICONS = { info: Info, warning: TriangleAlert, error: CircleAlert, success: CircleCheck, neutral: Info };

/**
 * An inline message strip at the top of a page, card or dialog.
 * <Banner tone="warning" title="Pending approval" actions={<Button size="sm">Approve</Button>}>
 *   This distributor is not used in processing until a checker approves it.
 * </Banner>
 * tone: 'info' (default) | 'warning' | 'error' | 'success' | 'neutral'.
 * `onDismiss` adds a close button. Errors are announced (role="alert").
 * A banner is no wider than the form column (960px); `wide` lets it span a full-width page.
 * Several in a row: put them in a <BannerStack> (or any flex column with a gap).
 */
export function Banner({ tone = 'info', title, children, actions, icon, onDismiss, wide = false, className, role, ...rest }) {
  const Icon = icon || BANNER_ICONS[tone] || Info;
  return (
    <div className={cx('wc-banner', `wc-banner--${tone}`, wide && 'wc-banner--wide', className)} role={role || (tone === 'error' ? 'alert' : 'note')} {...rest}>
      <Icon className="wc-banner__icon" size={16} strokeWidth={1.75} aria-hidden="true" />
      <div className="wc-banner__body">
        {title ? <strong className="wc-banner__title">{title}</strong> : null}
        {children ? <div className="wc-banner__text">{children}</div> : null}
      </div>
      {actions ? <div className="wc-banner__actions">{actions}</div> : null}
      {onDismiss ? (
        <button type="button" className="wc-banner__close" onClick={onDismiss} aria-label="Dismiss">
          <X size={14} strokeWidth={1.75} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

/**
 * <ProgressBar value={7} max={12} label="Steps complete" showValue />
 * tone: 'accent' (default) | 'positive' | 'warning' | 'negative' | 'neutral'. size: 'md' | 'sm'.
 * `hideLabel` draws the bare bar (in a table cell, under a metric): the label is still its
 * accessible name. `aria-label` names a bar that has no label to show at all, or whose
 * label is a node: <ProgressBar value={w} aria-label={`${name}: ${w}% of the portfolio`} />.
 */
export function ProgressBar({ value = 0, max = 100, label, showValue = false, hideLabel = false, tone = 'accent', size = 'md', className, 'aria-label': ariaLabel }) {
  const total = Number(max) || 0;
  const ratio = total > 0 ? Math.max(0, Math.min(1, Number(value) / total)) : 0;
  const pct = Math.round(ratio * 100);
  return (
    <div className={cx('wc-progress', `wc-progress--${tone}`, size === 'sm' && 'wc-progress--sm', className)}>
      {(label && !hideLabel) || showValue ? (
        <div className="wc-progress__head">
          {label && !hideLabel ? <span className="wc-progress__label">{label}</span> : null}
          {showValue ? <span className="wc-progress__value">{pct}%</span> : null}
        </div>
      ) : null}
      <div className="wc-progress__track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={ariaLabel || (typeof label === 'string' ? label : undefined)}>
        <span className="wc-progress__fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** The colour of the n-th data series, as a CSS value: seriesColor(0) → 'var(--chart-1)'. Cycles after seven. */
export function seriesColor(index) {
  const n = (index % 7) + 1;
  return index < 7 ? `var(--chart-${n})` : `color-mix(in srgb, var(--chart-${n}) 50%, var(--surface))`;
}

/** A small square of a series colour for legends: <Swatch color={seriesColor(0)} /> */
export function Swatch({ color, className }) {
  return <span className={cx('wc-swatch', className)} style={{ background: color }} aria-hidden="true" />;
}

/**
 * One horizontal bar split into parts, for allocations and breakdowns.
 *
 * <StackedBar label="Allocation" legend
 *   segments={[{ key: 'EQ', label: 'Equity', value: '62.5' }, { key: 'FI', label: 'Fixed income', value: '30' }, { key: 'CASH', label: 'Cash', value: '7.5' }]} />
 *
 * `value` is the part's size (a number or a decimal string; only its proportion is used).
 * `display` on a segment overrides the figure shown in the legend and the tooltip
 * (default: the share as a percentage). `color` overrides the series colour.
 * `legend` adds a wrapping legend underneath; leave it off to draw your own table and
 * use `seriesColor(i)` for the swatches.
 */
export function StackedBar({ segments = [], label, legend = false, height = 8, className }) {
  const parts = segments.map((s, i) => ({ ...s, n: Math.max(0, Number(s.value) || 0), color: s.color || seriesColor(i), index: i }));
  const total = parts.reduce((sum, p) => sum + p.n, 0);
  const share = (p) => (total > 0 ? (p.n / total) * 100 : 0);
  const shown = (p) => p.display ?? formatPct(share(p).toFixed(2));
  const drawable = parts.filter((p) => p.n > 0);
  const name = `${label ? `${label}: ` : ''}${drawable.map((p) => `${p.label} ${shown(p)}`).join(', ')}`;
  return (
    <div className={cx('wc-stacked', className)}>
      <div className="wc-stacked__bar" role="img" aria-label={name} style={{ height }}>
        {drawable.map((p) => (
          <span key={p.key ?? p.label} className="wc-stacked__part" style={{ flexGrow: p.n, background: p.color }} title={`${p.label} ${shown(p)}`} />
        ))}
      </div>
      {legend ? (
        <ul className="wc-stacked__legend">
          {parts.map((p) => (
            <li key={p.key ?? p.label}>
              <span className="wc-swatch" style={{ background: p.color }} aria-hidden="true" />
              <span className="wc-stacked__name">{p.label}</span>
              <span className="wc-stacked__value">{shown(p)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
