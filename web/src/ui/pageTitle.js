import { useSyncExternalStore } from 'react';

// The title of the page on screen. PageHeader writes it; the shell's breadcrumbs read it
// to name the last crumb (a record's name, "New broker") without every page having to
// declare breadcrumbs.

let current = '';
const listeners = new Set();

export function setPageTitle(title) {
  const next = typeof title === 'string' ? title : '';
  if (next === current) return;
  current = next;
  listeners.forEach((listener) => listener());
}

const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const get = () => current;

/** The current page's title, or '' when the page has no PageHeader. */
export function usePageTitle() {
  return useSyncExternalStore(subscribe, get, get);
}
