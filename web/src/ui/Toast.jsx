import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CircleAlert, CircleCheck, Info, X } from 'lucide-react';
import './toast.css';

const ToastContext = createContext(null);
const ICONS = { success: CircleCheck, error: CircleAlert, info: Info };

/**
 * Wrap the app once (App.jsx already does). Then, anywhere:
 *
 *   const toast = useToast();
 *   toast.success('Broker saved');
 *   toast.error('Could not save the broker. Check the highlighted fields.');
 *   toast.info('Report queued', { description: 'It will appear under Generated reports.' });
 *
 * Toasts always sit above everything, dialogs included, and stay clickable there: the
 * stack is a top-layer popover, and while a modal dialog is open it is rendered inside
 * that dialog (a modal makes everything outside it inert, so a toast left outside would
 * sit under the backdrop and could not be dismissed). See "Layers" in docs/design.md.
 *
 * Toasts stack at the bottom right on an inverted surface. Success and info messages
 * leave after 5 seconds; errors stay until dismissed. Options: `description` (a second,
 * quieter line) and `action: { label, onClick }` (one text button, for example Undo).
 */

/** The modal dialogs that are open, oldest first. */
function openModals() {
  try {
    return [...document.querySelectorAll('dialog:modal')];
  } catch {
    // No :modal selector here (old engines, jsdom): any open dialog counts.
    return [...document.querySelectorAll('dialog[open]')];
  }
}

/**
 * The modal dialog on top, or null. Watched only while `active` (there are toasts to
 * show): dialogs opening and closing are seen through their `open` attribute.
 */
function useTopModal(active) {
  const [host, setHost] = useState(null);
  const order = useRef([]);
  useEffect(() => {
    if (!active || typeof MutationObserver !== 'function') {
      order.current = [];
      setHost(null);
      return undefined;
    }
    const check = () => {
      const open = openModals();
      // DOM order is not opening order: keep our own, dropping closed ones and appending new ones.
      order.current = [...order.current.filter((el) => open.includes(el)), ...open.filter((el) => !order.current.includes(el))];
      setHost(order.current[order.current.length - 1] || null);
    };
    check();
    const observer = new MutationObserver(check);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] });
    return () => observer.disconnect();
  }, [active]);
  return host;
}

function ToastViewport({ items, dismiss }) {
  const host = useTopModal(items.length > 0);
  const ref = useRef(null);

  // (Re)enter the top layer whenever the stack is mounted in a new place or gains a
  // toast, so it is above whatever opened since.
  const newest = items.length ? items[items.length - 1].id : 0;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof el.showPopover !== 'function') return;
    try {
      if (el.getAttribute('popover') === 'manual' && el.matches(':popover-open')) el.hidePopover();
      if (!newest) return;
      el.setAttribute('popover', 'manual');
      el.showPopover();
      if (!el.matches(':popover-open')) el.removeAttribute('popover');
    } catch {
      el.removeAttribute('popover');
    }
  }, [host, newest]);

  const now = Date.now();
  const viewport = (
    <div ref={ref} className="wc-toasts" aria-live="polite" aria-relevant="additions">
      {items.map((item) => {
        const Icon = ICONS[item.tone] || Info;
        return (
          // `is-new` plays the entrance once; a toast that moves into or out of a dialog does not replay it.
          <div key={item.id} className={`wc-toast wc-toast--${item.tone}${now - item.at < 400 ? ' is-new' : ''}`} role={item.tone === 'error' ? 'alert' : 'status'}>
            <Icon className="wc-toast__icon" size={16} strokeWidth={2} aria-hidden="true" />
            <div className="wc-toast__body">
              <span className="wc-toast__text">{item.message}</span>
              {item.description ? <span className="wc-toast__desc">{item.description}</span> : null}
            </div>
            {item.action ? (
              <button
                type="button"
                className="wc-toast__action"
                onClick={() => {
                  item.action.onClick();
                  dismiss(item.id);
                }}
              >
                {item.action.label}
              </button>
            ) : null}
            <button type="button" className="wc-toast__close" onClick={() => dismiss(item.id)} aria-label="Dismiss">
              <X size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
  return host && host.isConnected ? createPortal(viewport, host) : viewport;
}

export function ToastProvider({ children }) {
  const [items, setItems] = useState([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id) => setItems((list) => list.filter((item) => item.id !== id)), []);

  const push = useCallback(
    (tone, message, options = {}) => {
      const id = nextId.current++;
      setItems((list) => [...list.slice(-3), { id, tone, message, description: options.description, action: options.action, at: Date.now() }]);
      if (tone !== 'error') setTimeout(() => dismiss(id), options.duration || 5000);
      return id;
    },
    [dismiss],
  );

  const value = useMemo(
    () => ({
      success: (message, options) => push('success', message, options),
      error: (message, options) => push('error', message, options),
      info: (message, options) => push('info', message, options),
      dismiss,
    }),
    [push, dismiss],
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      <ToastViewport items={items} dismiss={dismiss} />
    </ToastContext.Provider>
  );
}

export function useToast() {
  const value = useContext(ToastContext);
  if (!value) throw new Error('useToast must be used inside <ToastProvider>.');
  return value;
}
