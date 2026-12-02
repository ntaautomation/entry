(() => {
  const key = 'entry.theme';
  const normalize = (value) => value === 'light' ? 'light' : 'dark';
  let theme = 'dark';
  try { theme = normalize(localStorage.getItem(key)); } catch {}

  function apply(value) {
    theme = normalize(value);
    document.documentElement.dataset.theme = theme;
    document.querySelectorAll('[data-theme-select]').forEach((select) => {
      select.value = theme;
    });
  }

  apply(theme);
  document.addEventListener('DOMContentLoaded', () => {
    apply(theme);
    document.querySelectorAll('[data-theme-select]').forEach((select) => {
      select.addEventListener('change', () => {
        apply(select.value);
        try { localStorage.setItem(key, theme); } catch {}
      });
    });
  });
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });
})();
