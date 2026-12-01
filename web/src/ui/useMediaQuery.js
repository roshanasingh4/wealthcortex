import { useSyncExternalStore } from 'react';

/** The width under which tables stop being tables and pages go to one column. */
export const PHONE_QUERY = '(max-width: 639.98px)';

/**
 * True while the media query matches: `const phone = useMediaQuery(PHONE_QUERY)`.
 * False where matchMedia is missing (tests, old engines).
 */
export function useMediaQuery(query) {
  const subscribe = (notify) => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
    const list = window.matchMedia(query);
    if (typeof list.addEventListener === 'function') {
      list.addEventListener('change', notify);
      return () => list.removeEventListener('change', notify);
    }
    list.addListener(notify);
    return () => list.removeListener(notify);
  };
  const get = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false);
  return useSyncExternalStore(subscribe, get, () => false);
}
