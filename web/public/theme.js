// Applies the saved theme before first paint so the page never flashes the wrong one.
// A file of its own (not an inline script) so that the Content-Security-Policy can be
// script-src 'self' with no hash to keep in step. Loaded as a classic, blocking script
// from index.html. Keep in step with src/lib/theme.jsx (same key, same values).
(function () {
  try {
    var saved = localStorage.getItem('wc_theme');
    var theme = saved === 'light' || saved === 'dark' ? saved : 'system';
    var dark = theme === 'dark' || (theme === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  } catch (e) {
    // Storage is unavailable; the stylesheet falls back to the system preference.
  }
})();
