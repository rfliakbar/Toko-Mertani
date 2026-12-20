(function(){
  'use strict';
  if (window.MertaniFilterToolbar) return;
  function register(bar) {
    if (typeof bar === 'string') bar = document.querySelector(bar);
    if (!bar) return null;
    bar.classList.add('tm-filter-ready');
    return bar;
  }
  function init() { document.querySelectorAll('[data-scroll-filter]').forEach(register); }
  window.MertaniFilterToolbar = { register, init };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
