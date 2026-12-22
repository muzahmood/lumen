// Applies the saved theme before first paint to avoid a flash. Kept as a file (not inline)
// so the Content Security Policy can forbid inline scripts entirely.
(function () {
  var s = {};
  try {
    s = JSON.parse(localStorage.getItem('kb.settings') || '{}') || {};
    var t = s.theme || 'system';
    if (t === 'system') t = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', t);
  } catch (e) {
    document.documentElement.setAttribute('data-theme', 'light');
  }
  // Images from other websites: Ask first unless chosen otherwise. From here on the browser loads pictures
  // for this page only from Lumen itself, whatever a note holds: see src/lib/imagePolicy.ts, which writes
  // the same rule when the setting changes.
  try {
    if (s.remoteImages !== 'load') {
      var own = ['/api/files/', '/api/drawings/', '/assets/', '/excalidraw-assets/', '/icon.svg', '/icon-192.png', '/icon-512.png', '/icon-maskable-192.png', '/icon-maskable-512.png'];
      var meta = document.createElement('meta');
      meta.setAttribute('data-kb-image-rule', '');
      meta.httpEquiv = 'Content-Security-Policy';
      meta.content =
        'img-src ' +
        own
          .map(function (p) {
            return location.origin + p;
          })
          .join(' ') +
        ' data: blob:';
      document.head.appendChild(meta);
    }
  } catch (e) {
    /* no storage to read the setting from: the app sets the rule once it knows */
  }
})();
