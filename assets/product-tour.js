(function () {
  'use strict';

  var STORE_KEY = 'mertani_product_tour_v1';
  var SESSION_PREFIX = 'mertani_product_tour_session_v1:';
  var CONTINUE_KEY = 'mertani_product_tour_continue_v1';
  var STYLE_ID = 'mertani-product-tour-style';
  var LOGOUT_SELECTORS = '#logoutBtn, #sidebar-logout, #gudang-logoutBtn, [onclick*="logoutAll"]';

  var MODULES = {
    erp: {
      label: 'Mertani ERP',
      title: 'Selamat Datang di Mertani ERP!',
      intro: 'Pantau penjualan, stok, dan keuangan toko dalam satu ruang kerja. Tur ini menunjukkan bagian yang paling sering dipakai.',
      steps: [
        {
          target: '#view-dashboard [data-drill="revenue"]',
          title: 'Ringkasan penjualan',
          body: 'Kartu ini merangkum penjualan pada periode aktif. Pilih periode di atas dashboard untuk mengubah angka yang ditampilkan.'
        },
        {
          target: 'a[data-view="penjualan"]',
          title: 'Cek transaksi',
          body: 'Menu Penjualan menampilkan transaksi dan rinciannya.'
        },
        {
          target: 'a[data-view="stok"]',
          title: 'Pantau stok',
          body: 'Menu Stok menampilkan posisi barang yang tersedia untuk penjualan.'
        },
        {
          target: 'a[data-view="keuangan"]',
          title: 'Lihat arus keuangan',
          body: 'Menu Keuangan merangkum pendapatan dan pengeluaran toko.'
        },
        {
          target: 'a[data-view="pengaturan"]',
          title: 'Sesuaikan pengaturan',
          body: 'Menu Pengaturan berisi identitas toko, koneksi data, dan preferensi ERP.'
        },
        {
          target: '#nav-karyawan',
          roles: ['owner', 'admin'],
          title: 'Kelola karyawan',
          body: 'Sebagai pemilik, Anda dapat menambah akun kasir dan gudang dari menu ini.'
        }
      ]
    },
    kasir: {
      label: 'Mertani POS',
      title: 'Selamat Datang di Mertani POS!',
      intro: 'Gunakan layar ini untuk mencari produk, menyusun keranjang, dan menyelesaikan pembayaran. Tur ini mengikuti alur transaksi harian.',
      steps: [
        {
          target: '#catalog-search-input',
          title: 'Cari produk',
          body: 'Ketik nama produk atau SKU di kolom ini untuk mempercepat pencarian.'
        },
        {
          target: '#category-tabs',
          title: 'Saring kategori',
          body: 'Gunakan tab kategori untuk membatasi katalog sebelum memilih barang.'
        },
        {
          target: '#visual-catalog-grid',
          title: 'Pilih barang',
          body: 'Klik kartu produk untuk menambah barang ke keranjang. Jumlah stok tampil di setiap kartu.'
        },
        {
          target: '#cart-items-container',
          title: 'Periksa keranjang',
          body: 'Di sini Anda dapat menyesuaikan jumlah barang sebelum pembayaran.'
        },
        {
          target: '#btn-checkout',
          title: 'Selesaikan pembayaran',
          body: 'Tombol ini aktif setelah keranjang berisi barang. Pembayaran tunai dan online tersedia di sini.'
        },
        {
          target: 'button[onclick*="openHistoryModal"]',
          title: 'Lihat riwayat transaksi',
          body: 'Buka riwayat untuk mencari transaksi yang sudah selesai.'
        }
      ]
    },
    gudang: {
      label: 'Mertani Stock',
      title: 'Selamat Datang di Mertani Stock!',
      intro: 'Modul ini mengelola stok gudang, kapasitas rak, dan barang masuk. Tur ini menunjukkan alur dari stok hingga isi ulang rak.',
      steps: [
        {
          target: '#stat-warehouse-stock',
          title: 'Stok gudang',
          body: 'Angka ini menunjukkan unit yang tersimpan di gudang, terpisah dari stok yang tampil di rak.'
        },
        {
          target: '#stat-shelf-stock',
          title: 'Stok rak',
          body: 'Pantau jumlah barang yang tersedia di rak toko lewat ringkasan ini.'
        },
        {
          target: '#product-grid',
          title: 'Katalog dan stok barang',
          body: 'Setiap kartu menampilkan stok gudang dan stok rak. Gunakan pencarian untuk menemukan barang.'
        },
        {
          target: 'button[onclick="openProductModal()"]',
          title: 'Tambah barang',
          body: 'Tombol ini membuka formulir barang baru sekaligus menetapkan batas stok rak.'
        },
        {
          target: '#nav-replenishment',
          title: 'Isi ulang rak',
          body: 'Menu Isi Rak menampilkan barang yang perlu dipindah dari gudang ke rak toko.'
        },
        {
          target: '#nav-purchases',
          title: 'Catat barang masuk',
          body: 'Menu Bukti Pembelian dipakai untuk mencatat barang masuk dan lampiran buktinya.'
        }
      ]
    },
    toko: {
      label: 'TOKO MERTANI',
      title: 'Selamat Datang di TOKO MERTANI!',
      intro: 'Belanja kebutuhan pertanian dari katalog produk Mertani. Tur ini menunjukkan pencarian, produk, keranjang, dan pesanan.',
      pageAware: true,
      steps: [
        {
          path: '/toko/',
          target: '#categoryRail',
          title: 'Jelajahi kategori',
          body: 'Pilih kategori di halaman utama untuk menemukan jenis produk yang dibutuhkan.'
        },
        {
          path: '/toko/produk/',
          target: '#searchInput',
          title: 'Cari dan saring produk',
          body: 'Gunakan kolom pencarian, filter kategori, dan urutkan hasil sesuai kebutuhan.'
        },
        {
          path: '/toko/produk/',
          target: '#productGrid',
          title: 'Lihat detail produk',
          body: 'Klik kartu produk untuk membuka detail berisi harga, stok, dan deskripsi.'
        },
        {
          path: '/toko/keranjang/',
          target: '#cartLines',
          title: 'Periksa keranjang',
          body: 'Sesuaikan jumlah barang di sini sebelum melanjutkan ke pembayaran.'
        },
        {
          path: '/toko/checkout/',
          target: '#customerName',
          title: 'Isi data pemesan',
          body: 'Lengkapi nama, telepon, alamat, dan ongkir sebelum mengirim pesanan.'
        },
        {
          path: '/toko/pesanan-saya/',
          target: '#ordersList',
          title: 'Pantau pesanan',
          body: 'Halaman ini menampilkan status pesanan, rincian, dan tindakan lanjutan.'
        }
      ]
    }
  };

  var state = {
    moduleKey: '',
    config: null,
    steps: [],
    index: 0,
    active: false,
    mode: '',
    identity: null,
    overlay: null,
    panes: [],
    spotlight: null,
    popover: null,
    launcher: null,
    lastFocus: null,
    resizeHandler: null,
    readyTimer: null
  };

  function safeStorage(kind) {
    try {
      return window[kind];
    } catch (e) {
      return null;
    }
  }

  function readJson(key) {
    var storage = safeStorage('localStorage');
    if (!storage) return {};
    try {
      var raw = storage.getItem(key);
      var parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
      return {};
    }
  }

  function writeJson(key, value) {
    var storage = safeStorage('localStorage');
    if (!storage) return;
    try {
      storage.setItem(key, JSON.stringify(value));
    } catch (e) { /* abaikan */ }
  }

  function identityKey() {
    return (state.identity && state.identity.key) || 'guest';
  }

  function moduleStatus() {
    var entry = readJson(STORE_KEY)[identityKey()] || {};
    return entry[state.moduleKey] || '';
  }

  function setModuleStatus(status) {
    var all = readJson(STORE_KEY);
    var entry = all[identityKey()] || {};
    entry[state.moduleKey] = status;
    all[identityKey()] = entry;
    writeJson(STORE_KEY, all);
  }

  function sessionKey() {
    var version = (state.identity && state.identity.version) || '';
    return SESSION_PREFIX + identityKey() + ':' + state.moduleKey + ':' + version;
  }

  function sessionDismissed() {
    var session = safeStorage('sessionStorage');
    if (!session) return false;
    try {
      return session.getItem(sessionKey()) === '1';
    } catch (e) {
      return false;
    }
  }

  function dismissForSession() {
    var session = safeStorage('sessionStorage');
    if (!session) return;
    try {
      session.setItem(sessionKey(), '1');
    } catch (e) { /* abaikan */ }
  }

  function clearContinue() {
    var session = safeStorage('sessionStorage');
    if (!session) return;
    try {
      session.removeItem(CONTINUE_KEY);
    } catch (e) { /* abaikan */ }
  }

  function recordContinue(index) {
    var session = safeStorage('sessionStorage');
    if (!session) return;
    try {
      session.setItem(CONTINUE_KEY, JSON.stringify({
        module: state.moduleKey,
        owner: identityKey(),
        index: index
      }));
    } catch (e) { /* abaikan */ }
  }

  function clearSessionMarks() {
    var session = safeStorage('sessionStorage');
    if (!session) return;
    try {
      var keys = [];
      for (var i = 0; i < session.length; i += 1) {
        var key = session.key(i);
        if (key && key.indexOf(SESSION_PREFIX) === 0) keys.push(key);
      }
      keys.forEach(function (key) { session.removeItem(key); });
      session.removeItem(CONTINUE_KEY);
    } catch (e) { /* abaikan */ }
  }

  function watchLogout(event) {
    var target = event && event.target;
    if (!target || typeof target.closest !== 'function') return;
    if (target.closest(LOGOUT_SELECTORS)) clearSessionMarks();
  }

  function ensureStylesheet() {
    if (document.getElementById(STYLE_ID)) return;
    var link = document.createElement('link');
    link.id = STYLE_ID;
    link.rel = 'stylesheet';
    link.href = '/assets/product-tour.css?v=20261219-1';
    document.head.appendChild(link);
  }

  function detectModule() {
    var path = location.pathname.replace(/\\/+$/, '') || '/';
    // Worker melayani URL publik pendek (/erp, /kasir, /gudang)
    // dengan file internal /page/... tanpa mengubah URL browser.
    if (path === '/erp' || path.indexOf('/erp/') === 0 ||
        path.indexOf('/page/erp') === 0) return 'erp';
    if (path === '/kasir' || path.indexOf('/kasir/') === 0 ||
        path.indexOf('/page/kasir') === 0) return 'kasir';
    if (path === '/gudang' || path.indexOf('/gudang/') === 0 ||
        path.indexOf('/page/gudang') === 0) return 'gudang';
    if (path === '/toko' || path.indexOf('/toko/') === 0) return 'toko';
    return '';
  }
  function identityFromUser(user, fallbackRole) {
    if (!user) return null;
    var id = user.id || user.user_id || user.email || user.name;
    if (!id) return null;
    return {
      key: String(id),
      role: String(user.erp_role || user.role || fallbackRole || '').toLowerCase(),
      name: user.name || '',
      version: String(user.at || user.sessionAt || '')
    };
  }

  function localIdentity() {
    var candidates = [];
    try {
      if (window.AgriShop && typeof window.AgriShop.getSession === 'function') {
        var session = window.AgriShop.getSession();
        if (session) candidates.push(session);
      }
    } catch (e) { /* abaikan */ }
    var storage = safeStorage('localStorage');
    if (storage) {
      ['agrisuite_session_v1', 'agrisuite_admin_session_v1'].forEach(function (key) {
        try {
          var raw = storage.getItem(key);
          if (!raw) return;
          var parsed = JSON.parse(raw);
          if (parsed && parsed.email) candidates.push(parsed);
        } catch (e) { /* abaikan */ }
      });
    }
    for (var i = 0; i < candidates.length; i += 1) {
      var identity = identityFromUser(candidates[i], candidates[i].role);
      if (identity) return identity;
    }
    return null;
  }

  function fetchIdentity(url, fallbackRole) {
    var hint = localIdentity();
    return fetch(url, { credentials: 'same-origin', cache: 'no-store' })
      .then(function (response) {
        if (!response.ok) return null;
        return response.json();
      })
      .then(function (data) {
        var identity = identityFromUser(data && (data.user || data.customer), fallbackRole);
        if (identity && hint && identity.key === hint.key && hint.version) {
          identity.version = hint.version;
        }
        return identity;
      })
      .catch(function () {
        return null;
      });
  }

  function resolveIdentity() {
    var fallbackRole = state.moduleKey === 'toko' ? 'customer' : '';
    var url = state.moduleKey === 'toko' ? '/api/customer/me' : '/api/auth/me';
    return fetchIdentity(url, fallbackRole).then(function (identity) {
      return identity || localIdentity();
    });
  }

  function stepAllowed(step) {
    if (!step.roles) return true;
    var role = (state.identity && state.identity.role) || '';
    return step.roles.indexOf(role) !== -1;
  }

  function currentPath() {
    return location.pathname.replace(/\/+$/, '') || '/';
  }

  function pageMatches(step) {
    return !step.path || currentPath() === step.path.replace(/\/+$/, '');
  }

  function buildSteps() {
    state.steps = (state.config ? state.config.steps : []).filter(stepAllowed);
  }

  function findStartIndex() {
    if (!state.config || !state.config.pageAware) return 0;
    for (var i = 0; i < state.steps.length; i += 1) {
      if (pageMatches(state.steps[i])) return i;
    }
    return 0;
  }

  function elt(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function button(label, className, handler) {
    var node = elt('button', className, label);
    node.type = 'button';
    node.addEventListener('click', handler);
    return node;
  }

  function teardownOverlay() {
    if (state.overlay && state.overlay.parentNode) state.overlay.parentNode.removeChild(state.overlay);
    if (state.spotlight && state.spotlight.parentNode) state.spotlight.parentNode.removeChild(state.spotlight);
    if (state.popover && state.popover.parentNode) state.popover.parentNode.removeChild(state.popover);
    state.overlay = null;
    state.panes = [];
    state.spotlight = null;
    state.popover = null;
    if (state.resizeHandler) {
      window.removeEventListener('resize', state.resizeHandler);
      state.resizeHandler = null;
    }
  }

  function closeTour() {
    teardownOverlay();
    state.active = false;
    state.mode = '';
    if (state.lastFocus && typeof state.lastFocus.focus === 'function') {
      try { state.lastFocus.focus(); } catch (e) { /* abaikan */ }
    }
  }

  function navigateToStep(step) {
    if (step.path) {
      recordContinue(state.index);
      location.href = step.path;
      return;
    }
    var target = step.target ? document.querySelector(step.target) : null;
    if (target && typeof target.click === 'function') target.click();
    setTimeout(renderStep, 80);
  }

  function completeTour() {
    setModuleStatus('done');
    clearContinue();
    closeTour();
  }

  function skipCurrentLogin() {
    dismissForSession();
    clearContinue();
    closeTour();
  }

  function findTarget(step) {
    if (!step || !step.target) return null;
    var target = document.querySelector(step.target);
    if (!target) return null;
    var rect = target.getBoundingClientRect();
    var style = window.getComputedStyle(target);
    if (style.display === 'none' || style.visibility === 'hidden' || rect.width === 0 || rect.height === 0) return null;
    return target;
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function intersects(a, b) {
    return !(a.right + 4 <= b.left || a.left - 4 >= b.right ||
      a.bottom + 4 <= b.top || a.top - 4 >= b.bottom);
  }

  function placePopover(rect) {
    var popover = state.popover;
    if (!popover) return;
    var width = popover.offsetWidth;
    var height = popover.offsetHeight;
    var gap = 14;
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var candidates = [
      { left: rect.right + gap, top: clamp(rect.top, 12, vh - height - 12) },
      { left: rect.left - width - gap, top: clamp(rect.top, 12, vh - height - 12) },
      { left: clamp(rect.left, 12, vw - width - 12), top: rect.bottom + gap },
      { left: clamp(rect.left, 12, vw - width - 12), top: rect.top - height - gap }
    ];
    var chosen = null;
    for (var i = 0; i < candidates.length; i += 1) {
      var candidate = candidates[i];
      var box = {
        left: candidate.left,
        top: candidate.top,
        right: candidate.left + width,
        bottom: candidate.top + height
      };
      var fits = candidate.left >= 12 && box.right <= vw - 12 &&
        candidate.top >= 12 && box.bottom <= vh - 12;
      if (fits && !intersects(box, rect)) {
        chosen = candidate;
        break;
      }
    }
    if (!chosen) {
      chosen = {
        left: clamp(rect.left, 12, Math.max(12, vw - width - 12)),
        top: clamp(vh - height - 12, 12, Math.max(12, vh - height - 12))
      };
    }
    popover.style.left = Math.round(chosen.left) + 'px';
    popover.style.top = Math.round(chosen.top) + 'px';
  }

  function positionStep() {
    var step = state.steps[state.index];
    if (!step || !state.spotlight || !state.popover) return;
    var target = findTarget(step);
    if (!target) {
      state.spotlight.style.display = 'none';
      state.popover.style.left = Math.round(clamp(12, 12, window.innerWidth - state.popover.offsetWidth - 12)) + 'px';
      state.popover.style.top = Math.round(clamp((window.innerHeight - state.popover.offsetHeight) / 2, 12, Math.max(12, window.innerHeight - state.popover.offsetHeight - 12))) + 'px';
      return;
    }
    var rect = target.getBoundingClientRect();
    var pad = 6;
    state.spotlight.style.display = 'block';
    state.spotlight.style.left = Math.round(rect.left - pad) + 'px';
    state.spotlight.style.top = Math.round(rect.top - pad) + 'px';
    state.spotlight.style.width = Math.round(rect.width + pad * 2) + 'px';
    state.spotlight.style.height = Math.round(rect.height + pad * 2) + 'px';

    var panes = state.panes;
    if (panes.length === 4) {
      panes[0].style.left = '0px';
      panes[0].style.top = '0px';
      panes[0].style.width = '100%';
      panes[0].style.height = Math.max(0, rect.top - pad) + 'px';

      panes[1].style.left = '0px';
      panes[1].style.top = Math.round(rect.bottom + pad) + 'px';
      panes[1].style.width = '100%';
      panes[1].style.height = Math.max(0, window.innerHeight - rect.bottom - pad) + 'px';

      panes[2].style.left = '0px';
      panes[2].style.top = Math.max(0, rect.top - pad) + 'px';
      panes[2].style.width = Math.max(0, rect.left - pad) + 'px';
      panes[2].style.height = Math.round(rect.height + pad * 2) + 'px';

      panes[3].style.left = Math.round(rect.right + pad) + 'px';
      panes[3].style.top = Math.max(0, rect.top - pad) + 'px';
      panes[3].style.width = Math.max(0, window.innerWidth - rect.right - pad) + 'px';
      panes[3].style.height = Math.round(rect.height + pad * 2) + 'px';
    }
    placePopover(rect);
  }

  function renderStep() {
    if (!state.active || state.mode !== 'steps') return;
    var step = state.steps[state.index];
    if (!step) {
      completeTour();
      return;
    }
    if (!pageMatches(step)) {
      navigateToStep(step);
      return;
    }
    teardownOverlay();

    state.overlay = elt('div', 'tm-tour-backdrop');
    for (var i = 0; i < 4; i += 1) {
      var pane = elt('div', 'tm-tour-backdrop-pane');
      state.overlay.appendChild(pane);
      state.panes.push(pane);
    }
    state.spotlight = elt('div', 'tm-tour-spotlight');
    state.popover = elt('div', 'tm-tour-popover');
    state.popover.setAttribute('role', 'dialog');

    var eyebrow = elt('span', 'tm-tour-eyebrow', state.config.label);
    var title = elt('h3', '', step.title);
    var body = elt('p', '', step.body);
    var count = elt('div', 'tm-tour-count', (state.index + 1) + ' dari ' + state.steps.length);
    var nav = elt('div', 'tm-tour-nav');
    var group = elt('div', 'tm-tour-nav-group');

    if (state.index > 0) {
      group.appendChild(button('Sebelumnya', '', function () {
        state.index -= 1;
        renderStep();
      }));
    }

    var isLast = state.index === state.steps.length - 1;
    group.appendChild(button(isLast ? 'Akhiri Tutorial' : 'Selanjutnya', 'tm-tour-primary', function () {
      if (isLast) completeTour();
      else {
        state.index += 1;
        renderStep();
      }
    }));
    nav.appendChild(group);
    nav.appendChild(button('Lewati Tutorial', 'tm-tour-link', skipCurrentLogin));

    state.popover.appendChild(eyebrow);
    state.popover.appendChild(title);
    state.popover.appendChild(body);
    state.popover.appendChild(count);
    state.popover.appendChild(nav);

    document.body.appendChild(state.overlay);
    document.body.appendChild(state.spotlight);
    document.body.appendChild(state.popover);
    positionStep();

    state.resizeHandler = function () { positionStep(); };
    window.addEventListener('resize', state.resizeHandler);
    var primary = state.popover.querySelector('.tm-tour-primary');
    if (primary) primary.focus();
  }

  function openSteps(startIndex) {
    buildSteps();
    if (!state.steps.length) {
      completeTour();
      return;
    }
    state.active = true;
    state.mode = 'steps';
    state.index = typeof startIndex === 'number' ? startIndex : findStartIndex();
    state.index = clamp(state.index, 0, state.steps.length - 1);
    renderStep();
  }

  function openWelcome() {
    teardownOverlay();
    state.active = true;
    state.mode = 'welcome';
    state.index = findStartIndex();
    state.lastFocus = document.activeElement;

    var backdrop = elt('div', 'tm-tour-backdrop');
    var shade = elt('div', 'tm-tour-backdrop-pane');
    shade.style.inset = '0';
    backdrop.appendChild(shade);

    var popover = elt('div', 'tm-tour-popover');
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-modal', 'true');
    var width = Math.min(360, window.innerWidth - 24);
    popover.style.left = Math.round(clamp((window.innerWidth - width) / 2, 12, Math.max(12, window.innerWidth - width - 12))) + 'px';
    popover.style.top = Math.round(clamp((window.innerHeight - 260) / 2, 12, Math.max(12, window.innerHeight - 300))) + 'px';

    var eyebrow = elt('span', 'tm-tour-eyebrow', state.config.label);
    var title = elt('h2', '', state.config.title);
    var body = elt('p', '', state.config.intro);
    var checkLabel = elt('label', 'tm-tour-check');
    var check = document.createElement('input');
    check.type = 'checkbox';
    checkLabel.appendChild(check);
    checkLabel.appendChild(document.createTextNode('Jangan tampilkan lagi'));

    var actions = elt('div', 'tm-tour-actions');
    actions.appendChild(button('Mulai Tutorial', 'tm-tour-primary', function () {
      var startIndex = state.index;
      if (check.checked) setModuleStatus('hidden');
      dismissForSession();
      closeTour();
      openSteps(startIndex);
    }));
    actions.appendChild(button('Lewati', '', function () {
      if (check.checked) setModuleStatus('hidden');
      skipCurrentLogin();
    }));

    popover.appendChild(eyebrow);
    popover.appendChild(title);
    popover.appendChild(body);
    popover.appendChild(checkLabel);
    popover.appendChild(actions);

    document.body.appendChild(backdrop);
    document.body.appendChild(popover);
    state.overlay = backdrop;
    state.panes = [shade];
    state.popover = popover;
    var start = popover.querySelector('.tm-tour-primary');
    if (start) start.focus();
  }

  function ensureLauncher() {
    if (state.launcher) return;
    var launcher = elt('button', 'tm-tour-launcher');
    launcher.type = 'button';
    launcher.setAttribute('aria-label', 'Buka panduan ' + state.config.label);
    var mark = elt('span', '', '?');
    launcher.appendChild(mark);
    launcher.appendChild(document.createTextNode('Panduan modul'));
    launcher.addEventListener('click', function () {
      if (state.active) {
        closeTour();
        return;
      }
      state.lastFocus = document.activeElement;
      openSteps(findStartIndex());
    });
    state.launcher = launcher;
    document.body.appendChild(launcher);
  }

  function extractContinue() {
    var session = safeStorage('sessionStorage');
    if (!session) return null;
    try {
      var raw = session.getItem(CONTINUE_KEY);
      if (!raw) return null;
      session.removeItem(CONTINUE_KEY);
      var data = JSON.parse(raw);
      if (!data || data.module !== state.moduleKey || data.owner !== identityKey()) return null;
      return data;
    } catch (e) {
      return null;
    }
  }

  function waitForTargets(callback, attempts) {
    var left = typeof attempts === 'number' ? attempts : 0;
    function check() {
      buildSteps();
      var index = clamp(state.index, 0, Math.max(0, state.steps.length - 1));
      var step = state.steps[index];
      if (!step || !pageMatches(step) || findTarget(step)) {
        callback();
        return;
      }
      if (left <= 0) {
        callback();
        return;
      }
      left -= 1;
      state.readyTimer = setTimeout(check, 250);
    }
    check();
  }

  function start() {
    state.moduleKey = detectModule();
    if (!state.moduleKey) return;
    state.config = MODULES[state.moduleKey];
    if (!state.config) return;
    ensureStylesheet();

    resolveIdentity().then(function (identity) {
      state.identity = identity;
      if (!state.identity || !state.identity.key || state.identity.key === 'guest') return;
      ensureLauncher();

      var status = moduleStatus();
      if (status === 'hidden' || status === 'done') {
        clearContinue();
        return;
      }

      var continued = extractContinue();
      if (continued) {
        state.index = clamp(Number(continued.index) || 0, 0, Math.max(0, state.config.steps.length - 1));
        waitForTargets(function () {
          buildSteps();
          state.active = true;
          state.mode = 'steps';
          state.index = clamp(state.index, 0, Math.max(0, state.steps.length - 1));
          renderStep();
        }, 24);
        return;
      }

      if (sessionDismissed()) return;

      state.index = findStartIndex();
      waitForTargets(function () {
        buildSteps();
        if (state.steps.length) openWelcome();
      }, 24);
    });
  }

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && state.active) skipCurrentLogin();
  });
  document.addEventListener('click', watchLogout, true);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}());
