(() => {
  const key = 'leitura.theme';
  const LEGACY_KEY = 'folio.theme';
  const LIGHT_BAR = '#F7F6F2';
  const DARK_BAR = '#090B0A';

  function setStatusBar(color) {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta && color) meta.setAttribute('content', color);
  }

  function apply(dark) {
    const on = dark === true;
    document.documentElement.dataset.theme = on ? 'dark' : 'light';
    document.documentElement.style.colorScheme = on ? 'dark' : 'light';
    setStatusBar(on ? DARK_BAR : LIGHT_BAR);
    try { localStorage.setItem(key, on ? 'dark' : 'light'); } catch {}
  }

  let initial = false;
  try {
    const saved = localStorage.getItem(key) || localStorage.getItem(LEGACY_KEY);
    if (saved) initial = saved === 'dark';
  } catch {}
  apply(initial);

  window.FolioTheme = {
    apply,
    setStatusBar,
    restoreAppBar() {
      const dark = document.documentElement.dataset.theme === 'dark';
      setStatusBar(dark ? DARK_BAR : LIGHT_BAR);
    },
  };
})();
