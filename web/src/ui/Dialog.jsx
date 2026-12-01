import { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';
import { Button } from './Button.jsx';
import { cx } from './cx.js';
import { trapTab } from './focus.js';
import './dialog.css';

/**
 * A modal built on <dialog>: focus is trapped (Tab wraps from the last control to the
 * first), Escape and a click outside close it, and focus goes back to whatever opened it.
 *
 * <Dialog open={open} onClose={() => setOpen(false)} title="Reverse transaction"
 *         footer={<><Button onClick={close}>Keep transaction</Button>
 *                   <Button variant="danger" onClick={reverse}>Reverse transaction</Button></>}>
 *   ...
 * </Dialog>
 *
 * size: 'sm' (400px) | 'md' (480px) | 'lg' (640px) | 'xl' (880px, for a table or a two-pane picker).
 * `description` is a quiet line under the title. `flush` removes the body padding (lists
 * and tables that run edge to edge). Children are mounted only while open. Focus starts
 * on the first control in the body; put `data-autofocus` on another element to start there.
 */
export function Dialog({ open, onClose, title, description, children, footer, size = 'md', dismissable = true, flush = false, className }) {
  const ref = useRef(null);
  const titleId = useId();

  useEffect(() => {
    const el = ref.current;
    if (!open || !el) return undefined;
    const opener = document.activeElement;
    if (!el.open) {
      if (typeof el.showModal === 'function') el.showModal();
      else el.setAttribute('open', '');
    }
    // Start in the content, not on the close button: a marked element first, then
    // the first control in the body, then the first footer button (the safe choice).
    const usable = ':is(input, select, textarea, button, a[href]):not(:disabled)';
    const target = el.querySelector('[data-autofocus]') || el.querySelector(`.wc-dialog__body ${usable}`) || el.querySelector(`.wc-dialog__foot ${usable}`);
    if (target) target.focus();
    return () => {
      // The dialog unmounts on close, so hand focus back to whatever opened it.
      if (opener && typeof opener.focus === 'function' && document.contains(opener)) opener.focus();
    };
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={ref}
      className={cx('wc-dialog', `wc-dialog--${size}`, className)}
      aria-labelledby={titleId}
      aria-describedby={description ? `${titleId}-desc` : undefined}
      aria-modal="true"
      onKeyDown={(e) => {
        // Keys from a popover or a menu inside the dialog are theirs.
        if (e.target instanceof Element && e.target.closest('[role="menu"], [role="listbox"]')) return;
        trapTab(e, ref.current);
      }}
      onCancel={(e) => {
        e.preventDefault();
        if (dismissable && onClose) onClose();
      }}
      onMouseDown={(e) => {
        if (e.target === ref.current && dismissable && onClose) onClose();
      }}
    >
      <div className="wc-dialog__frame">
        <header className="wc-dialog__head">
          <div className="wc-dialog__titles">
            <h2 id={titleId}>{title}</h2>
            {description ? (
              <p className="wc-dialog__desc" id={`${titleId}-desc`}>
                {description}
              </p>
            ) : null}
          </div>
          {dismissable ? (
            <button type="button" className="wc-dialog__close" onClick={onClose} aria-label="Close">
              <X size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>
          ) : null}
        </header>
        <div className={cx('wc-dialog__body', flush && 'wc-dialog__body--flush')}>{children}</div>
        {footer ? <footer className="wc-dialog__foot">{footer}</footer> : null}
      </div>
    </dialog>
  );
}

/**
 * Asks before something that is hard to undo.
 *
 * <ConfirmDialog open={asking} title="Delete broker Example Securities?"
 *                message="Accounts linked to it will lose the link. This cannot be undone."
 *                confirmLabel="Delete broker" cancelLabel="Keep broker" destructive
 *                busy={deleting} onConfirm={remove} onCancel={() => setAsking(false)} />
 *
 * Children render under the message (for example a reason field);
 * `confirmDisabled` holds the confirm button until they are filled in.
 * `destructive` makes the confirm button solid red: the message must state the consequence.
 */
export function ConfirmDialog({ open, title, message, confirmLabel = 'Confirm', cancelLabel = 'Cancel', destructive = false, busy = false, confirmDisabled = false, onConfirm, onCancel, children }) {
  return (
    <Dialog
      open={open}
      onClose={busy ? undefined : onCancel}
      dismissable={!busy}
      title={title}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button variant={destructive ? 'danger' : 'primary'} className={destructive ? 'wc-btn--danger-solid' : undefined} onClick={onConfirm} busy={busy} disabled={confirmDisabled}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {message ? <p className="wc-dialog__message">{message}</p> : null}
      {children}
    </Dialog>
  );
}
