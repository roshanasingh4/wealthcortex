import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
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
 * Toasts stack at the bottom right on an inverted surface. Success and info messages
 * leave after 5 seconds; errors stay until dismissed. Options: `description` (a second,
 * quieter line) and `action: { label, onClick }` (one text button, for example Undo).
 */
export function ToastProvider({ children }) {
  const [items, setItems] = useState([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id) => setItems((list) => list.filter((item) => item.id !== id)), []);

  const push = useCallback(
    (tone, message, options = {}) => {
      const id = nextId.current++;
      setItems((list) => [...list.slice(-3), { id, tone, message, description: options.description, action: options.action }]);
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
      <div className="wc-toasts" aria-live="polite" aria-relevant="additions">
        {items.map((item) => {
          const Icon = ICONS[item.tone] || Info;
          return (
            <div key={item.id} className={`wc-toast wc-toast--${item.tone}`} role={item.tone === 'error' ? 'alert' : 'status'}>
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
    </ToastContext.Provider>
  );
}

export function useToast() {
  const value = useContext(ToastContext);
  if (!value) throw new Error('useToast must be used inside <ToastProvider>.');
  return value;
}
