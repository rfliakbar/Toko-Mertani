(function () {
  'use strict';

  if (window.MertaniFilterToolbar && window.MertaniFilterToolbar.version === 2) return;

  var COLLAPSE_AFTER = 100;
  var REVEAL_DELTA = 8;
  var TOP_RESET = 20;
  var COOLDOWN = 250;
  var bars = new Set();
  var roots = new Map();

  function getScrollRoot(element) {
    var parent = element.parentElement;
    while (parent && parent !== document.body && parent !== document.documentElement) {
      var style = window.getComputedStyle(parent);
      if (/(auto|scroll|overlay)/.test(style.overflowY)) return parent;
      parent = parent.parentElement;
    }
    var contentScroller = document.querySelector('.tm-content');
    if (contentScroller) {
      var contentStyle = window.getComputedStyle(contentScroller);
      if (/(auto|scroll|overlay)/.test(contentStyle.overflowY)) return contentScroller;
    }
    return window;
  }

  function getScrollY(root) {
    return root === window
      ? (window.scrollY || window.pageYOffset || document.documentElement.scrollTop || 0)
      : root.scrollTop;
  }

  function setExpanded(bar, expanded) {
    if (!bar || bar.classList.contains('tm-filter-collapsed') === !expanded) return;
    if (expanded) {
      bar.hidden = false;
      bar.classList.remove('tm-filter-collapsed');
      bar.inert = false;
      bar.removeAttribute('aria-hidden');
      var targetHeight = bar.scrollHeight;
      if (!targetHeight) {
        bar.style.height = '';
        return;
      }
      bar.style.height = '0px';
      requestAnimationFrame(function () {
        if (!bar.isConnected || bar.classList.contains('tm-filter-collapsed')) return;
        bar.style.height = targetHeight + 'px';
      });
    } else {
      if (!bar.getClientRects().length) return;
      var currentHeight = bar.getBoundingClientRect().height;
      if (currentHeight <= 0) {
        bar.classList.add('tm-filter-collapsed');
        bar.inert = true;
        bar.setAttribute('aria-hidden', 'true');
        bar.hidden = true;
        bar.style.height = '0px';
        return;
      }
      bar.style.height = currentHeight + 'px';
      bar.offsetHeight;
      bar.classList.add('tm-filter-collapsed');
      bar.inert = true;
      bar.setAttribute('aria-hidden', 'true');
      requestAnimationFrame(function () {
        if (bar.isConnected && bar.classList.contains('tm-filter-collapsed')) {
          bar.style.height = '0px';
        }
      });
    }
  }

  function handleRoot(root) {
    var state = roots.get(root);
    if (!state || state.frame) return;
    state.frame = requestAnimationFrame(function () {
      state.frame = 0;
      var currentY = getScrollY(root);
      var delta = currentY - state.previousY;
      var now = performance.now();

      if (currentY <= TOP_RESET) {
        state.upwardDistance = 0;
        state.lastChange = 0;
        state.bars.forEach(function (bar) { setExpanded(bar, true); });
      } else if (delta < 0) {
        state.upwardDistance += Math.abs(delta);
        if (state.upwardDistance >= REVEAL_DELTA) {
          var changed = false;
          state.bars.forEach(function (bar) {
            if (bar.classList.contains('tm-filter-collapsed')) {
              setExpanded(bar, true);
              changed = true;
            }
          });
          if (changed) state.lastChange = now;
          state.upwardDistance = 0;
        }
      } else if (delta > 0) {
        state.upwardDistance = 0;
        if (currentY > COLLAPSE_AFTER && now - state.lastChange >= COOLDOWN) {
          var collapsed = false;
          state.bars.forEach(function (bar) {
            if (!bar.classList.contains('tm-filter-collapsed')) {
              setExpanded(bar, false);
              collapsed = true;
            }
          });
          if (collapsed) state.lastChange = now;
        }
      }

      state.previousY = currentY;
    });
  }

  function attachRoot(root, bar) {
    var state = roots.get(root);
    if (!state) {
      state = {
        bars: new Set(),
        previousY: getScrollY(root),
        upwardDistance: 0,
        lastChange: 0,
        frame: 0,
        listener: null
      };
      state.listener = function () { handleRoot(root); };
      roots.set(root, state);
      if (root === window) {
        window.addEventListener('scroll', state.listener, { passive: true });
      } else {
        root.addEventListener('scroll', state.listener, { passive: true });
      }
    }
    state.bars.add(bar);
    if (getScrollY(root) > COLLAPSE_AFTER) setExpanded(bar, false);
  }

  function register(bar) {
    if (typeof bar === 'string') bar = document.querySelector(bar);
    if (!bar || bars.has(bar)) return bar || null;
    bars.add(bar);
    bar.classList.add('tm-filter-ready');
    attachRoot(getScrollRoot(bar), bar);

    bar.addEventListener('transitionend', function (event) {
      if (event.target === bar && event.propertyName === 'height') {
        if (bar.classList.contains('tm-filter-collapsed')) bar.hidden = true;
        else bar.style.height = '';
      }
    });
    return bar;
  }

  function syncVisibleBars() {
    bars.forEach(function (bar) {
      if (!bar.isConnected || !bar.getClientRects().length) return;
      var root = getScrollRoot(bar);
      var y = getScrollY(root);
      if (y <= TOP_RESET) setExpanded(bar, true);
      else if (y > COLLAPSE_AFTER) setExpanded(bar, false);
    });
  }

  function onTabNavigation(event) {
    if (!event.target.closest || !event.target.closest('[data-tab], [data-cashier-tab], [data-view], [onclick*="switchTab"]')) return;
    requestAnimationFrame(syncVisibleBars);
  }

  function init() {
    document.querySelectorAll('[data-scroll-filter]').forEach(register);
    document.addEventListener('click', onTabNavigation);
  }

  function destroy() {
    document.removeEventListener('click', onTabNavigation);
    roots.forEach(function (state, root) {
      if (state.frame) cancelAnimationFrame(state.frame);
      if (root === window) window.removeEventListener('scroll', state.listener);
      else root.removeEventListener('scroll', state.listener);
    });
    roots.clear();
    bars.clear();
  }

  window.MertaniFilterToolbar = { register: register, init: init, destroy: destroy, version: 2 };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();