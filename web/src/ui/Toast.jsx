import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import './toast.css';

const ToastContext = createContext(null);

/**
 * Wrap the app once (App.jsx already does). Then, anywhere:
 *
 *   const toast = useToast();
 *   toast.success('Broker saved');
 *   toast.error('Could not save the broker. Check the highlighted fields.');
 *   toast.info('Report queued. It will appear under Reports when ready.');
 *
 * Success and info messages leave after 5 seconds; errors stay until dismissed.
 */
export function ToastProvider({ children }) {
  const [items, setItems] = useState([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id) => setItems((list) => list.filter((item) => item.id !== id)), []);

  const push = useCallback(
    (tone, message) => {
      const id = nextId.current++;
      setItems((list) => [...list.slice(-3), { id, tone, message }]);
      if (tone !== 'error') setTimeout(() => dismiss(id), 5000);
      return id;
    },
    [dismiss],
  );

  const value = useMemo(
    () => ({
      success: (message) => push('success', message),
      error: (message) => push('error', message),
      info: (message) => push('info', message),
      dismiss,
    }),
    [push, dismiss],
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="wc-toasts" aria-live="polite" aria-relevant="additions">
        {items.map((item) => (
          <div key={item.id} className={`wc-toast wc-toast--${item.tone}`} role={item.tone === 'error' ? 'alert' : 'status'}>
            <span className="wc-toast__text">{item.message}</span>
            <button type="button" className="wc-toast__close" onClick={() => dismiss(item.id)}>
              Dismiss
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const value = useContext(ToastContext);
  if (!value) throw new Error('useToast must be used inside <ToastProvider>.');
  return value;
}
