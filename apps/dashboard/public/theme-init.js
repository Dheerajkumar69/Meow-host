(function () {
  try {
    var stored = window.localStorage.getItem('md_theme');
    var resolved = stored;
    if (resolved !== 'light' && resolved !== 'dark') {
      resolved = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light';
    }
    document.documentElement.setAttribute('data-theme', resolved);
  } catch (_err) {
    document.documentElement.setAttribute('data-theme', 'light');
  }
})();
