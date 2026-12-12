/**
 * Runs before the app bundle so the first paint already has the right theme.
 * Keep this tiny and dependency-free: it only reads the saved choice, falls
 * back to the OS preference, and sets `data-theme` plus the browser chrome
 * colour. A separate file (not an inline script) keeps the Worker's
 * `script-src 'self'` CSP intact.
 */
(function () {
  var KEY = 'wxm-theme';
  var stored = null;
  try {
    stored = localStorage.getItem(KEY);
  } catch (e) {
    /* private mode or storage disabled: follow the OS */
  }
  var theme =
    stored === 'light' || stored === 'dark'
      ? stored
      : window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light';

  document.documentElement.dataset.theme = theme;
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#0f141c' : '#f7f8fa');
})();
