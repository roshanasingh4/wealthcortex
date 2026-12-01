import { Link } from 'react-router-dom';
import './button.css';

function classes(variant, size, busy, className) {
  return ['wc-btn', `wc-btn--${variant}`, size === 'sm' && 'wc-btn--sm', busy && 'is-busy', className]
    .filter(Boolean)
    .join(' ');
}

/**
 * <Button variant="primary" onClick={save} busy={saving}>Save broker</Button>
 *
 * variant: 'primary' (one per view) | 'secondary' (default) | 'quiet' | 'danger'
 * size: 'md' | 'sm'. `busy` disables the button and shows progress.
 * type defaults to "button"; pass type="submit" inside a form.
 */
export function Button({ variant = 'secondary', size = 'md', busy = false, disabled = false, type = 'button', className, children, ...rest }) {
  return (
    <button type={type} className={classes(variant, size, busy, className)} disabled={disabled || busy} aria-busy={busy || undefined} {...rest}>
      {children}
    </button>
  );
}

/** A router link that looks like a button: <LinkButton to="/r/brokers/new" variant="primary">New broker</LinkButton> */
export function LinkButton({ variant = 'secondary', size = 'md', className, children, ...rest }) {
  return (
    <Link className={classes(variant, size, false, className)} {...rest}>
      {children}
    </Link>
  );
}
