/**
 * AgriShop — Lapisan data bersama untuk halaman Customer & Admin
 * Disimpan di localStorage (demo statis, tanpa server).
 */
(function (global) {
  'use strict';

  const KEY = 'agrisuite_shop_v2';
  const ADMIN_KEY = 'agrisuite_admin_session_v1';
  const ACCOUNTS_KEY = 'agrisuite_accounts_v1';
  const STAFF_SESSION_KEY = 'agrisuite_staff_session_v2';
  const CUSTOMER_SESSION_KEY = 'agrisuite_customer_session_v2';
  const ADMIN_EMAIL = 'admin@tokotani.id';
  const DEMO_ADMIN = { username: 'admin', email: ADMIN_EMAIL, password: 'admin123' };

  const SEED_PRODUCTS = [
    /* Katalog kosong; isi melalui pengelolaan produk. */];

  const rupiah = (n) => 'Rp ' + Math.round(Number(n) || 0).toLocaleString('id-ID');
  const pad = (n) => String(n).padStart(2, '0');
  const nowIso = () => new Date().toISOString();

  function seed() { return { version: 1, products: [], orders: [], counter: 1 }; }

  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) {
        const fresh = seed();
        localStorage.setItem(KEY, JSON.stringify(fresh));
        return fresh;
      }
      const data = JSON.parse(raw);
      if (!data || !Array.isArray(data.products)) throw new Error('invalid');
      if (!Array.isArray(data.orders)) data.orders = [];
      const isSeedProduct = (p) => /^PRD-20(?:0[1-9]|[1-7]\d|80)$/.test(String(p && p.id || ''));
      const cleanProducts = data.products.filter((p) => !isSeedProduct(p));
      const cleanOrders = data.orders.filter((o) => !/^ord_seed_\d+$/.test(String(o && o.id || '')));
      if (cleanProducts.length !== data.products.length || cleanOrders.length !== data.orders.length) {
        data.products = cleanProducts;
        data.orders = cleanOrders;
        save(data);
      }
      if (!data.counter) data.counter = data.orders.length + 1;
      return data;
    } catch (e) {
      const fresh = seed();
      localStorage.setItem(KEY, JSON.stringify(fresh));
      return fresh;
    }
  }

  function save(data) {
    localStorage.setItem(KEY, JSON.stringify(data));
    try {
      const ch = new BroadcastChannel('agrisuite_shop_sync');
      ch.postMessage({ type: 'SHOP_UPDATED', at: Date.now() });
      ch.close();
    } catch (e) { /* BroadcastChannel opsional */ }
    global.dispatchEvent(new CustomEvent('agrishop:updated', { detail: data }));
    return data;
  }

  function onChange(cb) {
    window.addEventListener('storage', (e) => { if (e.key === KEY) cb(load()); });
    window.addEventListener('agrishop:updated', (e) => cb(e.detail));
    try {
      const ch = new BroadcastChannel('agrisuite_shop_sync');
      ch.onmessage = () => cb(load());
    } catch (e) { /* ignore */ }
  }

  function nextOrderCode(data) {
    const d = new Date();
    const code = `AGS-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${String(data.counter).padStart(3, '0')}`;
    data.counter += 1;
    return code;
  }

  /** Buat pesanan; memotong stok produk. */
  function createOrder({ customer, items, note, payment }) {
    const data = load();
    if (!items || !items.length) throw new Error('Keranjang kosong');

    const lines = items.map((it) => {
      const p = data.products.find((x) => x.id === it.id);
      if (!p || !p.active) throw new Error('Produk tidak tersedia: ' + it.id);
      if (p.stock < it.qty) throw new Error(`Stok ${p.name} hanya ${p.stock}`);
      return { id: p.id, name: p.name, price: p.price, qty: it.qty, unit: p.unit, subtotal: p.price * it.qty };
    });

    const total = lines.reduce((s, l) => s + l.subtotal, 0);
    const order = {
      id: 'ord_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      code: nextOrderCode(data),
      customer: {
        name: (customer.name || '').trim(),
        email: (customer.email || '').trim().toLowerCase(),
        phone: (customer.phone || '').trim(),
        address: (customer.address || '').trim()
      },
      note: (note || '').trim(),
      payment: payment || 'cod',
      items: lines,
      total,
      status: 'baru',
      createdAt: nowIso(),
      history: [{ status: 'baru', at: nowIso() }]
    };

    lines.forEach((l) => {
      const p = data.products.find((x) => x.id === l.id);
      if (p) p.stock = Math.max(0, p.stock - l.qty);
    });
    data.orders.unshift(order);
    save(data);
    return order;
  }

  function updateOrderStatus(orderId, status) {
    const data = load();
    const o = data.orders.find((x) => x.id === orderId);
    if (!o) return null;
    if (o.status === 'batal' && status !== 'batal') return o; // stok sudah dikembalikan
    if (status === 'batal' && o.status !== 'batal') {
      o.items.forEach((l) => {
        const p = data.products.find((x) => x.id === l.id);
        if (p) p.stock += l.qty;
      });
    }
    o.status = status;
    o.history = o.history || [];
    o.history.push({ status, at: nowIso() });
    save(data);
    return o;
  }

  function upsertProduct(product) {
    const data = load();
    const idx = data.products.findIndex((p) => p.id === product.id);
    if (idx >= 0) data.products[idx] = { ...data.products[idx], ...product };
    else {
      data.products.push({
        id: product.id || 'PRD-' + Date.now().toString().slice(-6),
        sku: product.sku || 'SKU-' + Date.now().toString().slice(-5),
        name: product.name,
        category: product.category || 'Lainnya',
        price: Number(product.price) || 0,
        unit: product.unit || 'unit',
        stock: Number(product.stock) || 0,
        image: product.image || 'https://placehold.co/600x450/278b4d/ffffff?text=' + encodeURIComponent(product.name || 'Produk'),
        active: product.active !== false
      });
    }
    save(data);
  }

  function toggleProduct(id, active) {
    const data = load();
    const p = data.products.find((x) => x.id === id);
    if (p) { p.active = active; save(data); }
  }

  function resetDemo() {
    const fresh = seed();
    save(fresh);
    return fresh;
  }

  function stats(data) {
    data = data || load();
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const valid = data.orders.filter((o) => o.status !== 'batal');
    const revenue = valid.reduce((s, o) => s + o.total, 0);
    const todayOrders = valid.filter((o) => new Date(o.createdAt) >= today);
    const lowStock = data.products.filter((p) => p.active && p.stock <= 10);
    return {
      orders: data.orders.length,
      baru: data.orders.filter((o) => o.status === 'baru').length,
      diproses: data.orders.filter((o) => o.status === 'diproses').length,
      selesai: data.orders.filter((o) => o.status === 'selesai').length,
      batal: data.orders.filter((o) => o.status === 'batal').length,
      revenue,
      todayRevenue: todayOrders.reduce((s, o) => s + o.total, 0),
      todayCount: todayOrders.length,
      lowStock,
      products: data.products.filter((p) => p.active).length
    };
  }

  const STATUS_META = {
    baru: { label: 'Baru', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
    diproses: { label: 'Diproses', cls: 'bg-blue-50 text-blue-700 border-blue-200' },
    disiapkan: { label: 'Disiapkan Gudang', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
    dikemas: { label: 'Dikemas', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
    siap_dikirim: { label: 'Siap dikirim', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
    dikirim: { label: 'Dikirim', cls: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
    dalam_perjalanan: { label: 'Dalam perjalanan', cls: 'bg-blue-50 text-blue-700 border-blue-200' },
    sampai: { label: 'Sudah sampai', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
    selesai: { label: 'Selesai', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
    batal: { label: 'Dibatalkan', cls: 'bg-rose-50 text-rose-700 border-rose-200' }
  };

  function login(username, password) {
    if (username.trim().toLowerCase() === DEMO_ADMIN.username && password === DEMO_ADMIN.password) {
      sessionStorage.setItem(ADMIN_KEY, JSON.stringify({ user: DEMO_ADMIN.username, at: Date.now() }));
      return true;
    }
    return false;
  }
  function isLoggedIn() {
    try { return !!JSON.parse(sessionStorage.getItem(ADMIN_KEY) || 'null'); } catch (e) { return false; }
  }
  function logout() { sessionStorage.removeItem(ADMIN_KEY); }

  /* ------------------------------------------------------------------ */
  /* Akun & sesi terpadu (customer + admin)                              */
  /* ------------------------------------------------------------------ */
  const hash = (s) => btoa(unescape(encodeURIComponent('agrishop:' + s)));

  function isAdminEmail(email) {
    return String(email || '').trim().toLowerCase() === ADMIN_EMAIL;
  }

  function accounts() {
    try { return JSON.parse(localStorage.getItem(ACCOUNTS_KEY) || '[]'); } catch (e) { return []; }
  }
  function saveAccounts(list) { localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(list)); }

  function register({ name, email, phone, password }) {
    name = (name || '').trim();
    email = (email || '').trim().toLowerCase();
    phone = (phone || '').trim();
    if (!name || !email || !phone || !password) throw new Error('Semua kolom wajib diisi.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Format email tidak valid.');
    if (password.length < 6) throw new Error('Password minimal 6 karakter.');
    if (isAdminEmail(email)) throw new Error('Email tersebut khusus admin toko. Silakan masuk lewat tab admin.');
    const list = accounts();
    if (list.some((a) => a.email === email)) throw new Error('Email sudah terdaftar. Silakan masuk.');
    const acc = { name, email, phone, password: hash(password), createdAt: nowIso() };
    list.push(acc); saveAccounts(list);
    setSession({ role: 'customer', name, email, phone });
    return acc;
  }

  function loginAccount(email, password) {
    email = (email || '').trim().toLowerCase();
    if (!email || !password) throw new Error('Email dan password wajib diisi.');
    if (isAdminEmail(email)) {
      if (password !== DEMO_ADMIN.password) throw new Error('Password admin salah.');
      setSession({ role: 'admin', name: 'Admin Toko Tani', email });
      return { role: 'admin', name: 'Admin Toko Tani', email };
    }
    const acc = accounts().find((a) => a.email === email);
    if (!acc) throw new Error('Email belum terdaftar. Silakan daftar terlebih dahulu.');
    if (acc.password !== hash(password)) throw new Error('Password salah.');
    setSession({ role: 'customer', name: acc.name, email: acc.email, phone: acc.phone });
    return { role: 'customer', name: acc.name, email: acc.email, phone: acc.phone };
  }

  function setSession(session) {
    const isCustomer = session && session.role === 'customer';
    localStorage.setItem(isCustomer ? CUSTOMER_SESSION_KEY : STAFF_SESSION_KEY, JSON.stringify({ ...session, at: Date.now() }));
  }
  function getSession() {
    const key = location.pathname.indexOf('/toko') === 0 ? CUSTOMER_SESSION_KEY : STAFF_SESSION_KEY;
    try {
      const s = JSON.parse(localStorage.getItem(key) || 'null');
      if (s && s.role === 'cashier') {
        s.erp_role = s.erp_role || 'cashier';
        s.role = 'warehouse';
        s.redirect = '/page/gudang/';
        localStorage.setItem(key, JSON.stringify(s));
      }
      return s && s.role ? s : null;
    } catch (e) { return null; }
  }
  function clearSession(type) {
    localStorage.removeItem(type === 'customer' ? CUSTOMER_SESSION_KEY : STAFF_SESSION_KEY);
  }

  /* ------------------------------------------------------------------ */
  /* Akun ERP (owner / kasir / gudang) melalui backend                   */
  /* ------------------------------------------------------------------ */
  const STAFF_LANDING = {
    owner: '/page/erp/',
    admin: '/page/erp/',
    cashier: '/page/gudang/',
    warehouse: '/page/gudang/',
    customer: '/toko/'
  };

  function landingFor(role) { return STAFF_LANDING[role] || '/toko/'; }

  async function apiRequest(path, options) {
    const opts = Object.assign({ credentials: 'same-origin' }, options || {});
    if (opts.body && typeof opts.body !== 'string') {
      opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(path, opts);
    let data = {};
    try { data = await res.json(); } catch (e) { data = {}; }
    if (!res.ok) throw new Error(data.error || data.message || 'Permintaan gagal. Status ' + res.status);
    return data;
  }

  /* ------------------------------------------------------------------ */
  /* Toko (Customer) — autentikasi & data melalui backend yang sama     */
  /* ------------------------------------------------------------------ */

  async function customerMe() {
    try {
      const data = await apiRequest('/api/customer/me', { method: 'GET' });
      if (!data.user) return null;
      setSession({ role: 'customer', name: data.user.name, email: data.user.email, phone: data.user.phone, id: data.user.id });
      return data.user;
    } catch (e) {
      return null;
    }
  }

  async function loginCustomer(email, password) {
    const data = await apiRequest('/api/customer/login', {
      method: 'POST',
      body: { email, password }
    });
    const u = data.user;
    setSession({ role: 'customer', name: u.name, email: u.email, phone: u.phone, id: u.id });
    return u;
  }

  /** Cek ketersediaan email/telepon sebelum submit; backend tetap memeriksa ulang. */
  async function checkCustomerAvailability({ email, phone }) {
    return apiRequest('/api/customer/check-availability', {
      method: 'POST',
      body: { email: email || '', phone: phone || '' }
    });
  }

  async function registerCustomer({ name, email, phone, password }) {
    const data = await apiRequest('/api/customer/register', {
      method: 'POST',
      body: { name, email, phone, password }
    });
    const u = data.user;
    setSession({ role: 'customer', name: u.name, email: u.email, phone: u.phone, id: u.id });
    return u;
  }

  async function logoutCustomer() {
    try { await apiRequest('/api/customer/logout', { method: 'POST' }); } catch (e) { /* abaikan */ }
    clearSession('customer');
  }

  /** Ambil katalog dari backend (sumber yang dipakai Gudang). */
  async function fetchCatalog() {
    const data = await apiRequest('/api/catalog', { method: 'GET' });
    return Array.isArray(data.products) ? data.products : [];
  }

  /** Simpan katalog dari halaman utama (Gudang) ke backend. */
  async function pushCatalog(products) {
    if (!Array.isArray(products)) return null;
    try {
      const data = await apiRequest('/api/catalog', { method: 'PUT', body: { products } });
      return data.products || null;
    } catch (e) {
      return null; // halaman tetap jalan walau backend sedang offline
    }
  }

  async function fetchOrders() {
    const data = await apiRequest('/api/orders', { method: 'GET' });
    return Array.isArray(data.orders) ? data.orders : [];
  }

  async function createOrderRemote(payload) {
    const data = await apiRequest('/api/orders', { method: 'POST', body: payload });
    return data.order;
  }

  async function updateOrderStatusRemote(id, status) {
    const data = await apiRequest('/api/orders/' + encodeURIComponent(id), { method: 'PATCH', body: { status } });
    return data.order;
  }

  async function orderActionRemote(id, action, payload = {}) {
    const data = await apiRequest('/api/orders/' + encodeURIComponent(id) + '/action', {
      method: 'PATCH',
      body: Object.assign({ action }, payload)
    });
    return data.order;
  }

  async function updatePaymentStatusRemote(id, status) {
    const data = await apiRequest('/api/orders/' + encodeURIComponent(id) + '/payment', {
      method: 'PATCH',
      body: { status }
    });
    return data.order;
  }

  async function fetchPaymentMethods() {
    const data = await apiRequest('/api/payment-methods', { method: 'GET' });
    return Array.isArray(data.methods) ? data.methods : [];
  }

  async function recordPosSale(payload) {
    const data = await apiRequest('/api/pos/sales', { method: 'POST', body: payload });
    return data;
  }

  /** Cerminkan data backend ke cache localStorage lama (dipakai panel admin). */
  async function syncBackendSnapshot() {
    try {
      const [catalog, orders] = await Promise.all([
        apiRequest('/api/catalog', { method: 'GET' }),
        apiRequest('/api/orders', { method: 'GET' })
      ]);
      const data = load();
      data.products = Array.isArray(catalog.products) ? catalog.products : data.products;
      data.orders = Array.isArray(orders.orders) ? orders.orders : data.orders;
      save(data);
      return data;
    } catch (e) {
      return load();
    }
  }

  /** Login staf: role asli disimpan di erp_role, role 'admin' dipakai panel lama. */
  async function loginStaff(email, password, accountType) {
    const data = await apiRequest('/api/auth/login', {
      method: 'POST',
      body: { email, password, ...(accountType ? { accountType } : {}) }
    });
    const u = data.user;
    const sessionRole = u.role === 'owner' ? 'admin' : u.role;
    setSession({
      role: sessionRole,
      erp_role: u.role,
      name: u.name,
      email: u.email,
      redirect: u.redirect || landingFor(sessionRole)
    });
    return Object.assign({}, u, { role: sessionRole, redirect: u.redirect || landingFor(sessionRole) });
  }

  async function logoutAllAsync() {
    try { await apiRequest('/api/auth/logout', { method: 'POST' }); } catch (e) { /* abaikan */ }
    clearSession('staff');
    logout();
  }

  function logoutAll() {
    try {
      fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin', keepalive: true });
    } catch (e) { /* abaikan */ }
    clearSession('staff');
    logout();
  }

  /** Arahkan ke login bila sesi tidak sesuai; kembalikan sesi aktif. */
  function requireRole(role, nextPath) {
    const s = getSession();
    if (!s) {
      const next = encodeURIComponent(nextPath || location.pathname);
      const wantsCustomer = (Array.isArray(role) ? role : [role]).includes('customer');
      location.replace((wantsCustomer ? '/toko/login/' : '/page/login/') + '?next=' + next);
      return null;
    }
    const allowed = Array.isArray(role) ? role : [role];
    if (allowed.length && !allowed.includes(s.role)) {
      location.replace(landingFor(s.role));
      return null;
    }
    return s;
  }

  function ordersOf(email, phone) {
    const e = String(email || '').toLowerCase();
    const p = String(phone || '').replace(/\D/g, '');
    return load().orders.filter((o) => {
      const oe = (o.customer.email || '').toLowerCase();
      const op = (o.customer.phone || '').replace(/\D/g, '');
      return (e && oe === e) || (!oe && p && op === p);
    });
  }

  global.AgriShop = {
    KEY, DEMO_ADMIN, ADMIN_EMAIL, SEED_PRODUCTS, STATUS_META,
    rupiah, load, save, onChange, createOrder, updateOrderStatus,
    upsertProduct, toggleProduct, resetDemo, stats,
    login, isLoggedIn, logout,
    isAdminEmail, register, loginAccount, loginStaff, setSession, getSession, clearSession,
    logoutAll, logoutAllAsync, requireRole, landingFor, ordersOf,
    customerMe, loginCustomer, registerCustomer, checkCustomerAvailability, logoutCustomer,
    fetchCatalog, pushCatalog, fetchOrders, createOrderRemote, updateOrderStatusRemote,
    orderActionRemote, updatePaymentStatusRemote, fetchPaymentMethods, recordPosSale, syncBackendSnapshot
  };
})(window);
