// Runs before first paint (in <head>) so the page never flashes the wrong theme.
(function () {
  var t = null;
  try { t = JSON.parse(localStorage.getItem('theme')); } catch (e) {}
  if (!t) t = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  document.documentElement.dataset.theme = t;
})();
