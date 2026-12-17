// Apply the saved theme (or the system one) before first paint to avoid a flash.
// Keep the storage key in sync with src/lib/theme.ts.
(function () {
  var theme;
  try {
    theme = localStorage.getItem('mcp-theme');
  } catch {
    // Ignore restricted storage environments and fall back to system color scheme.
  }
  if (theme !== 'light' && theme !== 'dark') {
    theme = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
})();
