/**
 * Mertani storefront — helper bersama untuk katalog, keranjang, checkout, dan akun.
 * Semua data produk berasal dari /api/catalog (sumber yang sama dengan kasir/gudang).
 */
(function (global) {
  'use strict';

  var CART_KEY = 'mertani_cart_v1';
  var CHECKOUT_KEY = 'mertani_checkout_client_id';
  var SHIPPING_KEY = 'mertani_shipping_quote_v1';
  var WHATSAPP_URL = 'https://wa.me/6285259415631';
  var storeConfig = null;
  var configPromise = null;
  var pageViewTracked = false;
  var MAPS_SEARCH_URL = 'https://www.google.com/maps/search/?api=1&query=FRXF%2BV8P%2C+Jalan+Raya%2C+Pasuruan%2C+Ngadisono%2C+Kaliwiro%2C+Wonosobo%2C+Jawa+Tengah+56364';

  function money(value) {
    return 'Rp ' + Math.round(Number(value) || 0).toLocaleString('id-ID');
  }

  function waLink(phone, message) {
    var digits = String(phone || '').replace(/\D/g, '').replace(/^0/, '62');
    return 'https://wa.me/' + encodeURIComponent(digits) + '?text=' + encodeURIComponent(message || '');
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  async function api(path, options) {
    var opts = Object.assign({ credentials: 'same-origin' }, options || {});
    if (opts.body && typeof opts.body !== 'string') {
      opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
      opts.body = JSON.stringify(opts.body);
    }
    var res = await fetch(path, opts);
    var data = {};
    try { data = await res.json(); } catch (e) { data = {}; }
    if (!res.ok) throw new Error(data.error || data.message || 'Permintaan gagal (' + res.status + ')');
    return data;
  }

  function fetchCatalog() {
    return api('/api/catalog', { method: 'GET' }).then(function (d) {
      return Array.isArray(d.products) ? d.products : [];
    });
  }

  function fetchMe() {
    return api('/api/customer/me', { method: 'GET' }).then(function (d) { return d.user || null; });
  }

  function fetchPaymentMethods() {
    return api('/api/payment-methods', { method: 'GET' }).then(function (d) {
      return Array.isArray(d.methods) ? d.methods : [];
    });
  }

  function fetchOrders() {
    return api('/api/customer/orders', { method: 'GET' }).then(function (d) {
      return Array.isArray(d.orders) ? d.orders : [];
    });
  }

  function fetchOrderDetail(id) {
    return api('/api/customer/orders/' + encodeURIComponent(id), { method: 'GET' });
  }

  function orderAction(id, action, payload) {
    return api('/api/customer/orders/' + encodeURIComponent(id) + '/action', {
      method: 'PATCH',
      body: Object.assign({ action: action }, payload || {})
    });
  }

  function createReview(id, payload) {
    return api('/api/customer/orders/' + encodeURIComponent(id) + '/reviews', {
      method: 'POST', body: payload
    });
  }

  function retryNotification(orderId, notificationId) {
    return api('/api/orders/' + encodeURIComponent(orderId) + '/notifications/' +
      encodeURIComponent(notificationId) + '/retry', { method: 'POST' });
  }

  function shippingDestinations(search) {
    return api('/api/shipping/destinations?search=' + encodeURIComponent(search), { method: 'GET' });
  }

  function shippingCheck(payload) {
    return api('/api/shipping/check', { method: 'POST', body: payload });
  }

  function createOrder(payload) {
    return api('/api/orders', { method: 'POST', body: payload }).then(function (d) {
      return { order: d.order, duplicate: Boolean(d.duplicate) };
    });
  }

  function uploadPaymentProof(orderId, file) {
    var form = new FormData();
    form.append('file', file);
    return fetch('/api/customer/orders/' + encodeURIComponent(orderId) + '/payment-proof', {
      method: 'POST',
      credentials: 'same-origin',
      body: form
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error(data.error || 'Gagal mengunggah bukti pembayaran.');
        return data;
      });
    });
  }

  /**
   * Satu jalur tracking: backend SahabatAI selalu menyimpan event, dan GA4
   * hanya menerima event bila measurement ID dikonfigurasi di server.
   */
  function track(event, props, options) {
    var payload = Object.assign({}, props || {});
    var settings = options || {};
    if (settings.pageView) {
      payload.path = location.pathname + location.search;
      payload.title = document.title;
    }
    if (!settings.ga4Only) {
      api('/api/track', {
        method: 'POST',
        body: {
          event: event,
          path: settings.pageView ? payload.path : location.pathname,
          referrer: document.referrer || '',
          props: payload
        }
      }).catch(function () { /* tracking tidak boleh mengganggu belanja */ });
    }

    if (typeof global.gtag === 'function') {
      var gaProps = Object.assign({}, payload);
      if (event === 'view_item' || event === 'add_to_cart') {
        gaProps.currency = 'IDR';
        gaProps.value = Number(payload.value) || 0;
      }
      if (event === 'begin_checkout' || event === 'purchase') {
        gaProps.currency = 'IDR';
      }
      global.gtag('event', event, gaProps);
    }
  }

  function initGa4(measurementId) {
    var id = String(measurementId || '').trim();
    if (!id || !/^G-[A-Z0-9]+$/i.test(id) || global.__mertaniGa4) return;
    global.__mertaniGa4 = true;
    global.dataLayer = global.dataLayer || [];
    global.gtag = function () { global.dataLayer.push(arguments); };
    global.gtag('js', new Date());
    global.gtag('config', id, { send_page_view: false });
    var script = document.createElement('script');
    script.async = true;
    script.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(id);
    document.head.appendChild(script);
  }

  function initConfig() {
    if (configPromise) return configPromise;
    configPromise = api('/api/config', { method: 'GET' }).then(function (config) {
      storeConfig = config || {};
      initGa4(storeConfig.ga4MeasurementId);
      return storeConfig;
    }).catch(function () { return storeConfig || {}; });
    return configPromise;
  }

  function getConfig() {
    return storeConfig || {};
  }

  function saveShippingQuote(quote) {
    if (!quote || !quote.id) return;
    sessionStorage.setItem(SHIPPING_KEY, JSON.stringify(quote));
  }

  function getShippingQuote() {
    try {
      var quote = JSON.parse(sessionStorage.getItem(SHIPPING_KEY) || 'null');
      return quote && quote.id && Number(quote.cost) >= 0 ? quote : null;
    } catch (e) { return null; }
  }

  function clearShippingQuote() {
    sessionStorage.removeItem(SHIPPING_KEY);
  }

  function cartWeightGrams() {
    return getCart().reduce(function (sum, item) {
      var snapshot = item.snapshot || {};
      var weight = Math.max(100, Math.floor(Number(snapshot.weightGrams) || 1000));
      return sum + Math.max(1, item.qty) * weight;
    }, 0);
  }

  function getCart() {
    try {
      var raw = localStorage.getItem(CART_KEY);
      var items = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(items)) return [];
      return items
        .filter(function (i) { return i && i.id; })
        .map(function (i) {
          return {
            id: String(i.id),
            qty: Math.min(99, Math.max(1, Math.floor(Number(i.qty) || 1))),
            snapshot: i.snapshot && typeof i.snapshot === 'object' ? i.snapshot : {}
          };
        });
    } catch (e) { return []; }
  }

  function saveCart(items) {
    localStorage.setItem(CART_KEY, JSON.stringify(items || []));
    syncHeader();
    global.dispatchEvent(new CustomEvent('mertani:cart', { detail: getCart() }));
  }

  function addToCart(product, qty) {
    var items = getCart();
    var amount = Math.min(99, Math.max(1, Math.floor(Number(qty) || 1)));
    var found = items.find(function (i) { return i.id === product.id; });
    if (found) {
      found.qty = Math.min(99, found.qty + amount);
    } else {
      items.push({
        id: product.id,
        qty: amount,
        snapshot: {
          name: product.name || '',
          price: Number(product.price) || 0,
          image: product.image || '',
          unit: product.unit || 'unit',
          weightGrams: Math.max(100, Math.floor(Number(product.weightGrams) || 1000))
        }
      });
    }
    saveCart(items);
    return items;
  }

  function updateQty(id, qty) {
    var items = getCart();
    var found = items.find(function (i) { return i.id === id; });
    if (!found) return items;
    var next = Math.floor(Number(qty) || 0);
    if (next < 1) return removeFromCart(id);
    found.qty = Math.min(99, next);
    saveCart(items);
    return items;
  }

  function removeFromCart(id) {
    var items = getCart().filter(function (i) { return i.id !== id; });
    saveCart(items);
    return items;
  }

  function clearCart() {
    saveCart([]);
    clearCheckoutClientId();
  }

  function cartCount() {
    return getCart().reduce(function (sum, i) { return sum + i.qty; }, 0);
  }

  /** Gabungkan keranjang lokal dengan harga/stok terbaru dari backend. */
  function cartLines(products) {
    return getCart().map(function (item) {
      var product = (products || []).find(function (p) { return p.id === item.id; });
      var snapshot = item.snapshot || {};
      if (!product || product.active === false) {
        return {
          id: item.id, qty: item.qty, product: null, snapshot: snapshot,
          name: snapshot.name || 'Produk tidak tersedia', image: snapshot.image || '',
          price: 0, lineTotal: 0, available: false, missing: true,
          issue: 'Produk tidak lagi tersedia.'
        };
      }
      var changed = Number(snapshot.price || 0) !== Number(product.price);
      var enough = Number(product.stock) >= item.qty;
      return {
        id: item.id, qty: item.qty, product: product, snapshot: snapshot,
        name: product.name, image: product.image || snapshot.image || '',
        price: Number(product.price), lineTotal: Number(product.price) * item.qty,
        changed: changed, available: enough, missing: false,
        issue: !enough ? 'Stok tersedia ' + product.stock + ', sesuaikan jumlah.' : (changed ? 'Harga berubah dari ' + money(snapshot.price) + ' menjadi ' + money(product.price) + '.' : '')
      };
    });
  }

  function cartTotals(lines) {
    var available = (lines || []).filter(function (l) { return l.product && l.available; });
    return {
      items: available.reduce(function (sum, l) { return sum + l.qty; }, 0),
      total: available.reduce(function (sum, l) { return sum + l.lineTotal; }, 0),
      blocked: (lines || []).some(function (l) { return !l.available; })
    };
  }

  function placeholder(name) {
    var initial = String(name || 'M').trim().charAt(0).toUpperCase() || 'M';
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="450">' +
      '<rect width="600" height="450" fill="#e8f7ef"/>' +
      '<circle cx="300" cy="180" r="72" fill="#009345" opacity=".14"/>' +
      '<text x="300" y="215" text-anchor="middle" font-family="Inter,sans-serif" font-size="92" font-weight="bold" fill="#009345">' + esc(initial) + '</text>' +
      '<text x="300" y="330" text-anchor="middle" font-family="Inter,sans-serif" font-size="24" fill="#056fb5">MERTANI</text></svg>';
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  function imageOf(product) {
    return (product && product.image) || placeholder(product && product.name);
  }

  /** Status stok yang dipakai bersama oleh semua kartu produk dan modal detail. */
  function stockLabel(product) {
    var stock = Number(product && product.stock) || 0;
    if (stock <= 0) {
      return '<span class="stock out"><i data-lucide="x-circle" width="13" height="13"></i> Stok habis</span>';
    }
    if (stock <= 10) {
      return '<span class="stock low"><i data-lucide="alert-triangle" width="13" height="13"></i> Sisa ' + stock + '</span>';
    }
    return '<span class="stock"><i data-lucide="check-circle-2" width="13" height="13"></i> Stok ' + stock + '</span>';
  }

  /** Satu definisi kartu produk untuk Home dan halaman Produk. */
  function productCard(product) {
    var out = Number(product.stock) <= 0 || product.active === false;
    return '<article class="product-card">' +
      '<div class="product-media">' +
        '<img src="' + esc(imageOf(product)) + '" alt="' + esc(product.name) + '" loading="lazy">' +
        (product.isPromo === true && Number(product.originalPrice) > Number(product.price) ? '<span class="category-tag" style="position:absolute;top:10px;right:9px;z-index:2;padding:7px 11px;border:2px solid #fff;border-radius:999px;background:linear-gradient(135deg,#ff7a18 0%,#f52245 55%,#c80036 100%);color:#fff;font-size:11px;font-weight:900;letter-spacing:.35px;line-height:1;white-space:nowrap;transform:rotate(7deg);box-shadow:0 3px 0 #a80e32,0 5px 12px rgba(120,0,30,.28);text-shadow:0 1px 2px rgba(0,0,0,.2);">🔥 DISKON ' + Math.round((1 - Number(product.price) / Number(product.originalPrice)) * 100) + '% 🔥</span>' : '') +
        (out ? '<div class="out-overlay">STOK HABIS</div>' : '') +
      '</div>' +
      '<div class="product-body">' +
        '<span class="category-tag">' + esc(product.category || 'Lainnya') + '</span>' +
        '<h3>' + esc(product.name) + '</h3>' +
        '<div class="product-price">' + money(product.price) + (Number(product.originalPrice) > Number(product.price) ? ' <del style="font-size:12px;color:#87928c;font-weight:500;">' + money(product.originalPrice) + '</del>' : '') + '</div>' +
        '<div class="product-unit">per ' + esc(product.unit || 'unit') + '</div>' +
        '<div class="product-foot">' + stockLabel(product) +
          '<button class="btn btn-primary btn-sm" type="button" data-add="' + esc(product.id) + '"' + (out ? ' disabled' : '') + '>' +
            (out ? 'Habis' : 'Tambah') + '</button>' +
        '</div>' +
        '<button class="link-danger" type="button" data-detail="' + esc(product.id) + '">Lihat detail</button>' +
      '</div>' +
    '</article>';
  }

  /**
   * Pasang katalog ke halaman. Dipakai oleh /toko/ dan /toko/produk/ supaya
   * pencarian, filter, sorting, detail, dan keranjang berperilaku identik.
   */
  function mountCatalog(config) {
    var cfg = config || {};
    var products = Array.isArray(cfg.products) ? cfg.products : [];
    var initialQ = '';
    var initialCategory = 'Semua';
    function normalizeCategory(value) {
      var normalized = String(value == null ? '' : value)
        .normalize('NFKC')
        .replace(/\\s+/g, ' ')
        .trim()
        .toLocaleLowerCase('id-ID');
      if (normalized === 'benih dan bibit' || normalized === 'benih/bibit') return 'benih';
      if (normalized === 'alat-alat pertanian') return 'alat pertanian';
      return normalized;
    }
    try {
      var params = new URLSearchParams(location.search);
      initialQ = (params.get('q') || '').trim();
      var requestedCategory = (params.get('kategori') || '').trim();
      // Cocokkan nama kategori secara konsisten meski ada perbedaan kapitalisasi/spasi.
      if (requestedCategory) {
        var matchedCategory = products.find(function (p) {
          return p.active !== false && normalizeCategory(p.category || 'Lainnya') === normalizeCategory(requestedCategory);
        });
        if (matchedCategory) initialCategory = String(matchedCategory.category || 'Lainnya').trim();
      }
    } catch (e) { initialQ = ''; initialCategory = 'Semua'; }
    var state = { q: initialQ, category: initialCategory, sort: 'name-asc' };
    var searchTimer = null;

    function el(id) { return document.getElementById(id); }
    function activeProducts() {
      return products.filter(function (p) { return p.active !== false; });
    }

    function renderFeatured() {
      var grid = el(cfg.featuredGrid || 'featuredGrid');
      if (!grid) return;
      var featuredProducts = activeProducts().filter(function (p) { return !cfg.promoOnly || p.isPromo === true; });
      var list = featuredProducts.slice(0, Number(cfg.featuredCount) || 4);
      grid.innerHTML = list.length
        ? list.map(productCard).join('')
        : '<div class="empty-state">Produk unggulan belum tersedia.</div>';
      icons();
    }

    function syncCatalogSectionOrder() {
      var featuredGrid = el(cfg.featuredGrid || 'featuredGrid');
      var productGrid = el(cfg.productGrid || 'productGrid');
      if (!featuredGrid || !productGrid) return;
      var featuredSection = featuredGrid.closest('section');
      var catalogSection = productGrid.closest('section');
      if (!featuredSection || !catalogSection || !featuredSection.parentNode) return;
      var parent = featuredSection.parentNode;
      var heading = catalogSection.querySelector('.section-head h2');
      var selected = state.category !== 'Semua';
      // Best Seller hanya ditampilkan saat kategori Semua dipilih.
      featuredSection.hidden = selected;
      if (selected) {
        // Kategori terpilih menjadi section utama tanpa menampilkan Best Seller.
        parent.insertBefore(catalogSection, featuredSection);
        if (heading) heading.textContent = 'Produk ' + state.category;
        catalogSection.setAttribute('data-selected-category-view', 'true');
      } else {
        parent.insertBefore(featuredSection, catalogSection);
        if (heading) heading.textContent = 'Seluruh Produk';
        catalogSection.removeAttribute('data-selected-category-view');
      }
    }

    function revealSelectedCategory() {
      if (state.category === 'Semua') return;
      var productGrid = el(cfg.productGrid || 'productGrid');
      var catalogSection = productGrid && productGrid.closest('section');
      if (!catalogSection) return;
      // Saat datang dari kategori di homepage, arahkan pengguna langsung ke daftar kategori tersebut.
      global.requestAnimationFrame(function () {
        catalogSection.scrollIntoView({ behavior: 'auto', block: 'start' });
      });
    }

    function categories() {
      return ['Semua'].concat(["Produk Pertanian","Pupuk","Benih dan Bibit","Peralatan Pertanian","Perlengkapan Pertanian","Produk Peternakan","Produk Perikanan","Produk Hewan Peliharaan"]);
    }
    function renderCategories() {
      var cats = categories();
      var chips = el(cfg.categoryChips || 'categoryChips');
      if (chips) {
        chips.innerHTML = cats.map(function (c) {
          return '<button class="chip' + (c === state.category ? ' active' : '') + '" type="button" data-cat="' + esc(c) + '">' + esc(c) + '</button>';
        }).join('');
      }
      var select = el(cfg.categoryFilter || 'categoryFilter');
      if (select) {
        select.innerHTML = cats.map(function (c) {
          return '<option value="' + esc(c) + '"' + (c === state.category ? ' selected' : '') + '>' +
            esc(c === 'Semua' ? 'Semua kategori' : c) + '</option>';
        }).join('');
      }
    }

    function filtered() {
      var q = state.q.trim().toLowerCase();
      var list = activeProducts().filter(function (p) {
        if (cfg.promoOnly && p.isPromo !== true) return false;
        if (state.category !== 'Semua' && normalizeCategory(p.category || 'Lainnya') !== normalizeCategory(state.category)) return false;
        return !q || String(p.name).toLowerCase().indexOf(q) !== -1;
      });
      list.sort(function (a, b) {
        if (state.sort === 'name-desc') return String(b.name).localeCompare(String(a.name), 'id');
        if (state.sort === 'price-asc') return Number(a.price) - Number(b.price);
        if (state.sort === 'price-desc') return Number(b.price) - Number(a.price);
        return String(a.name).localeCompare(String(b.name), 'id');
      });
      return list;
    }

    function renderProducts() {
      var grid = el(cfg.productGrid || 'productGrid');
      if (!grid) return;
      var list = filtered();
      grid.innerHTML = list.length
        ? list.map(productCard).join('')
        : '<div class="empty-state">Tidak ada produk yang cocok dengan pencarian atau filter ini.</div>';
      var info = el(cfg.resultInfo || 'resultInfo');
      if (info) info.textContent = list.length + ' produk ditemukan';
      icons();
    }

    function openDetail(id) {
      var product = products.find(function (p) { return p.id === id; });
      var body = el(cfg.detailBody || 'detailBody');
      var modal = el(cfg.detailModal || 'detailModal');
      if (!product) return;
      if (!body || !modal) {
        location.href = '/toko/produk/?detail=' + encodeURIComponent(product.id);
        return;
      }
      var out = Number(product.stock) <= 0 || product.active === false;
      body.innerHTML =
        '<img class="detail-img" src="' + esc(imageOf(product)) + '" alt="' + esc(product.name) + '">' +
        '<span class="category-tag">' + esc(product.category || 'Lainnya') + '</span>' +
        '<h3 style="margin:6px 0 8px;font-size:21px;">' + esc(product.name) + '</h3>' +
        '<div class="product-price">' + money(product.price) + ' <span class="product-unit">/ ' + esc(product.unit || 'unit') + '</span></div>' +
        '<div style="margin:12px 0;">' + stockLabel(product) + '</div>' +
        '<p style="font-size:13px;color:var(--muted);">Harga dan stok mengikuti data penjualan Toko Pertanian MERTANI. Produk habis tidak dapat dipesan.</p>' +
        '<button class="btn btn-primary btn-block" type="button" data-add="' + esc(product.id) + '"' + (out ? ' disabled' : '') + '>' +
          (out ? 'Stok Habis' : 'Tambah ke Keranjang') + '</button>';
      modal.classList.remove('hide');
      icons();
      track('view_item', {
        product_id: product.id,
        product_name: product.name,
        category: product.category || 'Lainnya',
        value: Number(product.price) || 0
      });
    }

    function handleAdd(id) {
      var product = products.find(function (p) { return p.id === id; });
      if (!product || Number(product.stock) <= 0 || product.active === false) {
        toast('Maaf, stok produk habis.', 'error');
        return;
      }
      var current = getCart().find(function (i) { return i.id === id; });
      if (current && current.qty >= Number(product.stock)) {
        toast('Jumlah di keranjang sudah mencapai stok tersedia.', 'error');
        return;
      }
      addToCart(product, 1);
      track('add_to_cart', {
        product_id: product.id,
        product_name: product.name,
        category: product.category || 'Lainnya',
        value: Number(product.price) || 0
      });
      toast(product.name + ' ditambahkan ke keranjang.');
    }

    document.addEventListener('click', function (event) {
      var add = event.target.closest('[data-add]');
      if (add) { handleAdd(add.getAttribute('data-add')); return; }
      var detail = event.target.closest('[data-detail]');
      if (detail) { openDetail(detail.getAttribute('data-detail')); return; }
      var chip = event.target.closest('[data-cat]');
      if (chip) {
        state.category = chip.getAttribute('data-cat');
        renderCategories();
        renderFeatured();
        renderProducts();
        syncCatalogSectionOrder();
        track('category_click', { category: state.category });
      }
    });

    var search = el(cfg.searchInput || 'searchInput');
    if (search) {
      if (state.q && !search.value) search.value = state.q;
      search.addEventListener('input', function (e) {
      state.q = e.target.value;
      renderFeatured();
      renderProducts();
      clearTimeout(searchTimer);
      var query = state.q.trim();
      if (query.length >= 2) {
        searchTimer = setTimeout(function () {
          track('search', { query: query.slice(0, 120), results: filtered().length });
        }, 500);
      }
      });
    }
    var filter = el(cfg.categoryFilter || 'categoryFilter');
    if (filter) filter.addEventListener('change', function (e) {
      state.category = e.target.value;
      renderCategories();
      renderFeatured();
      renderProducts();
      syncCatalogSectionOrder();
      track('category_click', { category: state.category });
    });
    var sort = el(cfg.sortSelect || 'sortSelect');
    if (sort) sort.addEventListener('change', function (e) { state.sort = e.target.value; renderProducts(); });

    var close = el(cfg.closeDetail || 'closeDetail');
    if (close) close.addEventListener('click', function () {
      var modal = el(cfg.detailModal || 'detailModal');
      if (modal) modal.classList.add('hide');
    });
    var modal = el(cfg.detailModal || 'detailModal');
    if (modal) modal.addEventListener('click', function (e) {
      if (e.target === modal) modal.classList.add('hide');
    });

    var detailOpenedFromQuery = false;
    function openDetailFromQuery() {
      if (detailOpenedFromQuery) return;
      var params = new URLSearchParams(location.search);
      var detailId = params.get('detail');
      if (!detailId) return;
      var product = products.find(function (p) { return p.id === detailId; });
      var modal = el(cfg.detailModal || 'detailModal');
      var body = el(cfg.detailBody || 'detailBody');
      if (!product || !modal || !body) return;
      detailOpenedFromQuery = true;
      openDetail(detailId);
    }

    function renderAll() { renderFeatured(); renderCategories(); renderProducts(); syncCatalogSectionOrder(); }
    renderAll();
    revealSelectedCategory();
    openDetailFromQuery();

    return {
      setProducts: function (list) { products = Array.isArray(list) ? list : []; renderAll(); openDetailFromQuery(); },
      render: renderAll
    };
  }

  function initWhatsapp() {
    if (document.querySelector('[data-whatsapp-float]')) return;
    var link = document.createElement('a');
    link.className = 'wa-float';
    link.setAttribute('data-whatsapp-float', '');
    link.href = WHATSAPP_URL;
    link.target = '_blank';
    link.rel = 'noopener';
    link.setAttribute('aria-label', 'Chat WhatsApp Toko Pertanian MERTANI');
    link.innerHTML =
      '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="currentColor">' +
      '<path d="M12.04 2C6.5 2 2.1 6.4 2.1 11.94c0 1.86.52 3.68 1.5 5.27L2 22l4.93-1.55a10.1 10.1 0 0 0 4.83 1.2h.01c5.53 0 10.03-4.5 10.03-10.04C21.8 6.4 17.3 2 12.04 2Zm0 18.35a8.3 8.3 0 0 1-4.22-1.15l-.3-.18-3.07.96.99-2.99-.2-.31a8.2 8.2 0 0 1-1.26-4.38c0-4.56 3.71-8.26 8.27-8.26 2.2 0 4.27.86 5.83 2.42a8.2 8.2 0 0 1 2.41 5.83c0 4.56-3.7 8.26-8.45 8.26Zm4.54-6.17c-.25-.13-1.46-.72-1.69-.8-.23-.08-.4-.13-.57.13-.17.25-.65.8-.8.97-.14.17-.29.19-.54.06-.25-.12-1.05-.39-2-1.23-.74-.45-1.25-1-1.39-1.25-.15-.25-.16-.49-.03-.67.12-.17.25-.42.38-.63.13-.21.17-.38.25-.59.08-.21.04-.38-.02-.55-.06-.17-.57-1.38-.78-1.89-.2-.5-.41-.43-.57-.44h-.48c-.17 0-.44.06-.67.31-.23.25-.88.86-.88 2.1s.9 2.44 1.03 2.61c.13.17 1.77 2.7 4.3 3.79.6.26 1.07.42 1.43.54.6.19 1.15.16 1.58.1.48-.07 1.46-.6 1.67-1.17.21-.58.21-1.07.15-1.18-.06-.1-.23-.17-.48-.29Z"/>' +
      '</svg><span class="wa-float-label">Ingin bertanya? Chat kami saja!</span>';
    document.body.appendChild(link);
  }

  function markActiveNav() {
    var path = String(location.pathname || '').replace(/\/+$/, '') || '/toko';
    var key = path === '/toko' || path === '/toko/'
      ? 'home'
      : path === '/toko/produk' ? 'produk'
      : path === '/toko/tentang-kami' ? 'tentang'
      : path === '/toko/cek-ongkir' ? 'ongkir' : '';
    if (!key) return;
    document.querySelectorAll('[data-nav]').forEach(function (link) {
      link.classList.toggle('active', link.getAttribute('data-nav') === key);
    });
  }

  function checkoutClientId() {
    var id = sessionStorage.getItem(CHECKOUT_KEY);
    if (!id) {
      id = (global.crypto && crypto.randomUUID) ? crypto.randomUUID() : ('ckt-' + Date.now() + '-' + Math.random().toString(36).slice(2));
      sessionStorage.setItem(CHECKOUT_KEY, id);
    }
    return id;
  }

  function clearCheckoutClientId() {
    sessionStorage.removeItem(CHECKOUT_KEY);
  }

  function toast(message, variant) {
    var wrap = document.querySelector('.toast-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'toast-wrap';
      document.body.appendChild(wrap);
    }
    var el = document.createElement('div');
    el.className = 'toast' + (variant === 'error' ? ' error' : '');
    el.textContent = message;
    wrap.appendChild(el);
    setTimeout(function () { el.remove(); }, 4200);
  }

  function icons() {
    try { if (global.lucide) global.lucide.createIcons(); } catch (e) { /* opsional */ }
  }

  function syncHeader() {
    var count = cartCount();
    document.querySelectorAll('[data-cart-count]').forEach(function (el) {
      el.textContent = String(count);
      el.classList.toggle('hide', count < 1);
    });
  }

  /** Indikator pesanan yang perlu ditindaklanjuti; hanya untuk pelanggan login. */
  function syncOrderBadge() {
    fetchMe().then(function (user) {
      if (!user || user.role !== 'customer') return;
      return fetchOrders().then(function (orders) {
        var actionable = orders.filter(function (order) {
          if (order.status === 'batal' || order.status === 'selesai') return false;
          return order.paymentStatus !== 'lunas' || order.status === 'sampai';
        }).length;
        document.querySelectorAll('[data-order-count]').forEach(function (el) {
          el.textContent = String(actionable > 9 ? '9+' : actionable);
          el.classList.toggle('hide', actionable < 1);
        });
      });
    }).catch(function () { /* badge opsional */ });
  }

  function footerYear() {
    document.querySelectorAll('[data-year]').forEach(function (el) {
      el.textContent = String(new Date().getFullYear());
    });
  }

  function initMobileNav() {
    var btn = document.querySelector('[data-menu-btn]');
    var nav = document.querySelector('[data-mobile-nav]');
    if (!btn || !nav) return;
    btn.addEventListener('click', function () { nav.classList.toggle('hide'); });
    nav.querySelectorAll('a').forEach(function (a) {
      a.addEventListener('click', function () { nav.classList.add('hide'); });
    });
  }

  function initShared() {
    syncHeader();
    syncOrderBadge();
    footerYear();
    initMobileNav();
    markActiveNav();
    initWhatsapp();
    icons();
    global.addEventListener('mertani:cart', syncHeader);

    document.addEventListener('click', function (event) {
      var target = event.target && event.target.closest
        ? event.target.closest('a[href^="https://wa.me/"]')
        : null;
      if (target) {
        track('whatsapp_click', {
          source: target.hasAttribute('data-whatsapp-float') ? 'floating' : 'link'
        });
      }
    });

    initConfig().then(function () {
      if (!pageViewTracked) {
        pageViewTracked = true;
        track('page_view', {}, { pageView: true });
      }
    });
  }

  global.Mertani = {
    CART_KEY: CART_KEY,
    WHATSAPP_URL: WHATSAPP_URL,
    MAPS_SEARCH_URL: MAPS_SEARCH_URL,
    money: money, esc: esc, api: api, waLink: waLink,
    fetchCatalog: fetchCatalog, fetchMe: fetchMe,
    fetchPaymentMethods: fetchPaymentMethods, fetchOrders: fetchOrders, createOrder: createOrder,
    uploadPaymentProof: uploadPaymentProof,
    fetchOrderDetail: fetchOrderDetail, orderAction: orderAction, createReview: createReview,
    retryNotification: retryNotification, shippingDestinations: shippingDestinations,
    shippingCheck: shippingCheck,
    getCart: getCart, saveCart: saveCart, addToCart: addToCart, updateQty: updateQty,
    removeFromCart: removeFromCart, clearCart: clearCart, cartCount: cartCount,
    cartLines: cartLines, cartTotals: cartTotals,
    placeholder: placeholder, imageOf: imageOf,
    stockLabel: stockLabel, productCard: productCard, mountCatalog: mountCatalog,
    checkoutClientId: checkoutClientId, clearCheckoutClientId: clearCheckoutClientId,
    track: track, initConfig: initConfig, getConfig: getConfig,
    saveShippingQuote: saveShippingQuote, getShippingQuote: getShippingQuote,
    clearShippingQuote: clearShippingQuote, cartWeightGrams: cartWeightGrams,
    toast: toast, icons: icons, syncHeader: syncHeader, initShared: initShared
  };
})(window);
