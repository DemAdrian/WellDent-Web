// Light/dark mode. Loaded in <head> (not deferred) so a saved choice applies
// before the page draws. Without a saved choice the site follows the device.
(function () {
  var KEY = 'theme';
  var root = document.documentElement;
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function saved() {
    try { return localStorage.getItem(KEY); } catch (e) { return null; }
  }
  function current() {
    return root.getAttribute('data-theme') || (media && media.matches ? 'dark' : 'light');
  }

  var choice = saved();
  if (choice === 'dark' || choice === 'light') root.setAttribute('data-theme', choice);

  // Used by book.js to give the Turnstile box the same theme.
  window.currentTheme = current;

  document.addEventListener('DOMContentLoaded', function () {
    // Keep the footer's copyright year current, like WellDent's date('Y').
    var years = document.querySelectorAll('[data-year]');
    for (var i = 0; i < years.length; i++) years[i].textContent = String(new Date().getFullYear());

    var button = document.getElementById('theme-toggle');
    if (!button) return;

    function sync() {
      var dark = current() === 'dark';
      var label = dark ? 'Switch to light mode' : 'Switch to dark mode';
      button.setAttribute('aria-pressed', String(dark));
      button.setAttribute('aria-label', label);
      button.title = label;
    }

    button.addEventListener('click', function () {
      var next = current() === 'dark' ? 'light' : 'dark';
      root.setAttribute('data-theme', next);
      try { localStorage.setItem(KEY, next); } catch (e) { /* private mode: still works for this visit */ }
      sync();
    });
    if (media && media.addEventListener) media.addEventListener('change', sync);
    sync();
  });
})();
