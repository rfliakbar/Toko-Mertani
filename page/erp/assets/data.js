/**
 * AgriERP — Lapisan Data Terpadu
 * -------------------------------------------------
 * Menyatukan aktivitas Kasir (AgriPOS) & Gudang (AgriStock WMS)
 * ke dalam satu sumber kebenaran (single source of truth) di localStorage.
 */
(function (global) {
  'use strict';

  const STORAGE_KEY = 'agripos_erp_v1';
  const SCHEMA_VERSION = 4;
  const CHANNEL_NAME = 'agristock_pos_sync';

  /* ------------------------------------------------------------------ */
  /* Utilitas                                                            */
  /* ------------------------------------------------------------------ */
  const pad = (n) => String(n).padStart(2, '0');

  /* ------------------------------------------------------------------ */
  /* Waktu Indonesia Barat (WIB / UTC+7)                                 */
  /* ------------------------------------------------------------------ */
  const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
  const HOUR_MS = 60 * 60 * 1000;
  const DAY_MS = 24 * HOUR_MS;

  // Geser instan ke "jam dinding" WIB lalu baca lewat getter UTC.
  const wibParts = (value) => {
    const d = value instanceof Date ? value : new Date(value);
    const shifted = new Date(d.getTime() + WIB_OFFSET_MS);
    return {
      y: shifted.getUTCFullYear(),
      m: shifted.getUTCMonth() + 1,
      d: shifted.getUTCDate(),
      h: shifted.getUTCHours(),
      min: shifted.getUTCMinutes(),
      dow: shifted.getUTCDay()
    };
  };

  // Buat instan dari komponen tanggal/jam WIB.
  const wibDate = (y, m, d, h = 0, min = 0, s = 0, ms = 0) =>
    new Date(Date.UTC(y, m - 1, d, h, min, s, ms) - WIB_OFFSET_MS);

  const wibDateKey = (value) => {
    const p = wibParts(value);
    return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
  };
  const wibMonthKey = (value) => {
    const p = wibParts(value);
    return `${p.y}-${pad(p.m)}`;
  };
  const wibYearKey = (value) => String(wibParts(value).y);
  const wibHour = (value) => wibParts(value).h;

  const wibDateFromKey = (key, end = false) => {
    const parts = String(key || '').split('-').map(Number);
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
    const [y, m, d] = parts;
    return end ? wibDate(y, m, d, 23, 59, 59, 999) : wibDate(y, m, d, 0, 0, 0, 0);
  };

  const dateKey = wibDateKey;
  const monthKey = wibMonthKey;
  const rupiah = (n) =>
    'Rp ' + Math.round(Number(n) || 0).toLocaleString('id-ID');

  const rupiahShort = (n) => {
    n = Number(n) || 0;
    if (Math.abs(n) >= 1e9) return 'Rp ' + (n / 1e9).toFixed(1).replace('.', ',') + ' M';
    if (Math.abs(n) >= 1e6) return 'Rp ' + (n / 1e6).toFixed(1).replace('.', ',') + ' jt';
    if (Math.abs(n) >= 1e3) return 'Rp ' + Math.round(n / 1e3) + ' rb';
    return 'Rp ' + n;
  };

  const num = (n) => (Number(n) || 0).toLocaleString('id-ID');

  // RNG deterministik agar data demo konsisten antar reload
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const PRODUCTS = [
    /* Katalog kosong: produk ditambahkan melalui panel manajemen. */];

  const CASHIERS = ['Rina', 'Bagus', 'Sari'];
  const PAYMENTS = [
    { id: 'cash', label: 'Tunai', weight: 0.38, fee: 0 },
    { id: 'qris', label: 'QRIS', weight: 0.34, fee: 0.007 },
    { id: 'transfer', label: 'Transfer Bank', weight: 0.20, fee: 0 },
    { id: 'card', label: 'Kartu Debit/Kredit', weight: 0.08, fee: 0.02 }
  ];

  const OPS_TEMPLATE = [
    { name: 'Gaji Karyawan', amount: 4500000 },
    { name: 'Sewa Toko & Gudang', amount: 2000000 },
    { name: 'Listrik & Air', amount: 620000 },
    { name: 'Transport & Distribusi', amount: 480000 },
    { name: 'Pemasaran & Promosi', amount: 350000 },
    { name: 'Perawatan & Lain-lain', amount: 260000 }
  ];

  function pickPayment(rnd) {
    let r = rnd(), acc = 0;
    for (const p of PAYMENTS) { acc += p.weight; if (r <= acc) return p; }
    return PAYMENTS[0];
  }

  function seasonality(d) {
    const m = d.getMonth(); // 0..11
    // Musim tanam: Mar–Apr & Sep–Okt (permintaan benih/pupuk naik)
    const planting = (m === 2 || m === 3) ? 1.55 : (m === 8 || m === 9) ? 1.45 : 1;
    const panen = (m === 4 || m === 5 || m === 10 || m === 11) ? 1.25 : 1; // hasil tani
    const dow = d.getDay();
    const weekend = (dow === 0 || dow === 6) ? 1.18 : 1;
    return planting * panen * weekend;
  }

  /* ------------------------------------------------------------------ */
  /* Seeding data demo                                                   */
  /* ------------------------------------------------------------------ */
  function seed() {
    return {
      version: SCHEMA_VERSION, createdAt: new Date().toISOString(),
      products: [], sales: [], purchases: [], expenses: [], stockMoves: [],
      settings: {
        storeName: 'Toko Mertani', taxPct: 11, aiProvider: 'local',
        aiEndpoint: 'https://api.openai.com/v1/chat/completions', aiModel: 'gpt-4o-mini', aiKey: '',
        lastSyncAt: null, lastKasirSync: null, lastGudangSync: null, lastCatalogSync: null
      },
      liveLog: [{ ts: new Date().toISOString(), source: 'Sistem', message: 'ERP siap digunakan. Tambahkan produk dan catat transaksi aktual untuk memulai.' }]
    };
  }

  /* ------------------------------------------------------------------ */
  /* Penyimpanan                                                         */
  /* ------------------------------------------------------------------ */
  let db = null;

  function load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.version === SCHEMA_VERSION && Array.isArray(parsed.sales)) {
          const isSeedProduct = (p) => /^PRD-20(?:0[1-9]|[1-7]\d|80)$/.test(String(p && p.id || ''));
          // Kosongkan sekali semua produk/transaksi lama di Kasir, Gudang, dan ERP.
          // Marker memastikan data baru tidak ikut terhapus saat reload.
          const RESET_MARKER = 'agripos_reset_all_business_data_v1';
          const resetBusinessData = localStorage.getItem(RESET_MARKER) !== 'done';
          const clean = resetBusinessData ? {
            ...parsed, products: [], sales: [], purchases: [], expenses: [], stockMoves: [],
            liveLog: [{ ts: new Date().toISOString(), source: 'Sistem', message: 'Data produk dan transaksi lama dikosongkan. Siap memasukkan data aktual.' }]
          } : {
            ...parsed,
            products: (parsed.products || []).filter((p) => !isSeedProduct(p)),
            sales: parsed.sales.filter((s) => !/^SLS-\d+$/.test(String(s && s.id || ''))),
            purchases: (parsed.purchases || []).filter((p) => !/^PO-\d+$/.test(String(p && p.id || ''))),
            expenses: (parsed.expenses || []).filter((p) => !/^EXP-\d+$/.test(String(p && p.id || ''))),
            stockMoves: (parsed.stockMoves || []).filter((p) => !/^SM-\d+$/.test(String(p && p.id || '')))
          };
          const changed = clean.products.length !== (parsed.products || []).length ||
            clean.sales.length !== parsed.sales.length ||
            clean.purchases.length !== (parsed.purchases || []).length ||
            clean.expenses.length !== (parsed.expenses || []).length ||
            clean.stockMoves.length !== (parsed.stockMoves || []).length;
          db = clean;
          if (changed || resetBusinessData) save();
          if (resetBusinessData) {
            localStorage.setItem(RESET_MARKER, 'done');
            localStorage.removeItem('agripos_pending_sales');
            localStorage.removeItem('agripos_catalog_snapshot');
          }
          syncExternalSources();
          return db;
        }
      }
    } catch (e) {
      console.warn('[AgriERP] Gagal membaca penyimpanan, membuat data baru.', e);
    }
    db = seed();
    save();
    syncExternalSources();
    return db;
  }

  /* Menarik aktivitas Kasir/Gudang yang tersimpan saat ERP tidak terbuka */
  function syncExternalSources() {
    // 1. Antrean transaksi kasir
    try {
      const KEY = 'agripos_pending_sales';
      const queue = JSON.parse(localStorage.getItem(KEY) || '[]');
      if (Array.isArray(queue) && queue.length) {
        queue.forEach((p) => recordExternalSale(p, true));
        localStorage.removeItem(KEY);
      }
    } catch (e) { /* ignore */ }

    // 2. Snapshot stok terakhir dari gudang
    try {
      const snap = JSON.parse(localStorage.getItem('agripos_catalog_snapshot') || 'null');
      if (snap && Array.isArray(snap.products)) {
        const d = get();
        if (!d.settings.lastCatalogSync || snap.ts > d.settings.lastCatalogSync) {
          snap.products.forEach((p) => {
            const local = d.products.find((x) => x.sku === p.sku);
            if (!local) return;
            if (typeof p.availableStock === 'number') local.warehouseStock = p.availableStock;
            if (typeof p.shelfStock === 'number') local.shelfCurrent = p.shelfStock;
            if (typeof p.price === 'number') local.price = p.price;
          });
          d.settings.lastCatalogSync = snap.ts;
          d.settings.lastGudangSync = new Date().toISOString();
          d.settings.lastSyncAt = d.settings.lastGudangSync;
          save();
        }
      }
    } catch (e) { /* ignore */ }
  }

  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
    } catch (e) {
      console.warn('[AgriERP] Penyimpanan penuh / gagal menyimpan.', e);
    }
  }

  function reset() {
    localStorage.removeItem(STORAGE_KEY);
    db = seed();
    save();
    return db;
  }

  function get() { return db || load(); }

  function log(source, message) {
    const d = get();
    d.liveLog.unshift({ ts: new Date().toISOString(), source, message });
    d.liveLog = d.liveLog.slice(0, 120);
  }

  /* ------------------------------------------------------------------ */
  /* Filter periode                                                      */
  /* ------------------------------------------------------------------ */
  function parseWibDate(str) {
    return wibDateFromKey(str);
  }

  // Granularitas otomatis mengikuti panjang rentang.
  function autoGranularity(start, end) {
    if (!start || !end) return 'day';
    const days = Math.round((end.getTime() - start.getTime()) / DAY_MS);
    if (days <= 0) return 'hour';
    if (days <= 62) return 'day';
    return 'month';
  }

  function periodRange(preset, granularity, opts = {}) {
    const nowParts = wibParts(new Date());
    const todayStart = wibDate(nowParts.y, nowParts.m, nowParts.d, 0, 0, 0, 0);
    const todayEnd = wibDate(nowParts.y, nowParts.m, nowParts.d, 23, 59, 59, 999);
    const fmtFull = (d) => d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Jakarta' });
    let start = todayStart;
    let end = todayEnd;
    let label = 'Hari ini';
    let gran = 'hour';

    switch (preset) {
      case 'day':
      case 'today': {
        const key = opts.date && /^\d{4}-\d{2}-\d{2}$/.test(opts.date) ? opts.date : dateKey(todayStart);
        start = wibDateFromKey(key);
        end = wibDateFromKey(key, true);
        const yesterdayKey = dateKey(new Date(todayStart.getTime() - DAY_MS));
        if (key === dateKey(todayStart)) label = `Hari ini (${fmtFull(start)})`;
        else if (key === yesterdayKey) label = `Kemarin (${fmtFull(start)})`;
        else label = fmtFull(start);
        gran = 'hour';
        break;
      }
      case '7d':
        start = new Date(todayStart.getTime() - 6 * DAY_MS);
        end = todayEnd;
        label = `7 hari terakhir (${fmtFull(start)} – ${fmtFull(end)})`;
        gran = 'day';
        break;
      case 'month': {
        const [y, m] = (opts.month || monthKey(todayStart)).split('-').map(Number);
        const isCurrent = y === nowParts.y && m === nowParts.m;
        const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
        start = wibDate(y, m, 1, 0, 0, 0, 0);
        end = wibDate(y, m, lastDay, 23, 59, 59, 999);
        const monthName = start.toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta' });
        label = isCurrent ? `Bulan ini (${monthName})` : monthName;
        gran = 'day';
        break;
      }
      case 'year': {
        const y = Number(opts.year) || nowParts.y;
        const isCurrent = y === nowParts.y;
        start = wibDate(y, 1, 1, 0, 0, 0, 0);
        end = wibDate(y, 12, 31, 23, 59, 59, 999);
        label = isCurrent ? `Tahun ini (${y})` : `Tahun ${y}`;
        gran = 'month';
        break;
      }
      case 'custom': {
        let startKey = opts.startDate;
        let endKey = opts.endDate;
        if (!wibDateFromKey(startKey)) startKey = dateKey(new Date(todayStart.getTime() - 6 * DAY_MS));
        if (!wibDateFromKey(endKey)) endKey = dateKey(todayStart);
        if (startKey > endKey) { const tmp = startKey; startKey = endKey; endKey = tmp; }
        start = wibDateFromKey(startKey);
        end = wibDateFromKey(endKey, true);
        gran = autoGranularity(start, end);
        label = startKey === endKey ? fmtFull(start) : `${fmtFull(start)} – ${fmtFull(end)}`;
        break;
      }
      default: {
        start = wibDate(nowParts.y, nowParts.m, 1, 0, 0, 0, 0);
        end = todayEnd;
        label = `Bulan ini (${start.toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta' })})`;
        gran = 'day';
      }
    }

    if (granularity && granularity !== 'auto') gran = granularity;
    return { start, end, label, gran, preset };
  }

  function previousRange(range) {
    const span = range.end.getTime() - range.start.getTime();
    return {
      start: new Date(range.start.getTime() - span - 1),
      end: new Date(range.start.getTime() - 1),
      gran: range.gran
    };
  }

  const inRange = (iso, r) => {
    const t = new Date(iso).getTime();
    return t >= r.start.getTime() && t <= r.end.getTime();
  };

  function salesIn(range) {
    return get().sales.filter((s) => inRange(s.ts, range));
  }

  function expensesIn(range) {
    return get().expenses.filter((e) => inRange(e.ts, range));
  }

  function purchasesIn(range) {
    return get().purchases.filter((p) => inRange(p.ts, range));
  }

  function stockMovesIn(range) {
    return get().stockMoves.filter((m) => inRange(m.ts, range));
  }

  /* ------------------------------------------------------------------ */
  /* Agregasi                                                            */
  /* ------------------------------------------------------------------ */
  function summarize(sales, expenses) {
    const revenue = sales.reduce((s, x) => s + x.total, 0);
    const gross = sales.reduce((s, x) => s + (x.subtotal - x.discount - x.hpp), 0);
    const hpp = sales.reduce((s, x) => s + x.hpp, 0);
    const discount = sales.reduce((s, x) => s + x.discount, 0);
    const tax = sales.reduce((s, x) => s + x.tax, 0);
    const fees = sales.reduce((s, x) => s + (x.paymentFee || 0), 0);
    const opex = (expenses || []).reduce((s, e) => s + e.amount, 0);
    const items = sales.reduce((s, x) => s + x.items.reduce((a, i) => a + i.qty, 0), 0);
    return {
      revenue, hpp, gross, discount, tax, fees, opex,
      net: gross - fees - opex,
      transactions: sales.length,
      items,
      avgTicket: sales.length ? revenue / sales.length : 0,
      margin: revenue ? ((gross - fees) / revenue) * 100 : 0,
      unitsPerTx: sales.length ? items / sales.length : 0
    };
  }

  const weekKey = (value) => {
    const p = wibParts(value);
    const mondayOffset = (p.dow + 6) % 7;
    return dateKey(new Date(wibDate(p.y, p.m, p.d).getTime() - mondayOffset * DAY_MS));
  };

  function series(sales, range) {
    const buckets = new Map();
    const gran = range.gran || 'day';
    const labelFmt = (d, hour) =>
      gran === 'hour'
        ? `${pad(hour)}:00`
        : gran === 'month'
          ? d.toLocaleDateString('id-ID', { month: 'short', year: '2-digit', timeZone: 'Asia/Jakarta' })
          : gran === 'year'
            ? String(wibParts(d).y)
            : d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', timeZone: 'Asia/Jakarta' });

    const keyFor = (value) => {
      if (gran === 'hour') return `${dateKey(value)}T${pad(wibHour(value))}`;
      if (gran === 'month') return monthKey(value);
      if (gran === 'year') return wibYearKey(value);
      if (gran === 'week') return weekKey(value);
      return dateKey(value);
    };

    sales.forEach((s) => {
      const key = keyFor(s.ts);
      const cur = buckets.get(key) || { key, revenue: 0, gross: 0, tx: 0, hpp: 0 };
      cur.revenue += s.total;
      cur.gross += s.subtotal - s.discount - s.hpp;
      cur.hpp += s.hpp;
      cur.tx += 1;
      buckets.set(key, cur);
    });

    // Isi bucket kosong (jam/hari/bulan/tahun) agar garis grafik tetap kontinu.
    const out = [];
    let cursor;
    if (gran === 'hour') {
      const p = wibParts(range.start);
      cursor = wibDate(p.y, p.m, p.d, p.h, 0, 0, 0);
    } else if (gran === 'month') {
      const p = wibParts(range.start);
      cursor = wibDate(p.y, p.m, 1, 0, 0, 0, 0);
    } else if (gran === 'year') {
      cursor = wibDate(wibParts(range.start).y, 1, 1, 0, 0, 0, 0);
    } else if (gran === 'week') {
      cursor = new Date(wibDateFromKey(weekKey(range.start)).getTime());
    } else {
      const p = wibParts(range.start);
      cursor = wibDate(p.y, p.m, p.d, 0, 0, 0, 0);
    }

    const seen = new Set();
    while (cursor <= range.end && out.length < 2000) {
      const key = keyFor(cursor);
      if (!seen.has(key)) {
        seen.add(key);
        const v = buckets.get(key) || { key, revenue: 0, gross: 0, tx: 0, hpp: 0 };
        out.push({ ...v, label: labelFmt(cursor, wibHour(cursor)) });
      }
      if (gran === 'hour') cursor = new Date(cursor.getTime() + HOUR_MS);
      else if (gran === 'month') {
        const p = wibParts(cursor);
        cursor = wibDate(p.y, p.m + 1, 1, 0, 0, 0, 0);
      } else if (gran === 'year') {
        cursor = wibDate(wibParts(cursor).y + 1, 1, 1, 0, 0, 0, 0);
      } else if (gran === 'week') cursor = new Date(cursor.getTime() + 7 * DAY_MS);
      else cursor = new Date(cursor.getTime() + DAY_MS);
    }
    return out;
  }

  function topProducts(sales, limit = 8) {
    const map = new Map();
    sales.forEach((s) =>
      s.items.forEach((i) => {
        const cur = map.get(i.sku) || { sku: i.sku, name: i.name, category: i.category, qty: 0, revenue: 0, gross: 0 };
        cur.qty += i.qty;
        cur.revenue += i.price * i.qty;
        cur.gross += (i.price - i.cost) * i.qty;
        map.set(i.sku, cur);
      })
    );
    return [...map.values()].sort((a, b) => b.revenue - a.revenue).slice(0, limit);
  }

  function categoryMix(sales) {
    const map = new Map();
    sales.forEach((s) =>
      s.items.forEach((i) => {
        const cur = map.get(i.category) || { category: i.category, revenue: 0, qty: 0 };
        cur.revenue += i.price * i.qty;
        cur.qty += i.qty;
        map.set(i.category, cur);
      })
    );
    return [...map.values()].sort((a, b) => b.revenue - a.revenue);
  }

  function paymentMix(sales) {
    const map = new Map();
    sales.forEach((s) => {
      const cur = map.get(s.payment) || { id: s.payment, label: s.paymentLabel, revenue: 0, tx: 0, fee: 0 };
      cur.revenue += s.total;
      cur.tx += 1;
      cur.fee += s.paymentFee || 0;
      map.set(s.payment, cur);
    });
    return [...map.values()].sort((a, b) => b.revenue - a.revenue);
  }

  function stockStatus() {
    const d = get();
    // Hitung penjualan 30 hari untuk velocity
    const now = new Date();
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29);
    const recent = d.sales.filter((s) => new Date(s.ts) >= from);
    const sold = new Map();
    recent.forEach((s) => s.items.forEach((i) => sold.set(i.sku, (sold.get(i.sku) || 0) + i.qty)));

    return d.products.map((p) => {
      const qty30 = sold.get(p.sku) || 0;
      const velocity = qty30 / 30;
      const cover = velocity > 0 ? p.warehouseStock / velocity : null;
      const status =
        p.warehouseStock <= p.shelfMin * 2
          ? 'critical'
          : cover !== null && cover < 14
          ? 'warning'
          : cover !== null && cover > 120
          ? 'overstock'
          : 'healthy';
      return { ...p, qty30, velocity, cover, status, inventoryValue: p.warehouseStock * p.cost };
    });
  }

  function monthlyFinancials() {
    const d = get();
    const map = new Map();
    d.sales.forEach((s) => {
      const k = monthKey(new Date(s.ts));
      const cur = map.get(k) || { key: k, revenue: 0, hpp: 0, gross: 0, fees: 0, opex: 0, tx: 0 };
      cur.revenue += s.total;
      cur.hpp += s.hpp;
      cur.gross += s.subtotal - s.discount - s.hpp;
      cur.fees += s.paymentFee || 0;
      cur.tx += 1;
      map.set(k, cur);
    });
    d.expenses.forEach((e) => {
      const k = monthKey(new Date(e.ts));
      const cur = map.get(k) || { key: k, revenue: 0, hpp: 0, gross: 0, fees: 0, opex: 0, tx: 0 };
      cur.opex += e.amount;
      map.set(k, cur);
    });
    return [...map.values()]
      .sort((a, b) => (a.key < b.key ? -1 : 1))
      .map((m) => ({
        ...m,
        net: m.gross - m.fees - m.opex,
        label: new Date(m.key + '-01').toLocaleDateString('id-ID', { month: 'short', year: 'numeric' })
      }));
  }

  /* ------------------------------------------------------------------ */
  /* Integrasi real-time Kasir & Gudang                                  */
  /* ------------------------------------------------------------------ */
  function recordExternalSale(payload, silent) {
    const d = get();
    if (payload.clientId && d.sales.some((s) => s.clientId === payload.clientId)) return;
    const ts = payload.timestamp ? new Date(payload.timestamp) : new Date();
    const items = (payload.items || []).map((i) => {
      const prod = d.products.find((p) => p.sku === i.sku || p.serverId === i.id || p.id === i.id) || {};
      return {
        sku: i.sku,
        name: i.name || prod.name || i.sku,
        category: i.category || prod.category || 'Lainnya',
        qty: Number(i.qty) || 0,
        price: Number(i.price) || prod.price || 0,
        cost: Number(i.cost) || prod.cost || 0
      };
    });
    if (!items.length) return;

    const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);
    const total = Number(payload.total) || subtotal;
    const sale = {
      id: 'SLS-EXT-' + Date.now(),
      clientId: payload.clientId || null,
      invoice: payload.invoice || 'INV/POS/' + d.sales.length,
      ts: ts.toISOString(),
      items, subtotal, discount: 0, discountPct: 0,
      tax: Math.max(0, total - subtotal),
      total,
      hpp: items.reduce((s, i) => s + i.cost * i.qty, 0),
      payment: payload.payment || 'cash',
      paymentLabel: payload.paymentLabel || 'Tunai',
      paymentFee: 0,
      cashier: payload.cashier || 'Kasir',
      channel: 'pos'
    };
    d.sales.push(sale);

    items.forEach((i) => {
      const p = d.products.find((x) => x.sku === i.sku);
      if (p) {
        p.warehouseStock = Math.max(0, p.warehouseStock - i.qty);
        p.shelfCurrent = Math.max(0, p.shelfCurrent - i.qty);
      }
    });

    const syncAt = new Date().toISOString();
    d.settings.lastKasirSync = syncAt;
    d.settings.lastSyncAt = syncAt;
    log('Kasir', `Transaksi ${sale.invoice} tercatat — ${items.length} item, ${rupiah(total)}`);
    save();
    dispatchUpdate('sale');
    return sale;
  }

  async function syncServerCatalog() {
    const response = await fetch('/api/catalog', {
      credentials: 'same-origin', cache: 'no-store'
    });
    if (!response.ok) throw new Error('Gagal mengambil katalog server (' + response.status + ').');
    const payload = await response.json();
    const products = Array.isArray(payload.products) ? payload.products : [];
    const db = get();
    const bySku = new Map(db.products.map((p) => [String(p.sku || p.id), p]));
    const byId = new Map(db.products.map((p) => [String(p.serverId || p.id), p]));
    let added = 0, updated = 0;
    products.forEach((source) => {
      if (!source || source.active === false || !(source.sku || source.id) || !source.name) return;
      const sku = String(source.sku || source.id);
      const local = bySku.get(sku) || byId.get(String(source.id));
      const mapped = {
        id: local ? local.id : 'PRD-SERVER-' + String(source.id),
        serverId: String(source.id),
        sku,
        name: source.name,
        category: source.category || 'Lainnya',
        price: Number(source.price) || 0,
        cost: local ? Number(local.cost) || 0 : 0,
        unit: source.unit || 'unit',
        image: source.image || '',
        warehouseStock: Math.max(0, Number(source.stock) || 0),
        shelfCurrent: local ? Math.max(0, Number(local.shelfCurrent) || 0) : 0,
        shelfMin: local ? Number(local.shelfMin) || 3 : 3,
        shelfMax: local ? Number(local.shelfMax) || 10 : 10,
        active: source.active !== false,
        source: 'server'
      };
      if (local) {
        Object.assign(local, mapped, { id: local.id });
        updated += 1;
      } else {
        db.products.push(mapped);
        bySku.set(sku, mapped);
        byId.set(String(source.id), mapped);
        added += 1;
      }
    });
    const syncAt = new Date().toISOString();
    db.settings.lastCatalogSync = syncAt;
    db.settings.lastGudangSync = syncAt;
    db.settings.lastSyncAt = syncAt;
    if (added || updated) {
      log('Gudang', added + ' produk baru dan ' + updated + ' produk diperbarui dari katalog server.');
      save();
      dispatchUpdate('catalog');
    } else {
      save();
    }
    return { total: products.length, added, updated, updatedAt: payload.updatedAt || null };
  }

  async function syncServerSales() {
    const response = await fetch('/api/transactions?limit=100&page=1', {
      credentials: 'same-origin', cache: 'no-store'
    });
    if (!response.ok) throw new Error('Gagal mengambil transaksi server (' + response.status + ').');
    const first = await response.json();
    const pages = Math.min(30, Math.max(1, Number(first.pages) || 1));
    const batches = [Array.isArray(first.transactions) ? first.transactions : []];
    for (let page = 2; page <= pages; page += 1) {
      const res = await fetch('/api/transactions?limit=100&page=' + page, {
        credentials: 'same-origin', cache: 'no-store'
      });
      if (!res.ok) throw new Error('Gagal mengambil halaman transaksi ' + page + '.');
      const payload = await res.json();
      batches.push(Array.isArray(payload.transactions) ? payload.transactions : []);
    }

    const d = get();
    const existing = new Map(d.sales.filter((sale) => sale.serverId).map((sale) => [sale.serverId, sale]));
    let added = 0;
    batches.flat().forEach((tx) => {
      if (!tx || !tx.id || existing.has(String(tx.id))) return;
      const items = (Array.isArray(tx.items) ? tx.items : []).map((item) => ({
        sku: String(item.sku || item.id || ''),
        name: item.name || item.productName || item.sku || 'Produk',
        category: item.category || 'Lainnya',
        qty: Number(item.qty) || 0,
        price: Number(item.price) || Number((d.products.find((p) => p.sku === String(item.sku || item.id || '') || p.serverId === String(item.id || '')) || {}).price) || 0,
        cost: Number(item.cost) || Number((d.products.find((p) => p.sku === String(item.sku || item.id || '') || p.serverId === String(item.id || '')) || {}).cost) || 0
      })).filter((item) => item.qty > 0);
      if (!items.length) return;
      const subtotal = Number(tx.subtotal) || items.reduce((sum, item) => sum + item.price * item.qty, 0);
      const discount = Number(tx.discount) || 0;
      const tax = Number(tx.tax) || 0;
      const total = Number(tx.total) || Math.max(0, subtotal - discount + tax);
      const ts = tx.createdAt || new Date().toISOString();
      const sale = {
        id: 'SLS-SERVER-' + String(tx.id),
        serverId: String(tx.id),
        invoice: tx.code || tx.id,
        ts: new Date(ts).toISOString(),
        items, subtotal, discount, discountPct: subtotal ? discount / subtotal * 100 : 0,
        tax, total,
        hpp: items.reduce((sum, item) => sum + item.cost * item.qty, 0),
        payment: tx.payment || 'unknown',
        paymentLabel: tx.paymentLabel || tx.payment || 'Tidak diketahui',
        paymentFee: 0,
        cashier: tx.cashier || (tx.channel === 'online' ? 'Toko Online' : 'Kasir'),
        channel: tx.channel || 'offline',
        source: 'server'
      };
      d.sales.push(sale);
      existing.set(String(tx.id), sale);
      added += 1;
    });
    if (added) {
      d.sales.sort((a, b) => new Date(b.ts) - new Date(a.ts));
      const syncAt = new Date().toISOString();
      d.settings.lastKasirSync = syncAt;
      d.settings.lastSyncAt = syncAt;
      log('Kasir', added + ' transaksi disinkronkan dari server ke ERP.');
      save();
      dispatchUpdate('sale');
    }
    return { total: batches.flat().length, added };
  }

  function recordStockAdjust(sku, qty, type, note) {
    const d = get();
    const p = d.products.find((x) => x.sku === sku);
    if (!p) return;
    d.stockMoves.push({
      id: 'SM-' + Date.now(),
      ts: new Date().toISOString(),
      sku, name: p.name, type, qty: Number(qty), note: note || '',
      by: 'Gudang'
    });
    if (type === 'IN') p.warehouseStock += Number(qty);
    if (type === 'OUT') p.warehouseStock = Math.max(0, p.warehouseStock - Number(qty));
    if (type === 'ADJ') p.warehouseStock = Number(qty);
    const syncAt = new Date().toISOString();
    d.settings.lastGudangSync = syncAt;
    d.settings.lastSyncAt = syncAt;
    log('Gudang', `${type === 'IN' ? 'Barang masuk' : type === 'OUT' ? 'Barang keluar' : 'Penyesuaian stok'} ${p.name} (${qty})`);
    save();
    dispatchUpdate('stock');
  }

  function upsertProduct(product) {
    const d = get();
    const idx = d.products.findIndex((p) => p.sku === product.sku);
    if (idx >= 0) d.products[idx] = { ...d.products[idx], ...product };
    else d.products.push({ ...product, id: 'PRD-' + (1000 + d.products.length + 1) });
    const syncAt = new Date().toISOString();
    d.settings.lastGudangSync = syncAt;
    d.settings.lastSyncAt = syncAt;
    log('Gudang', `Produk ${product.name} diperbarui dari modul gudang.`);
    save();
    dispatchUpdate('product');
  }

  function dispatchUpdate(kind) {
    window.dispatchEvent(new CustomEvent('erp:update', { detail: { kind } }));
  }

  let channel = null;
  function connectRealtime() {
    if (typeof BroadcastChannel === 'undefined') return false;
    try {
      if (channel) {
        try { channel.close(); } catch (e) { /* abaikan */ }
        channel = null;
      }
      channel = new BroadcastChannel(CHANNEL_NAME);
      channel.onmessage = (ev) => {
        const data = ev.data || {};
        if (data.type === 'POS_SALE_COMPLETED') recordExternalSale(data);
        else if (data.type === 'CATALOG_UPDATED' && Array.isArray(data.products)) {
          const d = get();
          data.products.forEach((p) => {
            const local = d.products.find((x) => x.sku === p.sku);
            if (local) {
              if (typeof p.availableStock === 'number') local.warehouseStock = p.availableStock;
              if (typeof p.shelfStock === 'number') local.shelfCurrent = p.shelfStock;
              if (typeof p.price === 'number') local.price = p.price;
            } else {
              upsertProduct({
                sku: p.sku, name: p.name, price: p.price, cost: Math.round(p.price * 0.7),
                category: p.category || 'Lainnya', image: p.image,
                warehouseStock: p.availableStock || 0, shelfCurrent: p.shelfStock || 0,
                shelfMin: 3, shelfMax: 10, unit: 'unit'
              });
            }
          });
          const syncAt = new Date().toISOString();
          d.settings.lastGudangSync = syncAt;
          d.settings.lastSyncAt = syncAt;
          log('Gudang', 'Sinkronisasi katalog diterima dari AgriStock WMS.');
          save();
          dispatchUpdate('catalog');
        }
      };
      return true;
    } catch (e) {
      console.warn('[AgriERP] BroadcastChannel tidak tersedia.', e);
      channel = null;
      return false;
    }
  }

  function exportSnapshot() {
    const d = get();
    return {
      exportedAt: new Date().toISOString(),
      store: d.settings.storeName,
      products: d.products,
      sales: d.sales,
      purchases: d.purchases,
      expenses: d.expenses,
      stockMoves: d.stockMoves
    };
  }

  global.AgriERPData = {
    STORAGE_KEY,
    load, save, reset, get, log,
    periodRange, previousRange, inRange, autoGranularity,
    wibDate, wibDateFromKey, wibDateKey, wibMonthKey, wibYearKey, wibHour, wibParts,
    WIB_OFFSET_MS, HOUR_MS, DAY_MS,
    salesIn, expensesIn, purchasesIn, stockMovesIn,
    summarize, series, topProducts, categoryMix, paymentMix,
    stockStatus, monthlyFinancials,
    recordExternalSale, syncServerCatalog, syncServerSales, recordStockAdjust, upsertProduct, connectRealtime,
    syncExternalSources,
    exportSnapshot,
    rupiah, rupiahShort, num, dateKey, monthKey,
    PAYMENTS, CASHIERS
  };
})(window);
