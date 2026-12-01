// A one-line event bus so that anything (the user menu, the command menu) can open the
// keyboard shortcuts dialog without importing the dialog itself.
export const OPEN_SHORTCUTS_EVENT = 'wc:shortcuts';

/** Opens the keyboard shortcuts dialog from anywhere. */
export function openShortcuts() {
  window.dispatchEvent(new Event(OPEN_SHORTCUTS_EVENT));
}
