import { useEffect, useId, useRef } from 'react';
import { Button } from './Button.jsx';
import './dialog.css';

/**
 * A modal built on <dialog>: focus is trapped, Escape and a click outside close it.
 *
 * <Dialog open={open} onClose={() => setOpen(false)} title="Reverse transaction"
 *         footer={<><Button onClick={close}>Keep transaction</Button>
 *                   <Button variant="danger" onClick={reverse}>Reverse transaction</Button></>}>
 *   ...
 * </Dialog>
 *
 * size: 'sm' | 'md' | 'lg'. Children are mounted only while open. Focus starts on the
 * first control in the body; put `data-autofocus` on another element to start there.
 */
export function Dialog({ open, onClose, title, children, footer, size = 'md', dismissable = true }) {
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
      className={`wc-dialog wc-dialog--${size}`}
      aria-labelledby={titleId}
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
          <h2 id={titleId}>{title}</h2>
          {dismissable ? (
            <button type="button" className="wc-dialog__close" onClick={onClose} aria-label="Close">
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M1 1l10 10M11 1L1 11" stroke="currentColor" strokeWidth="1.5" fill="none" />
              </svg>
            </button>
          ) : null}
        </header>
        <div className="wc-dialog__body">{children}</div>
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
          <Button onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button variant={destructive ? 'danger' : 'primary'} onClick={onConfirm} busy={busy} disabled={confirmDisabled}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {message ? <p>{message}</p> : null}
      {children}
    </Dialog>
  );
}
