import { useEffect, useSyncExternalStore } from 'react';

// What the page on screen calls itself. PageHeader writes the title; the shell's
// breadcrumbs read it to name the last crumb (a record's name, "New broker") without
// every page having to declare breadcrumbs, and the browser tab takes it too.
//
// A page whose last crumb should differ from its title (the title is long, or the page
// has no PageHeader) calls useBreadcrumb(label). Both are cleared when the page that set
// them goes away, so one page's name never lingers on the next.

let title = '';
let crumb = '';
const listeners = new Set();
const emit = () => listeners.forEach((listener) => listener());

export function setPageTitle(next) {
  const value = typeof next === 'string' ? next : '';
  if (value === title) return;
  title = value;
  emit();
}

export function setBreadcrumb(next) {
  const value = typeof next === 'string' ? next : '';
  if (value === crumb) return;
  crumb = value;
  emit();
}

const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const getTitle = () => title;
const getCrumb = () => crumb || title;

/** The current page's title, or '' when the page has no PageHeader. */
export function usePageTitle() {
  return useSyncExternalStore(subscribe, getTitle, getTitle);
}

/** The label of the last breadcrumb: what useBreadcrumb set, else the page title. */
export function useBreadcrumbLabel() {
  return useSyncExternalStore(subscribe, getCrumb, getCrumb);
}

/**
 * Names the last breadcrumb in the top bar for as long as the calling page is mounted.
 *
 *   useBreadcrumb(account ? account.name : null);     // "Clients › Client directory › Sharma Family"
 *
 * PageHeader already does this with its title, so a page needs the hook only when it has
 * no PageHeader yet (while the record loads) or wants a shorter crumb than its title.
 * Pass null or '' while the name is not known: the crumb then falls back to the title.
 * With nested pages the innermost one that passes a label wins, and its label goes when it unmounts.
 */
export function useBreadcrumb(label) {
  const text = typeof label === 'string' ? label : label === null || label === undefined ? '' : String(label);
  useEffect(() => {
    if (!text) return undefined;
    const before = crumb;
    setBreadcrumb(text);
    return () => {
      // Hand back to whatever an outer page had set, unless something newer has taken over.
      if (crumb === text) setBreadcrumb(before === text ? '' : before);
    };
  }, [text]);
}
