import { forwardRef } from 'react';
import { Link } from 'react-router-dom';
import { cx } from './cx.js';
import { Tooltip } from './overlay.jsx';
import './button.css';

// 'quiet' is the old name for 'ghost'. Both are accepted; both render the ghost style.
const VARIANT = { quiet: 'ghost' };

function classes(variant, size, busy, iconOnly, className) {
  const v = VARIANT[variant] || variant;
  return cx('wc-btn', `wc-btn--${v}`, variant === 'quiet' && 'wc-btn--quiet', size === 'sm' && 'wc-btn--sm', size === 'xs' && 'wc-btn--xs', iconOnly && 'wc-btn--icon', busy && 'is-busy', className);
}

function Glyph({ icon: Icon, size }) {
  if (!Icon) return null;
  return <Icon className="wc-btn__icon" size={size === 'sm' ? 14 : 16} strokeWidth={1.75} aria-hidden="true" />;
}

/**
 * <Button variant="primary" onClick={save} busy={saving}>Save broker</Button>
 * <Button icon={Download} onClick={exportCsv}>Export</Button>
 *
 * variant: 'primary' (one per view) | 'secondary' (default) | 'ghost' | 'danger' | 'danger-solid'
 *          ('quiet' is the old name for 'ghost' and still works)
 * size: 'md' (32px) | 'sm' (28px). `icon` is a lucide icon component shown before the label.
 * `busy` disables the button and shows a spinner. type defaults to "button".
 * `disabledReason` is for an action this user may not take (see lib/permissions.js): the
 * button looks disabled and does nothing, but it can still be focused and hovered, and says
 * why in a tooltip. <Button disabledReason={permission.reason} onClick={run}>Run day</Button>
 */
export const Button = forwardRef(function Button({ variant = 'secondary', size = 'md', busy = false, disabled = false, disabledReason, type = 'button', icon, iconRight, className, children, onClick, ...rest }, ref) {
  if (disabledReason) {
    return (
      <Tooltip content={disabledReason}>
        <button ref={ref} type="button" className={classes(variant, size, false, false, className)} aria-disabled="true" aria-description={disabledReason} {...rest} onClick={(event) => event.preventDefault()}>
          <Glyph icon={icon} size={size} />
          {children}
          <Glyph icon={iconRight} size={size} />
        </button>
      </Tooltip>
    );
  }
  return (
    <button ref={ref} type={type} className={classes(variant, size, busy, false, className)} disabled={disabled || busy} aria-busy={busy || undefined} onClick={onClick} {...rest}>
      {busy ? <span className="wc-btn__spinner" aria-hidden="true" /> : <Glyph icon={icon} size={size} />}
      {children}
      <Glyph icon={iconRight} size={size} />
    </button>
  );
});

/** A router link that looks like a button: <LinkButton to="/r/brokers/new" variant="primary" icon={Plus}>New broker</LinkButton> */
export const LinkButton = forwardRef(function LinkButton({ variant = 'secondary', size = 'md', icon, iconRight, className, children, ...rest }, ref) {
  return (
    <Link ref={ref} className={classes(variant, size, false, false, className)} {...rest}>
      <Glyph icon={icon} size={size} />
      {children}
      <Glyph icon={iconRight} size={size} />
    </Link>
  );
});

/**
 * A square, icon-only button. `label` is required: it is the accessible name and the tooltip.
 * <IconButton icon={Trash2} label="Delete broker" onClick={ask} />
 * <IconButton icon={Bell} label="Alerts" to="/alerts" />      renders a link
 * variant defaults to 'ghost'. `tooltip={false}` keeps the name but hides the tooltip.
 * `busy` swaps the icon for a spinner and disables the button. `disabledReason` as on Button.
 * size: 'md' (32px) | 'sm' (28px) | 'xs' (20px, for tree chevrons and other marks inside a
 * row; its click target is still 28px).
 */
export const IconButton = forwardRef(function IconButton({ icon: Icon, label, variant = 'ghost', size = 'md', tooltip = true, tooltipSide = 'bottom', shortcut, to, type = 'button', busy = false, disabled = false, disabledReason, className, children, ...rest }, ref) {
  if (disabledReason) {
    // Not allowed for this user: focusable, inert, and the tooltip gives the reason after the name.
    return (
      <Tooltip content={`${label}: ${disabledReason}`} side={tooltipSide}>
        <button ref={ref} type="button" className={classes(variant, size, false, true, className)} aria-label={label} aria-disabled="true" aria-description={disabledReason} {...rest} onClick={(event) => event.preventDefault()}>
          {Icon ? <Icon size={size === 'xs' ? 12 : size === 'sm' ? 14 : 16} strokeWidth={size === 'xs' ? 2 : 1.75} aria-hidden="true" /> : null}
          {children}
        </button>
      </Tooltip>
    );
  }
  const content = (
    <>
      {busy ? <span className="wc-btn__spinner" aria-hidden="true" /> : Icon ? <Icon size={size === 'xs' ? 12 : size === 'sm' ? 14 : 16} strokeWidth={size === 'xs' ? 2 : 1.75} aria-hidden="true" /> : null}
      {children}
    </>
  );
  const cls = classes(variant, size, busy, true, className);
  const node = to ? (
    <Link ref={ref} to={to} className={cls} aria-label={label} {...rest}>
      {content}
    </Link>
  ) : (
    <button ref={ref} type={type} className={cls} aria-label={label} disabled={disabled || busy} aria-busy={busy || undefined} {...rest}>
      {content}
    </button>
  );
  if (!tooltip) return node;
  return (
    <Tooltip content={label} side={tooltipSide} shortcut={shortcut}>
      {node}
    </Tooltip>
  );
});
