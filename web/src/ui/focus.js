// Focus helpers shared by the things that hold focus: dialogs and the command menu.

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"]), summary';

/** The elements inside `root` that Tab can reach, in order. */
export function tabbable(root) {
  if (!root) return [];
  return [...root.querySelectorAll(FOCUSABLE)].filter((el) => !el.hasAttribute('inert') && !el.closest('[hidden], [inert]') && el.getAttribute('aria-hidden') !== 'true');
}

/**
 * Keeps Tab and Shift+Tab inside `root`: call it from the root's keydown handler.
 * The native modal <dialog> already does this in browsers; this makes the wrap-around
 * explicit (first to last and back) and covers engines without `showModal`.
 */
export function trapTab(event, root) {
  if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey || !root) return;
  const items = tabbable(root);
  if (!items.length) {
    event.preventDefault();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !root.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !root.contains(active))) {
    event.preventDefault();
    first.focus();
  }
}
