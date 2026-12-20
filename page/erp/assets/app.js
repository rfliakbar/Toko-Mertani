/**
 * AgriERP - Logika Antarmuka
 */
(function () {
  'use strict';

  const D = window.AgriERPData;
  const AI = window.AgriERPai;
  const EMP = window.AgriERPEmployees;

  const nowInit = new Date();
  const state = {
    view: 'dashboard',
    preset: 'month',
    selectedDate: D.dateKey(nowInit),
    selectedMonth: D.monthKey(nowInit),
    selectedYear: String(D.wibParts(nowInit).y),
    specificDate: D.dateKey(nowInit),
    granularity: 'auto',
    filterHidden: false,
    manualOverride: null,
    range: null,
    rangeOverride: null,
    drill: null,
    charts: {},
    ai: null,
    user: null,
    employees: [],
    editingEmployee: null,
    transactionPage: 1,
    transactionPages: 0,
    transactionTotal: 0,
    transactions: [],
    transactionRequestId: 0,
    transactionAbort: null,
    transactionSearchTimer: null
  };

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, html) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html !== undefined) n.innerHTML = html;
    return n;
  };

  const PALETTE = ['#009345', '#056FB5', '#42b878', '#9ad9b4', '#007f3d', '#00572b', '#d7e9dd', '#72a98a'];
  const STATUS_MAP = {
    critical: { label: 'Kritis', cls: 'bg-rose-50 text-rose-700 border border-rose-200' },
    warning: { label: 'Menipis', cls: 'bg-amber-50 text-amber-700 border border-amber-200' },
    overstock: { label: 'Berlebih', cls: 'bg-blue-50 text-blue-700 border border-blue-200' },
    healthy: { label: 'Sehat', cls: 'bg-emerald-50 text-emerald-700 border border-emerald-200' }
  };

  /* ------------------------------------------------------------------ */
  /* Format                                                              */
  /* ------------------------------------------------------------------ */
  const short = D.rupiahShort;
  const money = D.rupiah;
  const pctStr = (n) => (n === null || !isFinite(n) ? '-' : (n >= 0 ? '+' : '') + n.toFixed(1) + '%');
  const fmtDate = (iso, withTime) =>
    new Date(iso).toLocaleString('id-ID', {
      timeZone: 'Asia/Jakarta',
      ...(withTime
        ? { day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' }
        : { day: '2-digit', month: 'short', year: 'numeric' })
    });
  const esc = (value) => String(value === null || value === undefined ? '' : value)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* ------------------------------------------------------------------ */
  /* Navigasi                                                            */
  /* ------------------------------------------------------------------ */
  const VIEW_META = {
    dashboard: ['Dashboard', ''],
    penjualan: ['Penjualan & Kasir', 'Analisis transaksi, kategori, dan kinerja kasir'],
    stok: ['Stok & Gudang', 'Inventori, pergerakan barang, dan rekomendasi restock'],
    keuangan: ['Laporan Keuangan', 'Laba rugi, arus biaya, dan rekap bulanan'],
    ai: ['AI Business Insight', 'Insight otomatis dan rekomendasi strategi bisnis'],
    karyawan: ['Manajemen Karyawan', 'Kelola akun kasir & gudang beserta hak aksesnya'],
    'analitik-ecommerce': ['Analitik E-Commerce', 'Performa dan aktivitas toko online'],
    pengaturan: ['Pengaturan & Integrasi', 'Kelola identitas toko, konfigurasi AI, integrasi sistem, dan status modul']
  };

  function syncRoute(replace = false) {
    const url = new URL(window.location.href);
    url.search = '';
    if (state.view !== 'dashboard') url.searchParams.set('view', state.view);
    if (state.rangeOverride) {
      url.searchParams.set('from', state.rangeOverride.from);
      url.searchParams.set('to', state.rangeOverride.to);
    } else if (state.specificDate) {
      url.searchParams.set('date', state.specificDate);
    }
    if (state.drill) {
      url.searchParams.set('filter', state.drill.type);
      url.searchParams.set('value', state.drill.value);
    }
    window.history[replace ? 'replaceState' : 'pushState']({}, '', url);
  }

  function go(view, options = {}) {
    if (view === 'karyawan' && state.user && state.user.role !== 'owner') view = 'dashboard';
    if (view === 'analitik-ecommerce' && state.user && state.user.role !== 'owner') view = 'dashboard';
    state.view = view;
    syncHeaderContext(view);
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    const target = $('view-' + view);
    if (target) target.classList.add('active');
    document.querySelectorAll('.nav-link[data-view]').forEach((a) => {
      const isActive = a.dataset.view === view;
      a.classList.toggle('active', isActive);
      if (isActive) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    const meta = VIEW_META[view] || VIEW_META.dashboard;
    $('page-title').textContent = meta[0];
    const subtitle = meta[1] || '';
    $('page-subtitle').textContent = subtitle;
    if (subtitle) $('page-subtitle').removeAttribute('hidden');
    else $('page-subtitle').setAttribute('hidden', '');
    $('breadcrumb-current').textContent = meta[0];
    if (window.innerWidth < 1024) $('sidebar').classList.add('-translate-x-full');
    window.scrollTo({ top: 0, behavior: 'auto' });
    if (!options.skipRoute) syncRoute();
    render();
    if (view === 'pengaturan') checkIntegrationStatus();
    if (view === 'analitik-ecommerce' && window.AgriERPAnalytics) window.AgriERPAnalytics.load();
  }

  function parseLocalDate(value, end = false) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return null;
    return D.wibDateFromKey(value, end);
  }

  function bucketRange(key, granularity) {
    const wib = { timeZone: 'Asia/Jakarta' };
    if (granularity === 'hour') {
      const [datePart, hourPart] = String(key).split('T');
      const p = (datePart || '').split('-').map(Number);
      const hour = Number(hourPart);
      if (p.length !== 3 || !Number.isFinite(hour)) return { from: key, to: key, start: new Date(), end: new Date(), gran: 'hour', preset: 'all', label: key };
      const start = D.wibDate(p[0], p[1], p[2], hour, 0, 0, 0);
      const end = new Date(start.getTime() + D.HOUR_MS - 1);
      return {
        from: D.wibDateKey(start), to: D.wibDateKey(end), start, end, gran: 'hour', preset: 'all',
        label: `${start.toLocaleDateString('id-ID', { ...wib, day: 'numeric', month: 'long', year: 'numeric' })} ${String(hour).padStart(2, '0')}:00`
      };
    }
    const parts = String(key).split('-').map(Number);
    let start;
    if (granularity === 'year') start = D.wibDate(parts[0], 1, 1);
    else if (granularity === 'month') start = D.wibDate(parts[0], parts[1], 1);
    else start = D.wibDate(parts[0], parts[1], parts[2]);
    const end = granularity === 'year'
      ? D.wibDate(parts[0], 12, 31, 23, 59, 59, 999)
      : granularity === 'month'
        ? D.wibDate(parts[0], parts[1] + 1, 0, 23, 59, 59, 999)
        : D.wibDate(parts[0], parts[1], parts[2], 23, 59, 59, 999);
    const label = start.toLocaleDateString('id-ID', granularity === 'year'
      ? { ...wib, year: 'numeric' }
      : granularity === 'month'
        ? { ...wib, month: 'long', year: 'numeric' }
        : { ...wib, day: 'numeric', month: 'long', year: 'numeric' });
    return { from: D.wibDateKey(start), to: D.wibDateKey(end), start, end, gran: granularity, preset: 'all', label };
  }

  function drillTo(type, value, label, view = 'penjualan', range = null) {
    state.drill = type ? { type, value: String(value), label: label || String(value) } : null;
    const contextRange = range || (type && ['penjualan', 'keuangan', 'stok'].includes(view) ? state.range : null);
    state.rangeOverride = contextRange ? { from: contextRange.from || D.dateKey(contextRange.start), to: contextRange.to || D.dateKey(contextRange.end) } : null;
    state.specificDate = null;
    go(view);
  }

  function restoreRoute() {
    const params = new URLSearchParams(window.location.search);
    state.view = 'dashboard';
    state.rangeOverride = null;
    state.specificDate = null;
    state.drill = null;
    const view = params.get('view');
    if (view && VIEW_META[view]) state.view = view;
    const from = parseLocalDate(params.get('from'));
    const to = parseLocalDate(params.get('to'), true);
    if (from && to && from <= to) state.rangeOverride = { from: params.get('from'), to: params.get('to') };
    const specificDate = params.get('date');
    if (!state.rangeOverride && parseLocalDate(specificDate)) {
      state.specificDate = specificDate;
      state.preset = 'custom';
    }
    const filter = params.get('filter');
    const value = params.get('value');
    if (filter && value && ['date', 'category', 'product', 'payment', 'low-stock', 'inventory', 'revenue', 'transactions', 'profit'].includes(filter)) {
      state.drill = { type: filter, value, label: value };
    }
  }

  function bindNav() {
    document.body.addEventListener('click', (e) => {
      const link = e.target.closest('[data-view]');
      if (!link) return;
      e.preventDefault();
      go(link.dataset.view);
    });
    document.body.addEventListener('click', (e) => {
      const card = e.target.closest('[data-drill]');
      if (card) drillTo(card.dataset.drill, card.dataset.value || '', card.dataset.label || '', card.dataset.target || 'penjualan');
      const clear = e.target.closest('[data-clear-drill]');
      if (clear) drillTo(null, '', '', state.view);
    });
    document.body.addEventListener('keydown', (e) => {
      const card = e.target.closest('[data-drill][role="button"]');
      if (card && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); card.click(); }
    });
    window.addEventListener('popstate', () => { restoreRoute(); go(state.view, { skipRoute: true }); });
  }

  /* ------------------------------------------------------------------ */
  /* Builder chart                                                       */
  /* ------------------------------------------------------------------ */
  function chart(id, config) {
    const canvas = $(id);
    if (!canvas) return null;
    if (state.charts[id]) state.charts[id].destroy();
    const ctx = canvas.getContext('2d');
    state.charts[id] = new Chart(ctx, config);
    return state.charts[id];
  }

  const baseOpts = (currency = true) => ({
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { labels: { boxWidth: 10, boxHeight: 10, usePointStyle: true, font: { family: 'Inter', size: 11 } } },
      tooltip: {
        backgroundColor: '#003f1f',
        padding: 10,
        titleFont: { family: 'Inter', size: 11 },
        bodyFont: { family: 'Inter', size: 11 },
        callbacks: {
          label: (c) => ' ' + c.dataset.label + ': ' + (currency && typeof c.parsed.y === 'number' ? short(c.parsed.y) : c.parsed.y)
        }
      }
    },
    scales: {
      x: { grid: { display: false }, ticks: { font: { family: 'Inter', size: 10 }, maxRotation: 0, autoSkip: true } },
      y: {
        grid: { color: '#eef2f0' },
        ticks: {
          font: { family: 'Inter', size: 10 },
          callback: (v) => (currency ? short(v) : v)
        }
      }
    }
  });

  function interactiveChart(options, onDrill) {
    return {
      ...options,
      interaction: { mode: 'nearest', intersect: true },
      onClick: (event, active, instance) => {
        if (!active.length) return;
        onDrill(active[0].index, active[0].datasetIndex, instance);
      },
      onHover: (event, active) => { event.native.target.style.cursor = active.length ? 'pointer' : 'default'; }
    };
  }

  /* ------------------------------------------------------------------ */
  /* Compute range sesuai granularitas                                   */
  /* ------------------------------------------------------------------ */
  function computeRange() {
    const explicitGran = state.granularity === 'auto' ? null : state.granularity;
    if (state.rangeOverride) {
      const selected = D.periodRange('custom', explicitGran, {
        startDate: state.rangeOverride.from,
        endDate: state.rangeOverride.to
      });
      return { ...selected, from: state.rangeOverride.from, to: state.rangeOverride.to, preset: 'custom' };
    }
    if (state.specificDate) {
      const selected = D.periodRange('day', explicitGran, { date: state.specificDate });
      const date = state.specificDate;
      return { ...selected, from: date, to: date, preset: 'custom' };
    }
    return D.periodRange(state.preset, explicitGran, {
      date: state.selectedDate,
      month: state.selectedMonth,
      year: state.selectedYear
    });
  }

  function seriesForRange(range) {
    return D.series(filterSales(D.salesIn(range)), range);
  }

  /* ------------------------------------------------------------------ */
  /* Render utama                                                        */
  /* ------------------------------------------------------------------ */
  function render() {
    const db = D.get();
    const range = computeRange();
    state.range = range;

    const sales = filterSales(D.salesIn(range));
    const expenses = D.expensesIn(range);
    const sum = D.summarize(sales, expenses);
    const prevRange = D.previousRange(range);
    const prev = D.summarize(D.salesIn(prevRange), []);
    const srs = seriesForRange(range);
    const stock = D.stockStatus();

    const periodLabel = $('period-label');
    if (periodLabel) periodLabel.textContent = range.label;
    const welcomePeriod = $('welcome-period');
    if (welcomePeriod) welcomePeriod.textContent = range.label;
    const activePreset = state.specificDate ? 'custom' : state.preset;
    setFilterActive(document.querySelector(`#preset-group [data-preset="${activePreset}"]`));
    const granSelect = $('granularity');
    if (granSelect && granSelect.value !== state.granularity) granSelect.value = state.granularity;
    renderDrillContext();
    const granLabel = { hour: 'Jam', day: 'Hari', month: 'Bulan', year: 'Tahun', week: 'Minggu' }[range.gran] || 'Hari';
    const dataMeta = $('data-meta');
    if (dataMeta) dataMeta.textContent = `${db.sales.length.toLocaleString('id-ID')} transaksi · ${db.products.length} SKU · agregasi ${granLabel.toLowerCase()}`;
    $('sidebar-sync-time').textContent = 'Sinkron terakhir ' + new Date().toLocaleTimeString('id-ID');
    $('footer-clock').textContent = new Date().toLocaleString('id-ID');

    renderKPI(sum, prev, stock, srs);
    renderTrend(srs, range);
    renderPayment(sales);
    renderTopProducts(sales);
    renderCategory(sales);
    renderInventoryChart(stock);
    renderSankey(sum, stock, sales);
    renderDashboardTables(sales, stock);
    renderSalesView(sales, srs, range, sum, stock);
    renderStockView(stock, sales, range);
    renderFinanceView(sum, expenses, range);
    renderSettings(db);
    renderEmployees();

    $('ai-teaser').textContent = `Periode ${range.label}: omzet ${money(sum.revenue)} dari ${sum.transactions} transaksi. ` +
      `${stock.filter((s) => s.status === 'critical' || s.status === 'warning').length} produk butuh perhatian stok.`;
    $('ai-period-badge').textContent = range.label;

    if (window.lucide) window.lucide.createIcons();
  }

  function filterSales(sales) {
    if (!state.drill) return sales;
    if (state.drill.type === 'category') return sales.filter((s) => s.items.some((i) => i.category === state.drill.value));
    if (state.drill.type === 'product') return sales.filter((s) => s.items.some((i) => i.sku === state.drill.value));
    if (state.drill.type === 'payment') return sales.filter((s) => s.payment === state.drill.value);
    return sales;
  }

  function renderDrillContext() {
    const box = $('drill-context');
    if (!box) return;
    if (!state.drill && !state.rangeOverride) { box.classList.add('hidden'); return; }
    const parts = [];
    if (state.drill) parts.push(state.drill.type === 'date' ? `Periode: ${state.drill.label}` : `${{ category: 'Kategori', product: 'Produk', payment: 'Metode pembayaran' }[state.drill.type] || 'Filter'}: ${state.drill.label}`);
    if (state.rangeOverride && state.drill?.type !== 'date') parts.push(`${state.rangeOverride.from} – ${state.rangeOverride.to}`);
    box.innerHTML = `<span class="font-semibold">Filter dari dashboard:</span> ${esc(parts.join(' · '))}<button type="button" data-clear-drill class="ml-2 underline font-bold">Hapus filter</button>`;
    box.classList.remove('hidden');
  }

  /* ---------------- KPI ---------------- */
  function renderKPI(sum, prev, stock, srs) {
    const growth = prev.revenue ? ((sum.revenue - prev.revenue) / prev.revenue) * 100 : null;
    $('kpi-revenue').textContent = short(sum.revenue);
    const delta = $('kpi-revenue-delta');
    delta.textContent = pctStr(growth);
    delta.className = 'badge ' + (growth === null ? 'bg-slate-100 text-slate-600' : growth >= 0 ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700');

    $('kpi-tx').textContent = D.num(sum.transactions);
    $('kpi-tx-sub').textContent = `Rata-rata ${short(sum.avgTicket)} · ${sum.items.toLocaleString('id-ID')} unit terjual`;

    $('kpi-net').textContent = short(sum.net);
    $('kpi-net-sub').textContent = `Margin ${sum.margin.toFixed(1)}% · laba kotor ${short(sum.gross)}`;

    const invValue = stock.reduce((s, p) => s + p.inventoryValue, 0);
    $('kpi-inventory').textContent = short(invValue);
    $('kpi-inventory-sub').textContent = `${stock.length} SKU aktif · ${stock.filter((s) => s.status === 'critical').length} kritis`;

    spark('spark-revenue', srs.map((x) => x.revenue), '#009345');
    spark('spark-tx', srs.map((x) => x.tx), '#056FB5');
    spark('spark-net', srs.map((x) => x.gross), '#059669');
    spark('spark-stock', srs.map((x) => x.hpp), '#d97706');

    const dashTx = $('dash-tx-count');
    if (dashTx) dashTx.textContent = D.num(sum.transactions);
    const dashUnits = $('dash-units');
    if (dashUnits) dashUnits.textContent = D.num(sum.items);
    const dashAvg = $('dash-avg');
    if (dashAvg) dashAvg.textContent = short(sum.avgTicket);
    const dashMargin = $('dash-margin');
    if (dashMargin) dashMargin.textContent = `${sum.margin.toFixed(1)}%`;
  }

  function spark(id, data, color) {
    chart(id, {
      type: 'line',
      data: {
        labels: data.map((_, i) => i + 1),
        datasets: [{
          data, borderColor: color, borderWidth: 2, pointRadius: 0,
          fill: true,
          backgroundColor: (ctx) => {
            const g = ctx.chart.ctx.createLinearGradient(0, 0, 0, 40);
            g.addColorStop(0, color + '33'); g.addColorStop(1, color + '00');
            return g;
          },
          tension: 0.4
        }]
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { display: false }, tooltip: { enabled: false } },
        scales: { x: { display: false }, y: { display: false } },
        elements: { line: { borderJoinStyle: 'round' } },
        animation: { duration: 400 }
      }
    });
  }

  /* ---------------- Charts dashboard ---------------- */
  function renderTrend(srs, range) {
    const granLabel = { hour: 'jam', day: 'hari', month: 'bulan', year: 'tahun', week: 'minggu' }[range.gran] || 'hari';
    $('trend-badge').textContent = 'Tren per ' + granLabel;
    chart('chart-trend', {
      type: 'bar',
      data: {
        labels: srs.map((x) => x.label),
        datasets: [
          {
            type: 'line', label: 'Laba Kotor', data: srs.map((x) => x.gross),
            borderColor: '#009345', backgroundColor: '#009345', borderWidth: 2.5,
            pointRadius: 0, tension: 0.35, fill: false, yAxisID: 'y1'
          },
          { type: 'bar', label: 'Omzet', data: srs.map((x) => x.revenue), backgroundColor: '#c4e8d1', hoverBackgroundColor: '#9fdab5', borderRadius: 4, barPercentage: 0.7 }
        ]
      },
      options: {
        ...interactiveChart(baseOpts(), (index) => {
          const point = srs[index];
          if (!point) return;
          drillTo('date', point.key, point.label, 'penjualan', bucketRange(point.key, range.gran));
        }),
        scales: {
          x: { grid: { display: false }, ticks: { font: { size: 10 }, maxRotation: 0, autoSkip: true } },
          y: { grid: { color: '#eef2f0' }, ticks: { callback: (v) => short(v), font: { family: 'Inter', size: 10 } } },
          y1: { position: 'right', grid: { display: false }, ticks: { callback: (v) => short(v), font: { family: 'Inter', size: 10 } } }
        }
      }
    });
  }

  function renderPayment(sales) {
    const pays = D.paymentMix(sales);
    chart('chart-payment', {
      type: 'doughnut',
      data: {
        labels: pays.map((p) => p.label),
        datasets: [{
          data: pays.map((p) => p.revenue),
          backgroundColor: PALETTE,
          borderWidth: 2, borderColor: '#fff', hoverOffset: 6
        }]
      },
      options: interactiveChart({
        responsive: true, maintainAspectRatio: false, cutout: '62%',
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#003f1f',
            callbacks: { label: (c) => ' ' + c.label + ': ' + short(c.parsed) }
          }
        }
      }, (index) => { const p = pays[index]; if (p) drillTo('payment', p.id, p.label, 'penjualan', state.range); })
    });
    const total = pays.reduce((s, p) => s + p.revenue, 0) || 1;
    $('payment-legend').innerHTML = pays.map((p, i) => `
      <div class="flex items-center justify-between text-[11.5px]">
        <span class="flex items-center gap-2 text-slate-600">
          <span class="w-2.5 h-2.5 rounded-full" style="background:${PALETTE[i % PALETTE.length]}"></span>${p.label}
        </span>
        <span class="font-mono text-slate-700 font-semibold">${((p.revenue / total) * 100).toFixed(0)}% · ${short(p.revenue)}</span>
      </div>`).join('');
  }

  function renderTopProducts(sales) {
    const tops = D.topProducts(sales, 7);
    chart('chart-top-products', {
      type: 'bar',
      data: {
        labels: tops.map((t) => t.name.length > 26 ? t.name.slice(0, 26) + '…' : t.name),
        datasets: [{
          label: 'Omzet', data: tops.map((t) => t.revenue),
          backgroundColor: '#009345', borderRadius: 5, barPercentage: 0.72
        }]
      },
      options: interactiveChart({
        ...baseOpts(), indexAxis: 'y',
        plugins: { ...baseOpts().plugins, legend: { display: false } },
        scales: {
          x: { grid: { color: '#eef2f0' }, ticks: { callback: (v) => short(v), font: { family: 'Inter', size: 10 } } },
          y: { grid: { display: false }, ticks: { font: { size: 10 } } }
        }
      }, (index) => { const product = tops[index]; if (product) drillTo('product', product.sku, product.name, 'penjualan', state.range); })
    });
  }

  function renderCategory(sales) {
    const cats = D.categoryMix(sales);
    chart('chart-category', {
      type: 'polarArea',
      data: {
        labels: cats.map((c) => c.category),
        datasets: [{ data: cats.map((c) => c.revenue), backgroundColor: PALETTE.map((c) => c + 'd9'), borderColor: '#fff', borderWidth: 2 }]
      },
      options: interactiveChart({
        responsive: true, maintainAspectRatio: false,
        plugins: {
          legend: { position: 'right', labels: { boxWidth: 9, boxHeight: 9, font: { size: 10 } } },
          tooltip: { backgroundColor: '#003f1f', callbacks: { label: (c) => ' ' + c.label + ': ' + short(c.parsed.r) } }
        },
        scales: { r: { ticks: { display: false }, grid: { color: '#eef2f0' } } }
      }, (index) => { const category = cats[index]; if (category) drillTo('category', category.category, category.category, 'penjualan', state.range); })
    });
  }

  function renderInventoryChart(stock) {
    const canvas = $('chart-inventory');
    if (!canvas) return;
    const map = new Map();
    stock.forEach((p) => {
      const key = p.category || 'Lainnya';
      map.set(key, (map.get(key) || 0) + p.inventoryValue);
    });
    const rows = [...map.entries()].map(([category, value]) => ({ category, value })).sort((a, b) => b.value - a.value).slice(0, 6);
    chart('chart-inventory', {
      type: 'doughnut',
      data: {
        labels: rows.map((r) => r.category),
        datasets: [{
          data: rows.map((r) => r.value),
          backgroundColor: PALETTE,
          borderWidth: 2,
          borderColor: '#fff',
          hoverOffset: 5
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: '64%',
        plugins: {
          legend: { position: 'right', labels: { boxWidth: 9, boxHeight: 9, usePointStyle: true, font: { family: 'Inter', size: 10 } } },
          tooltip: {
            backgroundColor: '#003f1f',
            callbacks: { label: (c) => ' ' + c.label + ': ' + short(c.parsed) }
          }
        }
      }
    });
  }

  /* ---------------- Diagram Sankey aliran operasional ---------------- */
  const SANKEY_COLORS = ['#009345', '#056FB5', '#42b878', '#d97706', '#72a98a', '#9ad9b4'];

  function renderSankey(sum, stock, sales) {
    const host = $('sankey-chart');
    if (!host) return;
    const round = (value) => Math.round(value * 100) / 100;

    const catMap = new Map();
    (sales || []).forEach((sale) => {
      (sale.items || []).forEach((item) => {
        const label = item.category || 'Lainnya';
        const value = Number(item.subtotal) || (Number(item.price) || 0) * (Number(item.qty) || 0);
        catMap.set(label, (catMap.get(label) || 0) + value);
      });
    });
    let categories = [...catMap.entries()]
      .map(([label, value]) => ({ label, value }))
      .filter((row) => row.value > 0)
      .sort((a, b) => b.value - a.value);
    if (categories.length > 5) {
      const tail = categories.slice(4).reduce((acc, row) => acc + row.value, 0);
      categories = categories.slice(0, 4).concat([{ label: 'Kategori lain', value: tail }]);
    }

    const revenue = Math.max(0, Number(sum.revenue) || 0);
    const categoryTotal = categories.reduce((acc, row) => acc + row.value, 0);
    if (categoryTotal > 0 && revenue > 0) {
      categories = categories.map((row) => ({ ...row, value: (row.value / categoryTotal) * revenue }));
    }
    let sources = categories.map((row, index) => ({ ...row, color: SANKEY_COLORS[index % SANKEY_COLORS.length] }));
    if (!sources.length && revenue > 0) sources = [{ label: 'Penjualan', value: revenue, color: SANKEY_COLORS[0] }];

    const inventory = (stock || []).reduce((acc, product) => acc + (Number(product.inventoryValue) || 0), 0);
    if (inventory > 0) sources.push({ label: 'Nilai inventori', value: inventory, color: '#007f3d' });

    let total = sources.reduce((acc, row) => acc + row.value, 0);
    let sinks = [
      { label: 'HPP / Modal', value: Math.max(0, Number(sum.hpp) || 0), color: '#056FB5' },
      { label: 'Biaya operasional', value: Math.max(0, (Number(sum.fees) || 0) + (Number(sum.opex) || 0)), color: '#d97706' },
      { label: 'Laba bersih', value: Math.max(0, Number(sum.net) || 0), color: '#009345' }
    ].filter((row) => row.value > 0);

    // Fallback realistis ketika periode belum punya transaksi maupun stok.
    if (!(total > 0)) {
      sources = [
        { label: 'Hasil tani', value: 46000000, color: SANKEY_COLORS[0] },
        { label: 'Pupuk', value: 28000000, color: SANKEY_COLORS[1] },
        { label: 'Benih', value: 16000000, color: SANKEY_COLORS[2] },
        { label: 'Nilai inventori', value: 38000000, color: '#007f3d' }
      ];
      sinks = [
        { label: 'HPP / Modal', value: 48000000, color: '#056FB5' },
        { label: 'Biaya operasional', value: 12000000, color: '#d97706' },
        { label: 'Laba bersih', value: 30000000, color: '#009345' }
      ];
      total = sources.reduce((acc, row) => acc + row.value, 0);
    }

    const allocated = sinks.reduce((acc, row) => acc + row.value, 0);
    const remaining = total - allocated;
    if (remaining > total * 0.001) {
      sinks.push({ label: 'Sisa stok & lainnya', value: remaining, color: '#72a98a' });
    } else if (allocated > total && allocated > 0) {
      const scaleDown = total / allocated;
      sinks.forEach((row) => { row.value *= scaleDown; });
    }

    const W = 960;
    const H = 420;
    const nodeW = 14;
    const top = 40;
    const bottom = 24;
    const columnHeight = H - top - bottom;
    const gap = 10;
    const amountTotal = total || 1;
    const maxCount = Math.max(sources.length, sinks.length, 1);
    const usable = columnHeight - gap * (maxCount - 1);
    const pxPerUnit = usable / amountTotal;

    const layout = (rows, x) => {
      const columnTotal = usable + gap * Math.max(0, rows.length - 1);
      let y = top + (columnHeight - columnTotal) / 2;
      return rows.map((row) => {
        const height = Math.max(2, row.value * pxPerUnit);
        const node = { ...row, x, y, height };
        y += height + gap;
        return node;
      });
    };

    const leftX = 156;
    const midX = 486;
    const rightX = 792;
    const left = layout(sources, leftX);
    const right = layout(sinks, rightX);
    const midHeight = usable;
    const midY = top + (columnHeight - usable) / 2;

    const linkPath = (x0, y0, x1, y1, height, color, opacity) => {
      const mx = (x0 + x1) / 2;
      return `<path class="sankey-link" d="M${round(x0)},${round(y0)} C${round(mx)},${round(y0)} ${round(mx)},${round(y1)} ${round(x1)},${round(y1)} ` +
        `L${round(x1)},${round(y1 + height)} C${round(mx)},${round(y1 + height)} ${round(mx)},${round(y0 + height)} ${round(x0)},${round(y0 + height)} Z" ` +
        `fill="${color}" fill-opacity="${opacity}"></path>`;
    };

    const links = [];
    let inY = midY;
    left.forEach((node) => {
      links.push(linkPath(node.x + nodeW, node.y, midX, inY, node.height, node.color, 0.2));
      inY += node.height;
    });
    let outY = midY;
    right.forEach((node) => {
      links.push(linkPath(midX + nodeW, outY, node.x, node.y, node.height, node.color, 0.28));
      outY += node.height;
    });

    const nodeRect = (node) =>
      `<rect x="${round(node.x)}" y="${round(node.y)}" width="${nodeW}" height="${round(node.height)}" rx="3" fill="${node.color}">` +
      `<title>${esc(node.label)}: ${esc(short(node.value))}</title></rect>`;

    const label = (node, anchor, x) => {
      const cy = node.y + node.height / 2;
      const showValue = node.height >= 24;
      const labelY = showValue ? cy - 5 : cy;
      return `<text x="${round(x)}" y="${round(labelY)}" text-anchor="${anchor}" dominant-baseline="middle" ` +
        `font-size="12" font-weight="700" fill="#0f172a">${esc(node.label)}</text>` +
        (showValue
          ? `<text x="${round(x)}" y="${round(cy + 11)}" text-anchor="${anchor}" dominant-baseline="middle" ` +
            `font-size="10.5" fill="#64748b">${esc(short(node.value))}</text>`
          : '');
    };

    const svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Diagram Sankey aliran operasional total ${esc(short(total))}">` +
      links.join('') +
      `<rect x="${midX}" y="${round(midY)}" width="${nodeW}" height="${round(midHeight)}" rx="3" fill="#007f3d">` +
      `<title>Total aliran: ${esc(short(total))}</title></rect>` +
      left.map(nodeRect).join('') + right.map(nodeRect).join('') +
      `<text x="${midX + nodeW / 2}" y="${round(midY - 12)}" text-anchor="middle" font-size="11" font-weight="700" ` +
      `fill="#007f3d">Total aliran ${esc(short(total))}</text>` +
      left.map((node) => label(node, 'end', leftX - 10)).join('') +
      right.map((node) => label(node, 'start', rightX + nodeW + 10)).join('') +
      `</svg>`;
    host.innerHTML = svg;

    const badge = $('sankey-total');
    if (badge) badge.textContent = 'Total ' + short(total);
  }

  function renderDashboardTables(sales, stock) {
    const critical = stock.filter((p) => p.status === 'critical' || p.status === 'warning').sort((a, b) => (a.cover || 999) - (b.cover || 999)).slice(0, 6);
    $('table-dashboard-stock').innerHTML = critical.length
      ? critical.map((p) => {
          const st = STATUS_MAP[p.status];
          return `<tr>
            <td><div class="font-semibold text-slate-700">${p.name}</div><div class="text-[10.5px] text-slate-400 font-mono">${p.sku}</div></td>
            <td class="font-mono">${D.num(p.warehouseStock)} <span class="text-slate-400 text-[10px]">${p.unit}</span></td>
            <td class="font-mono">${p.cover ? Math.round(p.cover) + ' hari' : '-'}</td>
            <td><span class="badge ${st.cls}">${st.label}</span></td>
          </tr>`;
        }).join('')
      : `<tr><td colspan="4" class="text-center text-slate-400 py-6">Semua stok dalam kondisi sehat</td></tr>`;

    const recent = [...sales].sort((a, b) => new Date(b.ts) - new Date(a.ts)).slice(0, 6);
    $('table-recent-sales').innerHTML = recent.map((s) => `
      <tr>
        <td class="font-mono text-[11px] text-agri-800 font-semibold">${s.invoice}</td>
        <td class="text-[11px] text-slate-500">${fmtDate(s.ts, true)}</td>
        <td><span class="badge bg-slate-100 text-slate-600">${s.paymentLabel}</span></td>
        <td class="text-right font-mono font-semibold">${money(s.total)}</td>
      </tr>`).join('') || `<tr><td colspan="4" class="text-center text-slate-400 py-6">Belum ada transaksi pada periode ini</td></tr>`;
  }

  /* ---------------- Penjualan ---------------- */
  function renderSalesView(sales, srs, range, sum, stock) {
    $('sales-revenue').textContent = short(sum.revenue);
    $('sales-revenue-sub').textContent = `${range.label} · ${sum.transactions} transaksi`;
    $('sales-units').textContent = D.num(sum.items);
    $('sales-units-sub').textContent = `${sum.unitsPerTx.toFixed(1)} unit per transaksi`;
    $('sales-avg').textContent = short(sum.avgTicket);
    $('sales-avg-sub').textContent = `Median item ${sum.items ? Math.round(sum.items / Math.max(1, sum.transactions)) : 0} per transaksi`;
    $('sales-discount').textContent = short(sum.discount);
    $('sales-discount-sub').textContent = `${sum.revenue ? ((sum.discount / (sum.revenue + sum.discount)) * 100).toFixed(1) : 0}% dari penjualan bruto`;

    const granLabel = { hour: 'Jam', day: 'Hari', month: 'Bulan', year: 'Tahun', week: 'Minggu' }[range.gran] || 'Hari';
    $('sales-gran-label').textContent = granLabel;

    const best = srs.slice().sort((a, b) => b.revenue - a.revenue)[0];
    $('sales-peak').textContent = best ? `Terbaik: ${best.label} - ${short(best.revenue)}` : 'Belum ada data';

    chart('chart-sales', {
      type: 'line',
      data: {
        labels: srs.map((x) => x.label),
        datasets: [
          {
            label: 'Omzet', data: srs.map((x) => x.revenue), borderColor: '#009345',
            backgroundColor: (ctx) => {
              const g = ctx.chart.ctx.createLinearGradient(0, 0, 0, 280);
              g.addColorStop(0, '#00934533'); g.addColorStop(1, '#00934500');
              return g;
            },
            borderWidth: 2.5, fill: true, tension: 0.35, pointRadius: srs.length > 40 ? 0 : 2.5, pointBackgroundColor: '#009345'
          },
          { label: 'Jumlah Transaksi', data: srs.map((x) => x.tx), borderColor: '#94a3b8', borderDash: [4, 4], borderWidth: 1.8, pointRadius: 0, yAxisID: 'y1', tension: 0.3 }
        ]
      },
      options: interactiveChart({
        ...baseOpts(),
        scales: {
          x: { grid: { display: false }, ticks: { maxRotation: 0, autoSkip: true, font: { size: 10 } } },
          y: { grid: { color: '#eef2f0' }, ticks: { callback: (v) => short(v), font: { family: 'Inter', size: 10 } } },
          y1: { position: 'right', grid: { display: false }, ticks: { font: { family: 'Inter', size: 10 }, callback: (v) => v } }
        }
      }, (index) => { const point = srs[index]; if (point) drillTo('date', point.key, point.label, 'penjualan', bucketRange(point.key, range.gran)); })
    });

    const cats = D.categoryMix(sales);
    const catTotal = cats.reduce((s, c) => s + c.revenue, 0) || 1;
    $('table-categories').innerHTML = cats.map((c) => `
      <tr>
        <td class="font-semibold text-slate-700">${c.category}</td>
        <td class="font-mono">${D.num(c.qty)}</td>
        <td class="text-right font-mono">${money(c.revenue)}</td>
        <td class="text-right">
          <div class="flex items-center justify-end gap-2">
            <div class="w-16 h-1.5 bg-slate-100 rounded-full overflow-hidden"><div class="h-full bg-agri-500" style="width:${(c.revenue / catTotal) * 100}%"></div></div>
            <span class="font-mono text-[11px]">${((c.revenue / catTotal) * 100).toFixed(0)}%</span>
          </div>
        </td>
      </tr>`).join('') || `<tr><td colspan="4" class="text-center text-slate-400 py-6">Tidak ada data</td></tr>`;

    const byCashier = new Map();
    sales.forEach((s) => {
      const cur = byCashier.get(s.cashier) || { name: s.cashier, tx: 0, revenue: 0 };
      cur.tx++; cur.revenue += s.total;
      byCashier.set(s.cashier, cur);
    });
    $('table-cashiers').innerHTML = [...byCashier.values()].sort((a, b) => b.revenue - a.revenue).map((c) => `
      <tr>
        <td class="font-semibold text-slate-700">${c.name}</td>
        <td class="font-mono">${D.num(c.tx)}</td>
        <td class="text-right font-mono">${money(c.revenue)}</td>
        <td class="text-right font-mono text-slate-500">${money(c.revenue / c.tx)}</td>
      </tr>`).join('') || `<tr><td colspan="4" class="text-center text-slate-400 py-6">Tidak ada data</td></tr>`;

    if (state.view === 'penjualan') renderSalesTable();
    else if (state.transactionAbort) state.transactionAbort.abort();
  }

  function transactionStatus(status) {
    const map = {
      baru: ['Pending', 'bg-amber-50 text-amber-700 border-amber-200'],
      diproses: ['Diproses', 'bg-blue-50 text-blue-700 border-blue-200'],
      dikirim: ['Dikirim', 'bg-violet-50 text-violet-700 border-violet-200'],
      selesai: ['Selesai', 'bg-emerald-50 text-emerald-700 border-emerald-200'],
      batal: ['Dibatalkan', 'bg-rose-50 text-rose-700 border-rose-200'],
      refund: ['Refund', 'bg-purple-50 text-purple-700 border-purple-200']
    };
    return map[status] || [status || '-', 'bg-slate-100 text-slate-600 border-slate-200'];
  }

  function paymentStatusLabel(status) {
    return ({ lunas: 'Lunas', belum_dibayar: 'Belum dibayar', menunggu_verifikasi: 'Menunggu verifikasi', gagal: 'Gagal' })[status] || status || '-';
  }

  function paymentMethodLabel(value) {
    return ({ cod: 'Bayar di Tempat (Kasir)', transfer: 'Transfer Bank', cash: 'Tunai', qris: 'QRIS' })[String(value || '').toLowerCase()] || value || '-';
  }

  function receiptLink(transaction, mode) {
    const params = new URLSearchParams({ id: transaction.id, from: 'erp' });
    if (mode) params.set('auto', mode);
    return `/toko/receipt/?${params.toString()}`;
  }

  function localDateInputMs(value, end = false) {
    const startOfDay = D.wibDateFromKey(value);
    if (!startOfDay) return null;
    return startOfDay.getTime() + (end ? D.DAY_MS : 0);
  }

  async function renderSalesTable(page = state.transactionPage || 1) {
    const body = $('table-sales');
    if (!body) return;
    if (state.transactionAbort) state.transactionAbort.abort();
    const controller = new AbortController();
    state.transactionAbort = controller;
    const requestId = ++state.transactionRequestId;
    const q = ($('sales-search')?.value || '').trim();
    const range = state.range || computeRange();
    const params = new URLSearchParams({ page: String(page), limit: '25' });
    if (q) params.set('q', q);

    const fromValue = $('transaction-date-from')?.value;
    const toValue = $('transaction-date-to')?.value;
    const useAllDatabaseRange = state.preset === 'all' && !state.rangeOverride;
    const rangeStart = useAllDatabaseRange ? null : range.start.getTime();
    const rangeEnd = useAllDatabaseRange ? null : range.end.getTime() + 1;
    let fromMs = fromValue ? localDateInputMs(fromValue) : rangeStart;
    let toMs = toValue ? localDateInputMs(toValue, true) : rangeEnd;
    if (!useAllDatabaseRange && fromValue && fromMs !== null) fromMs = Math.max(fromMs, range.start.getTime());
    if (!useAllDatabaseRange && toValue && toMs !== null) toMs = Math.min(toMs, range.end.getTime() + 1);
    if (fromMs !== null) params.set('from', String(fromMs));
    if (toMs !== null) params.set('to', String(toMs));

    const status = $('transaction-status')?.value;
    const payment = $('transaction-payment')?.value;
    const min = $('transaction-min')?.value.trim();
    const max = $('transaction-max')?.value.trim();
    if (status) params.set('status', status);
    if (payment) params.set('payment', payment);
    if (state.drill?.type === 'category') params.set('category', state.drill.value);
    if (state.drill?.type === 'product') params.set('sku', state.drill.value);
    if (state.drill?.type === 'payment') params.set('dashboardPayment', state.drill.value);
    if (min) params.set('min', min);
    if (max) params.set('max', max);

    const errorBox = $('transaction-filter-error');
    if ((fromValue && localDateInputMs(fromValue) === null) || (toValue && localDateInputMs(toValue, true) === null) || (min && (!Number.isFinite(Number(min)) || Number(min) < 0)) || (max && (!Number.isFinite(Number(max)) || Number(max) < 0)) || (min && max && Number(min) > Number(max))) {
      errorBox.textContent = 'Periksa kembali rentang tanggal dan nominal transaksi.';
      errorBox.classList.remove('hidden');
      $('transaction-loading').classList.add('hidden');
      $('transaction-table-wrap').setAttribute('aria-busy', 'false');
      $('transaction-result-count').textContent = 'Filter tidak valid';
      $('transaction-page-info').textContent = '-';
      $('transaction-prev').disabled = true;
      $('transaction-next').disabled = true;
      body.innerHTML = '<tr><td colspan="8" class="text-center text-rose-600 py-8">Filter belum valid.</td></tr>';
      return;
    }
    errorBox.classList.add('hidden');
    if (min) params.set('min', String(Math.floor(Number(min))));
    if (max) params.set('max', String(Math.floor(Number(max))));
    state.transactionPage = page;
    $('transaction-table-wrap').setAttribute('aria-busy', 'true');
    $('transaction-loading').classList.remove('hidden');
    $('sales-search-clear').classList.toggle('hidden', !q);
    $('transaction-result-count').textContent = 'Mencari transaksi…';
    body.innerHTML = '<tr><td colspan="8" class="text-center text-slate-500 py-8"><span class="inline-flex items-center gap-2"><i data-lucide="loader-circle" class="w-4 h-4 animate-spin"></i>Memuat transaksi…</span></td></tr>';
    if (window.lucide) window.lucide.createIcons();

    try {
      const response = await fetch('/api/transactions?' + params.toString(), { credentials: 'same-origin', signal: controller.signal });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'Transaksi gagal dimuat.');
      if (requestId !== state.transactionRequestId) return;
      state.transactions = Array.isArray(result.transactions) ? result.transactions : [];
      state.transactionTotal = Number(result.total) || 0;
      state.transactionPages = Number(result.pages) || 0;
      const total = state.transactionTotal;
      $('transaction-result-count').textContent = `${total.toLocaleString('id-ID')} transaksi`;
      $('transaction-page-info').textContent = total ? `Halaman ${result.page} dari ${result.pages} · ${total.toLocaleString('id-ID')} transaksi` : '0 transaksi';
      $('transaction-prev').disabled = page <= 1;
      $('transaction-next').disabled = !result.pages || page >= result.pages;
      body.innerHTML = state.transactions.map((transaction) => {
        const [statusLabel, statusClass] = transactionStatus(transaction.status);
        const itemCount = (transaction.items || []).reduce((sum, item) => sum + (Number(item.qty) || 0), 0);
        const itemSummary = (transaction.items || []).slice(0, 2).map((item) => `${esc(item.name || 'Produk')} ×${Number(item.qty) || 0}`).join(', ');
        const extra = Math.max(0, (transaction.items || []).length - 2);
        return `<tr>
          <td><span class="font-mono text-[11px] font-bold text-agri-800">${esc(transaction.code || transaction.id)}</span><span class="block mt-1 text-[10px] text-slate-400">${transaction.channel === 'offline' ? 'Kasir offline' : 'Pesanan online'}</span></td>
          <td class="text-[11px] text-slate-500 whitespace-nowrap">${esc(fmtDate(transaction.createdAt, true))}</td>
          <td><span class="font-semibold text-slate-700">${esc(transaction.customer?.name || 'Pelanggan Umum')}</span><span class="block mt-1 text-[10px] font-mono text-slate-400">${esc(transaction.customer?.phone || '-')}</span></td>
          <td class="max-w-[240px]"><span class="block truncate text-[11px] text-slate-700" title="${esc(itemSummary)}">${itemSummary || '-'}${extra ? ` <span class="text-agri-700">+${extra} lainnya</span>` : ''}</span><span class="block mt-1 text-[10px] text-slate-400">${itemCount.toLocaleString('id-ID')} item</span></td>
          <td class="text-right whitespace-nowrap font-mono font-bold">${money(transaction.total)}</td>
          <td><span class="badge bg-slate-100 text-slate-600">${esc(paymentMethodLabel(transaction.paymentLabel) || transaction.payment || '-')}</span></td>
          <td><span class="badge border ${statusClass}">${esc(statusLabel)}</span></td>
          <td><button type="button" data-transaction-detail="${esc(transaction.id)}" class="whitespace-nowrap rounded-lg border border-agri-200 bg-agri-50 px-2.5 py-1.5 text-[11px] font-bold text-agri-700 hover:bg-agri-100">Detail</button></td>
        </tr>`;
      }).join('') || '<tr><td colspan="8" class="text-center text-slate-500 py-8">Transaksi tidak ditemukan</td></tr>';
      if (window.lucide) window.lucide.createIcons();
    } catch (error) {
      if (error.name === 'AbortError' || requestId !== state.transactionRequestId) return;
      errorBox.textContent = error.message || 'Terjadi kesalahan saat memuat transaksi.';
      errorBox.classList.remove('hidden');
      $('transaction-result-count').textContent = 'Pencarian gagal';
      $('transaction-page-info').textContent = '-';
      $('transaction-prev').disabled = true;
      $('transaction-next').disabled = true;
      body.innerHTML = '<tr><td colspan="8" class="text-center text-rose-600 py-8">Riwayat transaksi gagal dimuat.</td></tr>';
    } finally {
      if (requestId === state.transactionRequestId) {
        $('transaction-loading').classList.add('hidden');
        $('transaction-table-wrap').setAttribute('aria-busy', 'false');
      }
    }
  }

  function showTransactionDetail(id) {
    const transaction = state.transactions.find((item) => item.id === id);
    if (!transaction) return;
    const [statusLabel, statusClass] = transactionStatus(transaction.status);
    const items = transaction.items || [];
    $('transaction-detail-code').textContent = transaction.code || transaction.id;
    $('transaction-detail-content').innerHTML = `
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
        <div class="rounded-xl border border-slate-100 p-3"><p class="text-slate-400">Tanggal transaksi</p><p class="mt-1 font-semibold text-slate-800">${esc(fmtDate(transaction.createdAt, true))}</p></div>
        <div class="rounded-xl border border-slate-100 p-3"><p class="text-slate-400">Pelanggan</p><p class="mt-1 font-semibold text-slate-800">${esc(transaction.customer?.name || 'Pelanggan Umum')}</p><p class="mt-1 text-slate-500">${esc(transaction.customer?.phone || '-')} · ${esc(transaction.customer?.email || '-')}</p>${transaction.customer?.address ? `<p class="mt-1 text-slate-500">${esc(transaction.customer.address)}</p>` : ''}</div>
      </div>
      <div class="overflow-x-auto rounded-xl border border-slate-100"><table class="data min-w-[540px]"><thead><tr><th>Produk</th><th class="text-right">Qty</th><th class="text-right">Harga satuan</th><th class="text-right">Subtotal</th></tr></thead><tbody>${items.map((item) => {
        const qty = Number(item.qty) || 0;
        const price = Number(item.price) || 0;
        return `<tr><td><span class="font-semibold text-slate-700">${esc(item.name || item.sku || 'Produk')}</span><span class="block text-[10px] text-slate-400">${esc(item.sku || item.id || '')}</span></td><td class="text-right font-mono">${qty.toLocaleString('id-ID')}</td><td class="text-right font-mono">${money(price)}</td><td class="text-right font-mono font-semibold">${money(Number(item.subtotal) || price * qty)}</td></tr>`;
      }).join('')}</tbody></table></div>
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div class="space-y-2 text-xs"><p><span class="text-slate-400">Status transaksi:</span> <span class="badge border ${statusClass}">${esc(statusLabel)}</span></p><p><span class="text-slate-400">Sumber transaksi:</span> <b>${esc(transaction.channel === 'offline' ? 'Kasir offline' : 'Pesanan online (Toko)')}</b></p><p><span class="text-slate-400">Metode pembayaran:</span> <b>${esc(paymentMethodLabel(transaction.paymentLabel) || transaction.payment || '-')}</b></p><p><span class="text-slate-400">Status pembayaran:</span> <b>${esc(paymentStatusLabel(transaction.paymentStatus))}</b></p><p><span class="text-slate-400">Kasir:</span> <b>${esc(transaction.cashier || '-')}</b></p></div>
        <div class="space-y-1.5 text-xs sm:text-right"><p><span class="text-slate-500">Subtotal</span><b class="ml-3">${money(transaction.subtotal)}</b></p><p><span class="text-slate-500">Diskon</span><b class="ml-3">${money(transaction.discount)}</b></p><p><span class="text-slate-500">Pajak</span><b class="ml-3">${money(transaction.tax)}</b></p><p><span class="text-slate-500">Ongkos kirim</span><b class="ml-3">${transaction.shipping === null ? 'Tidak dicatat sistem' : money(transaction.shipping)}</b></p><p class="border-t border-slate-100 pt-2 text-sm"><span class="font-bold text-slate-700">Total pembayaran</span><b class="ml-3 text-agri-800">${money(transaction.total)}</b></p></div>
      </div>
      ${transaction.channel === 'online' ? `<div class="flex flex-wrap items-center gap-2 rounded-xl border border-agri-200 bg-agri-50 p-3">
        <span class="mr-auto text-xs font-bold text-agri-800">Struk digital transaksi ini</span>
        <a href="${receiptLink(transaction)}" target="_blank" rel="noopener" class="rounded-lg border border-agri-200 bg-white px-2.5 py-1.5 text-[11px] font-bold text-agri-700 hover:bg-agri-100">Buka Struk</a>
        <a href="${receiptLink(transaction, 'pdf')}" target="_blank" rel="noopener" class="rounded-lg border border-agri-200 bg-white px-2.5 py-1.5 text-[11px] font-bold text-agri-700 hover:bg-agri-100">Unduh PDF</a>
        <a href="${receiptLink(transaction, 'print')}" target="_blank" rel="noopener" class="rounded-lg border border-agri-200 bg-white px-2.5 py-1.5 text-[11px] font-bold text-agri-700 hover:bg-agri-100">Cetak Ulang</a>
      </div>` : ''}
      <div class="rounded-xl bg-slate-50 p-3 text-xs"><p class="font-bold text-slate-600">Catatan transaksi</p><p class="mt-1 whitespace-pre-wrap text-slate-500">${esc(transaction.note || 'Tidak ada catatan.')}</p></div>`;
    $('transaction-detail-dialog').showModal();
    if (window.lucide) window.lucide.createIcons();
  }

  function closeTransactionDetail() {
    const dialog = $('transaction-detail-dialog');
    if (dialog?.open) dialog.close();
  }

  /* ---------------- Stok ---------------- */
  function renderStockView(stock, sales, range) {
    const invValue = stock.reduce((s, p) => s + p.inventoryValue, 0);
    const critical = stock.filter((p) => p.status === 'critical' || p.status === 'warning');
    const days = Math.max(1, Math.round((range.end - range.start) / 86400000));
    const cogs = sales.reduce((s, x) => s + x.hpp, 0);
    const turns = invValue ? (cogs * (365 / days)) / invValue : 0;

    $('stock-sku').textContent = stock.length;
    $('stock-value').textContent = short(invValue);
    $('stock-critical').textContent = critical.length;
    $('stock-turns').textContent = turns.toFixed(1) + 'x';

    // Pergerakan stok per bucket
    const moves = D.stockMovesIn(range);
    const buckets = new Map();
    const keyOf = (d) => range.gran === 'month' ? D.monthKey(d) : D.dateKey(d);
    const addBucket = (key, label) => {
      if (!buckets.has(key)) buckets.set(key, { key, label, masuk: 0, keluar: 0, adj: 0 });
      return buckets.get(key);
    };

    moves.forEach((m) => {
      const d = new Date(m.ts);
      const b = addBucket(keyOf(d), range.gran === 'month' ? d.toLocaleDateString('id-ID', { month: 'short' }) : d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short' }));
      if (m.type === 'IN') b.masuk += m.qty;
      else if (m.type === 'OUT') b.keluar += m.qty;
      else b.adj += m.qty;
    });
    sales.forEach((s) => {
      const d = new Date(s.ts);
      const b = addBucket(keyOf(d), range.gran === 'month' ? d.toLocaleDateString('id-ID', { month: 'short' }) : d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short' }));
      b.keluar += s.items.reduce((a, i) => a + i.qty, 0);
    });

    const flow = [...buckets.values()].sort((a, b) => (a.key < b.key ? -1 : 1)).slice(-24);

    chart('chart-stock-flow', {
      type: 'bar',
      data: {
        labels: flow.map((f) => f.label),
        datasets: [
          { label: 'Barang Masuk', data: flow.map((f) => f.masuk), backgroundColor: '#9fdab5', borderRadius: 4, barPercentage: 0.7 },
          { label: 'Terjual / Keluar', data: flow.map((f) => f.keluar), backgroundColor: '#009345', borderRadius: 4, barPercentage: 0.7 }
        ]
      },
      options: interactiveChart(baseOpts(false), (index) => {
        const bucket = flow[index];
        if (bucket) drillTo('date', bucket.key, bucket.label, 'stok', bucketRange(bucket.key, range.gran === 'month' ? 'month' : 'day'));
      })
    });

    const groups = { critical: 0, warning: 0, overstock: 0, healthy: 0 };
    stock.forEach((p) => groups[p.status]++);
    const statusItems = [
      { key: 'critical', label: 'Kritis - restock segera', color: 'bg-rose-500' },
      { key: 'warning', label: 'Menipis - pantau ketat', color: 'bg-amber-500' },
      { key: 'overstock', label: 'Berlebih - modal tertahan', color: 'bg-blue-500' },
      { key: 'healthy', label: 'Sehat - stok ideal', color: 'bg-emerald-500' }
    ];
    $('stock-status-list').innerHTML = statusItems.map((s) => `
      <div class="flex items-center justify-between text-[11.5px]">
        <span class="flex items-center gap-2 text-slate-600"><span class="w-2.5 h-2.5 rounded-full ${s.color}"></span>${s.label}</span>
        <span class="font-mono font-bold text-slate-700">${groups[s.key]} SKU</span>
      </div>
      <div class="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden mb-1"><div class="h-full ${s.color}" style="width:${(groups[s.key] / stock.length) * 100}%"></div></div>
    `).join('');

    renderInventory();
    renderStockMoves(moves, range);
    renderPurchases(range);
  }

  function renderInventory() {
    const q = ($('stock-search')?.value || '').toLowerCase().trim();
    let rows = D.stockStatus();
    if (state.drill?.type === 'low-stock') rows = rows.filter((p) => p.status === 'critical' || p.status === 'warning');
    if (state.drill?.type === 'product') rows = rows.filter((p) => p.sku === state.drill.value);
    if (q) rows = rows.filter((p) => p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q) || p.category.toLowerCase().includes(q));
    rows.sort((a, b) => {
      const order = { critical: 0, warning: 1, overstock: 2, healthy: 3 };
      return order[a.status] - order[b.status] || a.name.localeCompare(b.name);
    });

    $('table-inventory').innerHTML = rows.map((p) => {
      const st = STATUS_MAP[p.status];
      const suggest = p.status === 'critical' || p.status === 'warning'
        ? Math.max(10, Math.ceil((p.velocity || 1) * 21) - p.warehouseStock)
        : 0;
      return `<tr>
        <td class="font-mono text-[10.5px] text-slate-500">${p.sku}</td>
        <td class="font-semibold text-slate-700 max-w-[220px] truncate" title="${p.name}">${p.name}</td>
        <td><span class="badge bg-agri-50 text-agri-700 border border-agri-100">${p.category}</span></td>
        <td class="text-right font-mono">${D.num(p.warehouseStock)}</td>
        <td class="text-right font-mono ${p.shelfCurrent <= p.shelfMin ? 'text-rose-600 font-bold' : ''}">${D.num(p.shelfCurrent)}</td>
        <td class="text-right font-mono">${D.num(p.qty30)}</td>
        <td class="text-right font-mono">${p.cover ? Math.round(p.cover) + 'h' : '-'}</td>
        <td><span class="badge ${st.cls}">${st.label}</span></td>
        <td class="text-right font-mono ${suggest ? 'text-agri-700 font-bold' : 'text-slate-400'}">${suggest ? '+' + D.num(suggest) : '-'}</td>
      </tr>`;
    }).join('') || `<tr><td colspan="9" class="text-center text-slate-400 py-8">Tidak ada produk cocok</td></tr>`;
  }

  function renderStockMoves(moves, range) {
    const rows = moves.slice().sort((a, b) => new Date(b.ts) - new Date(a.ts)).slice(0, 80);
    const typeBadge = {
      IN: 'bg-emerald-50 text-emerald-700', OUT: 'bg-rose-50 text-rose-700', ADJ: 'bg-blue-50 text-blue-700'
    };
    $('table-stock-moves').innerHTML = rows.map((m) => `
      <tr>
        <td class="text-[11px] text-slate-500 whitespace-nowrap">${fmtDate(m.ts, true)}</td>
        <td><span class="badge ${typeBadge[m.type] || 'bg-slate-100 text-slate-600'}">${m.type === 'IN' ? 'Masuk' : m.type === 'OUT' ? 'Keluar' : 'Adjust'}</span></td>
        <td class="max-w-[200px] truncate" title="${m.name}">${m.name}</td>
        <td class="text-right font-mono ${m.type === 'IN' ? 'text-emerald-700' : m.type === 'OUT' ? 'text-rose-600' : 'text-blue-600'}">${m.type === 'IN' ? '+' : m.type === 'OUT' ? '−' : ''}${D.num(m.qty)}</td>
      </tr>`).join('') || `<tr><td colspan="4" class="text-center text-slate-400 py-6">Belum ada pergerakan stok</td></tr>`;
  }

  function renderPurchases(range) {
    const rows = D.purchasesIn(range).slice().sort((a, b) => new Date(b.ts) - new Date(a.ts)).slice(0, 60);
    $('table-purchases').innerHTML = rows.map((p) => `
      <tr>
        <td class="text-[11px] text-slate-500 whitespace-nowrap">${fmtDate(p.ts)}</td>
        <td class="max-w-[220px] truncate" title="${p.name}">${p.name}</td>
        <td class="text-right font-mono">${D.num(p.qty)}</td>
        <td class="text-right font-mono font-semibold">${money(p.total)}</td>
      </tr>`).join('') || `<tr><td colspan="4" class="text-center text-slate-400 py-6">Tidak ada pembelian pada periode ini</td></tr>`;
  }

  /* ---------------- Keuangan ---------------- */
  function renderFinanceView(sum, expenses, range) {
    $('fin-revenue').textContent = short(sum.revenue);
    $('fin-revenue-sub').textContent = range.label;
    $('fin-hpp').textContent = short(sum.hpp);
    $('fin-hpp-sub').textContent = `${sum.revenue ? ((sum.hpp / sum.revenue) * 100).toFixed(1) : 0}% dari pendapatan`;
    $('fin-opex').textContent = short(sum.opex);
    $('fin-opex-sub').textContent = `${expenses.length} pos biaya`;
    $('fin-net').textContent = short(sum.net);
    $('fin-net-sub').textContent = `Margin bersih ${sum.revenue ? ((sum.net / sum.revenue) * 100).toFixed(1) : 0}%`;

    const financialMonths = D.monthlyFinancials();
    const months = range.preset === 'custom'
      ? financialMonths.filter((m) => m.key >= D.monthKey(range.start) && m.key <= D.monthKey(range.end))
      : financialMonths.slice(-12);
    chart('chart-finance', {
      type: 'bar',
      data: {
        labels: months.map((m) => m.label),
        datasets: [
          { label: 'Pendapatan', data: months.map((m) => m.revenue), backgroundColor: '#c4e8d1', borderRadius: 4, barPercentage: 0.75 },
          { label: 'Laba Kotor', data: months.map((m) => m.gross), backgroundColor: '#5fc684', borderRadius: 4, barPercentage: 0.75 },
          { type: 'line', label: 'Laba Bersih', data: months.map((m) => m.net), borderColor: '#00572b', backgroundColor: '#00572b', borderWidth: 2.5, tension: 0.35, pointRadius: 3, fill: false }
        ]
      },
      options: interactiveChart(baseOpts(), (index) => { const month = months[index]; if (month) drillTo('date', month.key, month.label, 'keuangan', bucketRange(month.key, 'month')); })
    });

    const byName = new Map();
    expenses.forEach((e) => byName.set(e.name, (byName.get(e.name) || 0) + e.amount));
    const totalOpex = [...byName.values()].reduce((a, b) => a + b, 0) || 1;
    $('opex-breakdown').innerHTML = [...byName.entries()].sort((a, b) => b[1] - a[1]).map(([name, amount]) => `
      <div>
        <div class="flex items-center justify-between text-[11.5px] mb-0.5">
          <span class="text-slate-600">${name}</span>
          <span class="font-mono font-semibold text-slate-700">${short(amount)}</span>
        </div>
        <div class="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden"><div class="h-full bg-agri-500" style="width:${(amount / totalOpex) * 100}%"></div></div>
      </div>`).join('') || '<p class="text-[11.5px] text-slate-400">Tidak ada biaya pada periode ini.</p>';
    $('opex-total').textContent = money(totalOpex);

    const all = (range.preset === 'custom' ? months : financialMonths).slice().reverse();
    $('table-finance').innerHTML = all.map((m) => {
      const margin = m.revenue ? (m.net / m.revenue) * 100 : 0;
      return `<tr>
        <td class="font-semibold text-slate-700 whitespace-nowrap">${m.label}</td>
        <td class="text-right font-mono">${money(m.revenue)}</td>
        <td class="text-right font-mono text-slate-500">${money(m.hpp)}</td>
        <td class="text-right font-mono">${money(m.gross)}</td>
        <td class="text-right font-mono text-slate-500">${money(m.fees)}</td>
        <td class="text-right font-mono text-slate-500">${money(m.opex)}</td>
        <td class="text-right font-mono font-bold ${m.net >= 0 ? 'text-agri-700' : 'text-rose-600'}">${money(m.net)}</td>
        <td class="text-right"><span class="badge ${margin >= 10 ? 'bg-emerald-50 text-emerald-700' : margin >= 0 ? 'bg-amber-50 text-amber-700' : 'bg-rose-50 text-rose-700'}">${margin.toFixed(1)}%</span></td>
      </tr>`;
    }).join('') || `<tr><td colspan="8" class="text-center text-slate-400 py-8">Belum ada data keuangan</td></tr>`;
  }

  /* ---------------- Pengaturan ---------------- */
  const AI_DEFAULTS = {
    openai: { endpoint: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o-mini' },
    ollama: { endpoint: 'http://localhost:11434', model: 'llama3.1' }
  };
  const integrationState = {
    checkedAt: null,
    online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    authOk: null,
    catalogOk: null,
    checking: false,
    pendingCheck: null
  };
  const savedNoteTimers = {};

  function flashNote(id, message) {
    const note = $(id);
    if (!note) return;
    if (message) note.textContent = message;
    note.classList.remove('hidden');
    clearTimeout(savedNoteTimers[id]);
    savedNoteTimers[id] = setTimeout(() => note.classList.add('hidden'), 2600);
  }

  function setAiTestResult(tone, message) {
    const box = $('ai-test-result');
    if (!box) return;
    const tones = { loading: true, ok: true, warn: true, err: true };
    box.className = `settings-alert is-${tones[tone] ? tone : 'loading'}`;
    box.textContent = message;
  }

  function applyAiProviderUI(provider, options = {}) {
    const local = provider === 'local';
    const fields = $('ai-cloud-fields');
    const endpoint = $('set-ai-endpoint');
    const model = $('set-ai-model');
    const key = $('set-ai-key');
    const keyToggle = $('toggle-ai-key');
    if (fields) {
      fields.style.opacity = local ? '0.55' : '1';
      fields.style.pointerEvents = local ? 'none' : 'auto';
    }
    if (endpoint) {
      endpoint.disabled = local;
      endpoint.placeholder = provider === 'ollama' ? 'http://localhost:11434' : 'https://api.openai.com/v1/chat/completions';
    }
    if (model) {
      model.disabled = local;
      model.placeholder = provider === 'ollama' ? 'llama3.1' : 'gpt-4o-mini';
    }
    if (key) {
      key.disabled = local;
      key.placeholder = provider === 'ollama' ? 'Tidak diperlukan untuk Ollama' : 'sk-…';
      if (local && key.type !== 'password') {
        key.type = 'password';
        if (keyToggle) {
          keyToggle.setAttribute('aria-label', 'Tampilkan API key');
          keyToggle.setAttribute('title', 'Tampilkan API key');
          keyToggle.innerHTML = '<i data-lucide="eye" class="w-4 h-4"></i>';
        }
      }
    }
    if (keyToggle) keyToggle.disabled = local;
    const note = $('ai-provider-note');
    if (note) {
      note.textContent = local
        ? 'Analitik Lokal berjalan offline di browser - tidak memerlukan endpoint, model, atau API key.'
        : provider === 'ollama'
          ? 'Ollama memanggil server lokal Anda. Pastikan server Ollama berjalan dan mengizinkan origin ini.'
          : 'Mode cloud memakai endpoint OpenAI-compatible. API key hanya disimpan di browser ini.';
    }
    const modeBadge = $('ai-settings-mode');
    if (modeBadge) {
      modeBadge.textContent = local ? 'Analitik Lokal (offline)' : provider === 'ollama' ? 'Ollama (lokal)' : 'Cloud AI';
    }
    if (options.applyDefaults && !local) {
      const def = AI_DEFAULTS[provider] || AI_DEFAULTS.openai;
      const endpointValue = endpoint ? endpoint.value.trim() : '';
      const modelValue = model ? model.value.trim() : '';
      if (endpoint && (!endpointValue
        || (/api\.openai\.com/.test(endpointValue) && provider === 'ollama')
        || (/localhost:11434/.test(endpointValue) && provider === 'openai'))) {
        endpoint.value = def.endpoint;
      }
      if (model && (!modelValue || ['gpt-4o-mini', 'llama3.1'].includes(modelValue))) {
        model.value = def.model;
      }
    }
  }

  function formatSync(iso) {
    return iso ? fmtDate(iso, true) : 'Belum ada';
  }

  function setIntegrationBadge(id, tone, text) {
    const badge = $(id);
    if (!badge) return;
    const tones = { active: true, inactive: true, down: true, checking: true };
    badge.className = 'settings-badge is-' + (tones[tone] ? tone : 'inactive');
    badge.textContent = text;
  }

  function readQueueState() {
    let pending = 0;
    let snapshotAt = null;
    try {
      const queue = JSON.parse(localStorage.getItem('agripos_pending_sales') || '[]');
      pending = Array.isArray(queue) ? queue.length : 0;
    } catch (e) { pending = 0; }
    try {
      const snap = JSON.parse(localStorage.getItem('agripos_catalog_snapshot') || 'null');
      const ts = snap && snap.ts ? new Date(snap.ts) : null;
      if (ts && !Number.isNaN(ts.getTime())) snapshotAt = ts.toISOString();
    } catch (e) { snapshotAt = null; }
    return { pending, snapshotAt };
  }

  function renderIntegrationStatus(db) {
    const settings = db.settings || {};
    const online = integrationState.online && (typeof navigator === 'undefined' || navigator.onLine !== false);
    const supported = typeof BroadcastChannel !== 'undefined';

    const netText = $('integration-network-text');
    if (netText) {
      netText.textContent = !online
        ? 'Offline - perangkat tidak terhubung'
        : integrationState.checking || integrationState.checkedAt === null
          ? 'Memeriksa koneksi…'
          : integrationState.authOk && integrationState.catalogOk
            ? 'Terhubung · server & kanal siap'
            : 'Terputus dari server';
    }

    const syncCandidates = [settings.lastSyncAt, settings.lastKasirSync, settings.lastGudangSync, settings.lastCatalogSync].filter(Boolean);
    const lastSyncRaw = settings.lastSyncAt || (syncCandidates.length ? syncCandidates.slice().sort().pop() : null);
    const lastSyncLabel = formatSync(lastSyncRaw);
    const lastSyncEl = $('integration-last-sync');
    if (lastSyncEl) { lastSyncEl.textContent = lastSyncLabel; lastSyncEl.title = lastSyncLabel; }

    const lastCheckEl = $('integration-last-check');
    if (lastCheckEl) {
      lastCheckEl.textContent = integrationState.checkedAt
        ? fmtDate(integrationState.checkedAt, true)
        : (integrationState.checking ? 'Memeriksa…' : '-');
      if (integrationState.checkedAt) lastCheckEl.title = new Date(integrationState.checkedAt).toLocaleString('id-ID');
    }

    function moduleState(ready) {
      if (!online) return { tone: 'down', label: 'Terputus', conn: 'Perangkat offline' };
      if (integrationState.checking || integrationState.checkedAt === null) return { tone: 'checking', label: 'Memeriksa…', conn: 'Menguji koneksi…' };
      if (ready !== true) return { tone: 'down', label: 'Terputus', conn: 'Server tidak dapat dijangkau' };
      if (!supported) return { tone: 'inactive', label: 'Tidak Aktif', conn: 'Browser tidak mendukung BroadcastChannel' };
      return { tone: 'active', label: 'Aktif', conn: 'Kanal real-time & API aktif' };
    }

    function applyModuleStatus(prefix, status) {
      setIntegrationBadge('integration-status-' + prefix, status.tone, status.label);
      const conn = $('integration-conn-' + prefix);
      if (conn) conn.textContent = status.conn;
    }

    applyModuleStatus('kasir', moduleState(integrationState.authOk === true));
    applyModuleStatus('gudang', moduleState(integrationState.catalogOk === true));
    applyModuleStatus('sync', moduleState(integrationState.authOk === true && integrationState.catalogOk === true));

    const kasirSync = formatSync(settings.lastKasirSync);
    const gudangSync = formatSync(settings.lastGudangSync);
    [['integration-sync-kasir', kasirSync], ['integration-sync-gudang', gudangSync], ['integration-sync-all', lastSyncLabel]].forEach(([id, label]) => {
      const el = $(id);
      if (el) { el.textContent = label; el.title = label; }
    });

    const q = readQueueState();
    const queueEl = $('integration-queue-info');
    if (queueEl) {
      queueEl.textContent = `${q.pending} transaksi · ${q.snapshotAt ? 'snapshot tersedia' : 'tanpa snapshot'}`;
      queueEl.title = q.snapshotAt ? 'Snapshot katalog terakhir: ' + fmtDate(q.snapshotAt, true) : 'Belum ada snapshot katalog dari Gudang';
    }
  }

  function renderEventLog(db) {
    const box = $('event-log');
    if (!box) return;
    const rows = (db.liveLog || []).slice(0, 40);
    const sourceTone = (source) => (source === 'Kasir' ? 'is-kasir' : source === 'Gudang' ? 'is-gudang' : 'is-sistem');
    box.innerHTML = rows.length ? rows.map((l) => `
      <div class="settings-log-row">
        <span class="settings-log-source ${sourceTone(l.source)}">${esc(l.source)}</span>
        <span class="settings-log-message">${esc(l.message)}</span>
        <span class="settings-log-time">${esc(fmtDate(l.ts, true))}</span>
      </div>`).join('') : '<p class="text-[11.5px] text-slate-400">Belum ada aktivitas.</p>';
  }

  async function checkIntegrationStatus(options = {}) {
    if (integrationState.checking) return integrationState.pendingCheck;
    integrationState.checking = true;
    integrationState.online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    const checkBtn = $('integration-check-btn');
    if (checkBtn) { checkBtn.disabled = true; checkBtn.classList.add('opacity-60'); }
    renderIntegrationStatus(D.get());
    integrationState.pendingCheck = (async () => {
      try {
        if (!integrationState.online) {
          integrationState.authOk = false;
          integrationState.catalogOk = false;
        } else {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 6000);
          try {
            const [authRes, catalogRes] = await Promise.allSettled([
              fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store', signal: controller.signal }),
              fetch('/api/catalog', { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
            ]);
            integrationState.authOk = authRes.status === 'fulfilled' && authRes.value.ok;
            integrationState.catalogOk = catalogRes.status === 'fulfilled' && catalogRes.value.ok;
          } finally {
            clearTimeout(timer);
          }
        }
      } catch (e) {
        integrationState.authOk = false;
        integrationState.catalogOk = false;
      } finally {
        integrationState.checking = false;
        integrationState.pendingCheck = null;
        integrationState.checkedAt = new Date().toISOString();
        if (checkBtn) { checkBtn.disabled = false; checkBtn.classList.remove('opacity-60'); }
        renderIntegrationStatus(D.get());
      }
    })();
    await integrationState.pendingCheck;
    if (options && options.manual) {
      const db = D.get();
      D.log('Sistem', integrationState.authOk && integrationState.catalogOk
        ? 'Pemeriksaan koneksi selesai - semua layanan terhubung.'
        : 'Pemeriksaan koneksi selesai - ada layanan yang tidak terjangkau.');
      D.save();
      renderEventLog(db);
    }
  }

  async function reconnectModule(module) {
    const labels = { kasir: 'Kasir (POS)', gudang: 'Gudang (WMS)' };
    const label = labels[module] || module;
    const btn = document.querySelector(`[data-reconnect-module="${module}"]`);
    if (btn) { btn.disabled = true; btn.classList.add('opacity-60'); }
    try {
      const channelOk = D.connectRealtime();
      await checkIntegrationStatus();
      const moduleOk = integrationState.online && channelOk && (module === 'gudang' ? integrationState.catalogOk : integrationState.authOk);
      const db = D.get();
      D.log('Sistem', moduleOk
        ? `Koneksi ulang modul ${label} berhasil.`
        : `Koneksi ulang modul ${label} gagal - periksa jaringan atau server.`);
      D.save();
      render();
    } finally {
      const currentBtn = document.querySelector(`[data-reconnect-module="${module}"]`);
      if (currentBtn) { currentBtn.disabled = false; currentBtn.classList.remove('opacity-60'); }
      if (window.lucide) window.lucide.createIcons();
    }
  }

  async function syncNow() {
    const btn = $('integration-sync-btn');
    const original = btn ? btn.innerHTML : '';
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin"></i> Menyinkronkan…';
      if (window.lucide) window.lucide.createIcons();
    }
    try {
      D.syncExternalSources();
      const db = D.get();
      db.settings.lastSyncAt = new Date().toISOString();
      D.log('Sistem', 'Sinkronisasi data manual dijalankan.');
      D.save();
      await checkIntegrationStatus();
      render();
      if (btn) {
        btn.innerHTML = '<i data-lucide="circle-check" class="w-3.5 h-3.5"></i> Sinkronisasi Selesai';
        if (window.lucide) window.lucide.createIcons();
        setTimeout(() => {
          btn.disabled = false;
          btn.innerHTML = original;
          if (window.lucide) window.lucide.createIcons();
        }, 1800);
      }
    } catch (e) {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = original;
        if (window.lucide) window.lucide.createIcons();
      }
      setAiTestResult('err', 'Sinkronisasi gagal: ' + (e.message || 'kesalahan tidak diketahui'));
    }
  }

  function applyNetworkStatusChange() {
    integrationState.online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    const db = D.get();
    D.log('Sistem', integrationState.online ? 'Koneksi jaringan kembali online.' : 'Koneksi jaringan terputus.');
    D.save();
    renderIntegrationStatus(db);
    renderEventLog(db);
    if (integrationState.online) checkIntegrationStatus();
  }

  function renderSettings(db) {
    const storeInput = $('set-store');
    if (storeInput) storeInput.value = db.settings.storeName || '';
    const provider = db.settings.aiProvider || 'local';
    const providerSelect = $('set-ai-provider');
    if (providerSelect) providerSelect.value = provider;
    const endpointInput = $('set-ai-endpoint');
    if (endpointInput) endpointInput.value = db.settings.aiEndpoint || '';
    const modelInput = $('set-ai-model');
    if (modelInput) modelInput.value = db.settings.aiModel || '';
    const keyInput = $('set-ai-key');
    if (keyInput) keyInput.value = db.settings.aiKey || '';
    applyAiProviderUI(provider);

    const info = $('set-data-info');
    if (info) {
      const tile = (label, value) => `
        <div class="settings-stat">
          <p class="settings-stat-label">${label}</p>
          <p class="settings-stat-value">${esc(value)}</p>
        </div>`;
      info.innerHTML = tile('Transaksi', db.sales.length.toLocaleString('id-ID'))
        + tile('Produk', db.products.length.toLocaleString('id-ID'))
        + tile('Dibuat', fmtDate(db.createdAt));
    }

    const modeBadge = $('ai-mode-badge');
    if (modeBadge) {
      modeBadge.innerHTML = provider === 'local'
        ? '<i data-lucide="cpu" class="w-3 h-3"></i> Analitik Lokal (offline)'
        : `<i data-lucide="bot" class="w-3 h-3"></i> ${provider === 'ollama' ? 'Ollama lokal' : 'Cloud AI'} · ${esc(db.settings.aiModel || '-')}`;
    }

    renderIntegrationStatus(db);
    renderEventLog(db);

    if (state.view === 'pengaturan' && integrationState.checkedAt === null && !integrationState.checking) {
      checkIntegrationStatus();
    }
  }

  async function testAiConnection() {
    const providerSelect = $('set-ai-provider');
    const provider = providerSelect ? providerSelect.value : 'local';
    const endpoint = $('set-ai-endpoint') ? $('set-ai-endpoint').value.trim() : '';
    const model = $('set-ai-model') ? $('set-ai-model').value.trim() : '';
    const key = $('set-ai-key') ? $('set-ai-key').value.trim() : '';
    const btn = $('btn-test-ai');
    const original = btn ? btn.innerHTML : '';
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i> Menguji…';
      if (window.lucide) window.lucide.createIcons();
    }
    setAiTestResult('loading', 'Menguji koneksi…');
    try {
      if (provider === 'local') {
        const range = state.range || computeRange();
        AI.buildContext(range);
        setAiTestResult('ok', 'Mode Analitik Lokal siap digunakan - berjalan offline tanpa API key.');
        return;
      }
      if (!endpoint) throw new Error('Endpoint API belum diisi.');
      if (!model) throw new Error('Model AI belum diisi.');
      if (provider === 'openai' && !key) throw new Error('API key belum diisi.');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      try {
        if (provider === 'ollama') {
          const base = endpoint.replace(/\/+$/, '').replace(/\/api\/chat$/, '');
          const res = await fetch(base + '/api/tags', { signal: controller.signal });
          if (!res.ok) throw new Error('Server Ollama merespons dengan status ' + res.status + '.');
          const data = await res.json().catch(() => ({}));
          const models = Array.isArray(data.models) ? data.models.map((m) => m.name || m.model).filter(Boolean) : [];
          if (models.length && !models.some((n) => n === model || String(n).startsWith(model + ':'))) {
            setAiTestResult('warn', `Server Ollama terhubung, tetapi model "${model}" tidak ditemukan. Model tersedia: ${models.slice(0, 4).join(', ')}`);
            return;
          }
          setAiTestResult('ok', `Server Ollama terhubung · model ${model} siap digunakan.`);
        } else {
          const res = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
            body: JSON.stringify({ model, temperature: 0, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }),
            signal: controller.signal
          });
          if (!res.ok) {
            const body = await res.text().catch(() => '');
            let detail = body;
            try {
              const parsed = JSON.parse(body);
              detail = (parsed.error && (parsed.error.message || parsed.error)) || parsed.message || body;
            } catch (e) { detail = body; }
            throw new Error('API merespons ' + res.status + (detail ? ' - ' + String(detail).slice(0, 160) : ''));
          }
          setAiTestResult('ok', `Koneksi berhasil · model ${model} dapat digunakan.`);
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      const message = err && err.name === 'AbortError' ? 'Waktu koneksi habis (12 detik).' : (err.message || 'Koneksi gagal.');
      setAiTestResult('err', 'Tes koneksi gagal: ' + message);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = original;
        if (window.lucide) window.lucide.createIcons();
      }
    }
  }

  function saveStoreIdentity() {
    const db = D.get();
    const input = $('set-store');
    const name = input ? input.value.trim() : '';
    db.settings.storeName = name || 'Toko Saprotan & Hasil Tani Sejahtera';
    D.save();
    render();
    flashNote('store-saved', 'Identitas toko tersimpan');
    if (window.lucide) window.lucide.createIcons();
  }

  function saveSettings() {
    const db = D.get();
    const providerSelect = $('set-ai-provider');
    const endpointInput = $('set-ai-endpoint');
    const modelInput = $('set-ai-model');
    const keyInput = $('set-ai-key');
    db.settings.aiProvider = providerSelect ? providerSelect.value : 'local';
    db.settings.aiEndpoint = endpointInput ? endpointInput.value.trim() : '';
    db.settings.aiModel = modelInput ? modelInput.value.trim() : '';
    db.settings.aiKey = keyInput ? keyInput.value.trim() : '';
    D.save();
    render();
    flashNote('settings-saved', 'Konfigurasi tersimpan');
    if (window.lucide) window.lucide.createIcons();
  }

  function resetData() {
    if (!confirm('Reset seluruh data ERP? Data demo akan dibuat ulang dan transaksi tersimpan akan dihapus.')) return;
    D.reset();
    state.ai = null;
    integrationState.checkedAt = null;
    integrationState.authOk = null;
    integrationState.catalogOk = null;
    setAiTestResult('ok', 'Data demo berhasil direset.');
    render();
    if (state.view === 'pengaturan') checkIntegrationStatus();
    if (window.lucide) window.lucide.createIcons();
  }

  /* ---------------- AI ---------------- */
  async function runAI(question) {
    const btn = $('btn-run-ai');
    const original = btn.innerHTML;
    btn.innerHTML = '<i data-lucide="loader-2" class="w-4 h-4 animate-spin"></i> Menganalisis…';
    btn.disabled = true;
    if (window.lucide) window.lucide.createIcons();

    $('ai-error').classList.add('hidden');
    $('ai-insight-grid').innerHTML = '<div class="card p-4 skeleton h-32"></div><div class="card p-4 skeleton h-32"></div><div class="card p-4 skeleton h-32"></div><div class="card p-4 skeleton h-32"></div>';

    try {
      const result = await AI.analyze(state.range, question);
      state.ai = result;
      renderAI(result);
      if (result.answerHtml) {
        $('ai-answer-wrap').classList.remove('hidden');
        $('ai-answer').innerHTML = result.answerHtml;
        $('ai-answer-meta').textContent = '· ' + (result.mode === 'ollama' ? 'Ollama' : 'Cloud AI') + ' · ' + new Date().toLocaleTimeString('id-ID');
      }
      if (result.error) {
        const box = $('ai-error');
        box.classList.remove('hidden');
        box.innerHTML = `<b>AI cloud gagal:</b> ${result.error}<br>Hasil di bawah dihasilkan oleh mesin analitik lokal.`;
      }
      if (result.mode !== 'local') {
        $('ai-mode-badge').innerHTML = `<i data-lucide="bot" class="w-3 h-3"></i> ${result.mode === 'ollama' ? 'Ollama lokal' : 'Cloud AI'} aktif`;
      }
    } catch (err) {
      $('ai-error').classList.remove('hidden');
      $('ai-error').textContent = 'Gagal menjalankan analisis: ' + err.message;
    } finally {
      btn.innerHTML = original;
      btn.disabled = false;
      if (window.lucide) window.lucide.createIcons();
    }
  }

  const TONE = {
    good: 'border-l-emerald-500 bg-emerald-50/50',
    bad: 'border-l-rose-500 bg-rose-50/40',
    warn: 'border-l-amber-500 bg-amber-50/40',
    info: 'border-l-agri-500 bg-white'
  };
  const TONE_ICON = { good: 'text-emerald-600', bad: 'text-rose-600', warn: 'text-amber-600', info: 'text-agri-700' };

  function renderAI(result) {
    const grid = $('ai-insight-grid');
    grid.innerHTML = result.insights.map((i) => `
      <div class="card p-4 border-l-4 ${TONE[i.tone] || TONE.info}">
        <div class="flex items-start gap-3">
          <div class="w-9 h-9 rounded-xl bg-white border border-slate-200 flex items-center justify-center flex-shrink-0 ${TONE_ICON[i.tone] || TONE_ICON.info}">
            <i data-lucide="${i.icon}" class="w-4 h-4"></i>
          </div>
          <div class="min-w-0">
            <h4 class="font-bold text-[13px] text-agri-950">${i.title}</h4>
            <p class="text-[11.5px] text-slate-600 mt-1 leading-relaxed">${i.text}</p>
            <p class="text-[11px] text-agri-800 bg-agri-50 border border-agri-100 rounded-lg px-2.5 py-1.5 mt-2"><b>Aksi:</b> ${i.action}</p>
          </div>
        </div>
      </div>`).join('');

    $('ai-plan-grid').innerHTML = result.plans.map((p) => `
      <div class="rounded-xl border border-slate-200 p-3.5 bg-gradient-to-br from-white to-agri-50/40">
        <div class="flex items-center justify-between mb-2">
          <span class="badge bg-agri-700 text-white">${p.horizon}</span>
          <i data-lucide="flag" class="w-3.5 h-3.5 text-agri-600"></i>
        </div>
        <h4 class="font-bold text-[12.5px] text-agri-950 leading-snug">${p.title}</h4>
        <ul class="mt-2 space-y-1">
          ${p.steps.map((s) => `<li class="text-[11.5px] text-slate-600 flex gap-1.5"><span class="text-agri-500 mt-0.5">•</span><span>${s}</span></li>`).join('')}
        </ul>
        <p class="text-[10.5px] text-agri-800 mt-2 bg-white border border-agri-100 rounded-lg px-2 py-1.5"><b>Dampak:</b> ${p.impact}</p>
      </div>`).join('');

    if (window.lucide) window.lucide.createIcons();
  }

  function askAI() {
    const q = $('ai-question').value.trim();
    if (!q) { $('ai-question').focus(); return; }
    runAI(q);
    $('ai-answer-wrap').classList.remove('hidden');
    $('ai-answer').innerHTML = '<span class="text-slate-500">Menyusun jawaban…</span>';
    $('ai-answer-meta').textContent = '· memproses';
  }

  /* ---------------- Akun & karyawan (backend) ---------------- */
  function employeeMsg(id, message) {
    const box = $(id);
    if (!box) return;
    box.textContent = message || '';
    box.classList.toggle('hidden', !message);
  }

  async function loadSession() {
    if (!EMP) return;
    try {
      const res = await EMP.me();
      state.user = res.user;
      const initial = (res.user.name || '?').trim().charAt(0).toUpperCase();
      const sidebarAvatar = $('sidebar-avatar');
      if (sidebarAvatar) sidebarAvatar.textContent = initial;
      const sidebarName = $('sidebar-user-name');
      if (sidebarName) sidebarName.textContent = res.user.name || 'Pengguna';
      const sidebarRole = $('sidebar-user-role');
      if (sidebarRole) sidebarRole.textContent = res.user.role_label || res.user.role || 'Akun';
      const sidebarEmail = $('sidebar-user-email');
      if (sidebarEmail) sidebarEmail.textContent = res.user.email || '';
      const welcomeName = $('welcome-name');
      if (welcomeName) welcomeName.textContent = (res.user.name || 'Pengguna').split(' ')[0];
      const nav = $('nav-karyawan');
      if (nav) nav.classList.toggle('hidden', res.user.role !== 'owner');
      const analyticsNav = $('nav-analitik-ecommerce');
      if (analyticsNav) analyticsNav.classList.toggle('hidden', res.user.role !== 'owner');
      $('logoutBtn').onclick = async () => {
        try { await EMP.logout(); } catch (e) { /* tetap keluar secara lokal */ }
        location.replace('/login/');
      };
    } catch (e) {
      location.replace('/login/?next=' + encodeURIComponent(location.pathname + location.search));
    }
  }

  function resetEmployeeForm() {
    state.editingEmployee = null;
    const form = $('employeeForm');
    if (!form) return;
    form.reset();
    $('empPassword').required = true;
    $('empPasswordHint').textContent = '(min. 8 karakter)';
    $('empSubmit').textContent = 'Simpan Karyawan';
    employeeMsg('employeeError', '');
    employeeMsg('employeeOk', '');
  }

  async function renderEmployees() {
    if (state.view !== 'karyawan' || !EMP) return;
    const tbody = $('employeeTable');
    if (!tbody) return;
    try {
      const res = await EMP.list();
      state.employees = res.employees || [];
      tbody.innerHTML = state.employees.length ? state.employees.map((u) => `
        <tr>
          <td class="px-3 py-2 font-semibold text-slate-700">${esc(u.name)}</td>
          <td class="px-3 py-2 text-slate-600">${esc(u.email)}</td>
          <td class="px-3 py-2"><span class="badge ${u.role === 'cashier' ? 'bg-amber-50 text-amber-700 border border-amber-200' : 'bg-blue-50 text-blue-700 border border-blue-200'}">${esc(u.role_label || u.role)}</span></td>
          <td class="px-3 py-2"><span class="badge ${u.active ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-rose-50 text-rose-700 border border-rose-200'}">${u.active ? 'Aktif' : 'Nonaktif'}</span></td>
          <td class="px-3 py-2 text-slate-500">${esc(fmtDate(u.created_at))}</td>
          <td class="px-3 py-2">
            <div class="flex items-center gap-1">
              <button data-emp-edit="${esc(u.id)}" class="p-1.5 rounded-lg hover:bg-slate-100" title="Edit"><i data-lucide="pencil" class="w-3.5 h-3.5"></i></button>
              <button data-emp-toggle="${esc(u.id)}" class="p-1.5 rounded-lg hover:bg-slate-100" title="${u.active ? 'Nonaktifkan' : 'Aktifkan'}"><i data-lucide="${u.active ? 'user-x' : 'user-check'}" class="w-3.5 h-3.5"></i></button>
              <button data-emp-delete="${esc(u.id)}" class="p-1.5 rounded-lg hover:bg-rose-50 text-rose-600" title="Hapus"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i></button>
            </div>
          </td>
        </tr>`).join('') : '<tr><td colspan="6" class="text-center text-slate-400 py-6">Belum ada karyawan.</td></tr>';
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="6" class="text-center text-rose-500 py-6">${esc(err.message)}</td></tr>`;
    }
    await renderEmployeeActivity();
    if (window.lucide) window.lucide.createIcons();
  }

  async function renderEmployeeActivity() {
    const box = $('employeeActivity');
    if (!box || !EMP) return;
    try {
      const res = await EMP.activity();
      const rows = res.activity || [];
      box.innerHTML = rows.length ? rows.slice(0, 12).map((a) => `
        <div class="flex items-start gap-2 border-b border-slate-100 pb-1.5">
          <span class="font-mono text-[10px] text-slate-400 w-28 flex-shrink-0">${esc(fmtDate(a.created_at, true))}</span>
          <span class="font-bold text-slate-600">${esc(a.actor_name || 'Sistem')}</span>
          <span class="text-slate-500">${esc(String(a.action || '').replace(/_/g, ' ').toLowerCase())} - ${esc(a.detail || '-')}</span>
        </div>`).join('') : '<p>Belum ada aktivitas akun.</p>';
    } catch (e) {
      box.textContent = e.message;
    }
  }

  function bindEmployeeControls() {
    if (!EMP || !$('employeeForm')) return;
    $('employeeForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      employeeMsg('employeeError', '');
      employeeMsg('employeeOk', '');
      const payload = {
        name: $('empName').value.trim(),
        email: $('empEmail').value.trim(),
        password: $('empPassword').value,
        role: $('empRole').value
      };
      try {
        if (state.editingEmployee) {
          await EMP.update(state.editingEmployee, payload);
          employeeMsg('employeeOk', 'Akun karyawan berhasil diperbarui.');
        } else {
          await EMP.create(payload);
          employeeMsg('employeeOk', 'Akun karyawan berhasil dibuat.');
        }
        resetEmployeeForm();
        await renderEmployees();
      } catch (err) {
        employeeMsg('employeeError', err.message);
      }
    });

    $('empCancel').onclick = resetEmployeeForm;
    $('empReload').onclick = () => renderEmployees();

    document.body.addEventListener('click', async (e) => {
      const edit = e.target.closest('[data-emp-edit]');
      const toggle = e.target.closest('[data-emp-toggle]');
      const del = e.target.closest('[data-emp-delete]');
      if (!edit && !toggle && !del) return;
      e.preventDefault();
      employeeMsg('employeeError', '');
      employeeMsg('employeeOk', '');

      if (edit) {
        const user = state.employees.find((u) => u.id === edit.dataset.empEdit);
        if (!user) return;
        state.editingEmployee = user.id;
        $('empName').value = user.name;
        $('empEmail').value = user.email;
        $('empRole').value = user.role;
        $('empPassword').value = '';
        $('empPassword').required = false;
        $('empPasswordHint').textContent = '(kosongkan jika tidak diubah)';
        $('empSubmit').textContent = 'Perbarui Karyawan';
        $('empName').focus();
        return;
      }

      const id = toggle ? toggle.dataset.empToggle : del.dataset.empDelete;
      try {
        if (toggle) {
          const user = state.employees.find((u) => u.id === id);
          await EMP.update(id, { active: !user.active });
          employeeMsg('employeeOk', 'Status karyawan diperbarui.');
        } else {
          if (!confirm('Hapus akun karyawan ini? Tindakan ini tidak dapat dibatalkan.')) return;
          await EMP.remove(id);
          employeeMsg('employeeOk', 'Akun karyawan dihapus.');
        }
        await renderEmployees();
      } catch (err) {
        employeeMsg('employeeError', err.message);
      }
    });
  }

  /* ---------------- Ekspor ---------------- */
  function exportCSV() {
    const range = state.range;
    let rows;
    let name;
    if (state.view === 'stok') {
      rows = [['SKU', 'Produk', 'Kategori', 'Stok Gudang', 'Stok Rak', 'Terjual 30h', 'Cover (hari)', 'Status', 'Nilai Inventori']]
        .concat(D.stockStatus().map((p) => [p.sku, p.name, p.category, p.warehouseStock, p.shelfCurrent, p.qty30, p.cover ? Math.round(p.cover) : '', p.status, p.inventoryValue]));
      name = 'stok-inventori';
    } else if (state.view === 'karyawan') {
      rows = [['Nama', 'Email', 'Role', 'Status', 'Dibuat']]
        .concat(state.employees.map((u) => [u.name, u.email, u.role_label || u.role, u.active ? 'Aktif' : 'Nonaktif', fmtDate(u.created_at)]));
      name = 'karyawan';
    } else if (state.view === 'keuangan') {
      rows = [['Bulan', 'Pendapatan', 'HPP', 'Laba Kotor', 'Biaya Bayar', 'Opex', 'Laba Bersih']]
        .concat(D.monthlyFinancials().map((m) => [m.label, m.revenue, m.hpp, m.gross, m.fees, m.opex, m.net]));
      name = 'laporan-keuangan';
    } else if (state.view === 'penjualan' || state.view === 'dashboard') {
      rows = [['Invoice', 'Tanggal', 'Kasir', 'Metode', 'Item', 'Subtotal', 'Diskon', 'PPN', 'Total', 'HPP', 'Laba Kotor']]
        .concat(D.salesIn(range).map((s) => [
          s.invoice, new Date(s.ts).toLocaleString('id-ID'), s.cashier, s.paymentLabel,
          s.items.reduce((a, i) => a + i.qty, 0), s.subtotal, s.discount, s.tax, s.total, s.hpp,
          s.subtotal - s.discount - s.hpp
        ]));
      name = 'penjualan';
    } else {
      const ctx = AI.buildContext(range);
      rows = [['Insight', 'Detail'], ...ctx.tops.map((t) => ['Produk terlaris: ' + t.name, `${t.qty} unit · ${money(t.revenue)}`])];
      name = 'insight';
    }

    const csv = rows.map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(';')).join('\r\n');
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `agrierp-${name}-${D.dateKey(new Date())}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  }

  /* ---------------- Event ---------------- */
  /* ---------------- Filter periode ---------------- */
  const HEADER_CONTEXT_IDS = ['filter-toggle', 'filter-bar', 'period-status', 'export-csv-btn'];
  const headerContextNodes = [];
  let headerContextReady = false;

  function syncHeaderContext(view) {
    if (!headerContextReady) {
      headerContextReady = true;
      HEADER_CONTEXT_IDS.forEach((id) => {
        const node = $(id);
        if (!node || !node.parentNode) return;
        const placeholder = document.createComment('erp-header:' + id);
        node.parentNode.insertBefore(placeholder, node);
        headerContextNodes.push({ node, placeholder });
      });
    }
    const hiddenOnSettings = view === 'pengaturan';
    headerContextNodes.forEach(({ node, placeholder }) => {
      if (hiddenOnSettings) {
        if (node.parentNode) node.remove();
      } else if (!node.parentNode && placeholder.parentNode) {
        placeholder.parentNode.insertBefore(node, placeholder.nextSibling);
      }
    });
  }

  function setFilterActive(activeEl) {
    document.querySelectorAll('#preset-group [data-preset]').forEach((el) => {
      const active = el === activeEl;
      el.classList.toggle('active', active);
      el.setAttribute('aria-pressed', String(active));
    });
  }

  function toDDMMYY(dateKey) {
    const m = String(dateKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return '';
    return `${m[3]}/${m[2]}/${String(m[1]).slice(-2)}`;
  }

  function parseDDMMYY(str) {
    const m = String(str || '').trim().match(/^(\d{2})\/(\d{2})\/(\d{2})$/);
    if (!m) return '';
    const dd = Number(m[1]), mm = Number(m[2]), yy = Number(m[3]);
    const yyyy = 2000 + yy;
    if (yyyy < 2025) return '';
    const d = new Date(yyyy, mm - 1, dd);
    if (d.getFullYear() !== yyyy || d.getMonth() !== mm - 1 || d.getDate() !== dd) return '';
    return D.dateKey(d);
  }

  function syncSpecificDateUI(dateKey) {
    const picker = $('specific-date-picker');
    const display = $('specific-date-display');
    if (picker) picker.value = dateKey || '';
    if (display) display.value = toDDMMYY(dateKey || '');
  }

  function showCustomBar(show) {
    const bar = $('custom-range-bar');
    if (bar) bar.classList.toggle('hidden', !show);
  }

  function applySpecificDate(value, openPicker = false) {
    if (!parseLocalDate(value) || value < '2025-01-01') return;
    state.specificDate = value;
    state.preset = 'custom';
    state.rangeOverride = null;
    state.drill = null;
    state.granularity = 'auto';
    const granSelect = $('granularity');
    if (granSelect) granSelect.value = 'auto';
    setFilterActive(document.querySelector('#preset-group [data-preset="custom"]'));
    showCustomBar(true);
    syncSpecificDateUI(value);
    syncRoute(true);
    render();
    if (openPicker) {
      const picker = $('specific-date-picker');
      if (picker && typeof picker.showPicker === 'function') {
        try { picker.showPicker(); } catch (_) {}
      }
    }
  }

  function applyFilterVisibility(hidden) {
    state.filterHidden = Boolean(hidden);
    const bar = $('filter-bar');
    const button = $('filter-toggle');
    const label = $('filter-toggle-label');
    if (bar) bar.classList.toggle('is-collapsed', state.filterHidden);
    if (button) button.setAttribute('aria-expanded', String(!state.filterHidden));
    if (label) label.textContent = state.filterHidden ? 'Tampilkan filter' : 'Sembunyikan filter';
  }

  function getDashboardScrollTop() {
    const content = document.querySelector('.tm-content');
    if (content) {
      const overflowY = window.getComputedStyle(content).overflowY;
      const contentIsScroller = (overflowY === 'auto' || overflowY === 'scroll') &&
        content.scrollHeight > content.clientHeight;
      if (contentIsScroller) return Math.max(0, content.scrollTop || 0);
    }
    return Math.max(0, window.scrollY || document.documentElement.scrollTop || 0);
  }

  function bindDashboardFilterAutoReveal() {
    let previousY = getDashboardScrollTop();
    let upwardDistance = 0;
    let scrollFrame = 0;
    const contentScroller = document.querySelector('.tm-content');
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

    // Pada desktop, .tm-content adalah scroll container. Pada layar kecil,
    // halaman memakai window/document sebagai scroll container.
    const onScroll = () => {
      if (scrollFrame) return;
      scrollFrame = window.requestAnimationFrame(() => {
        scrollFrame = 0;
        const currentY = getDashboardScrollTop();

        if (currentY <= 20) {
          state.manualOverride = null;
          upwardDistance = 0;
          applyFilterVisibility(false);
          previousY = currentY;
          return;
        }

        if (state.view !== 'dashboard') {
          previousY = currentY;
          upwardDistance = 0;
          return;
        }

        const delta = currentY - previousY;
        if (state.manualOverride !== null) {
          // Pilihan manual dipertahankan sampai pengguna kembali ke paling atas.
          previousY = currentY;
          upwardDistance = 0;
          return;
        }

        if (delta > 0) {
          upwardDistance = 0;
          if (currentY > 100) applyFilterVisibility(true);
        } else if (delta < 0) {
          upwardDistance += Math.abs(delta);
          if (upwardDistance >= 8) {
            applyFilterVisibility(false);
            upwardDistance = 0;
          }
        }
        previousY = currentY;
      });
    };

    const syncMotionPreference = (event) => {
      document.documentElement.classList.toggle('reduce-filter-motion', event.matches);
    };
    const cleanup = () => {
      if (scrollFrame) window.cancelAnimationFrame(scrollFrame);
      window.removeEventListener('scroll', onScroll);
      contentScroller?.removeEventListener('scroll', onScroll);
      window.removeEventListener('pagehide', cleanup);
      window.removeEventListener('resize', onScroll);
      reducedMotion.removeEventListener?.('change', syncMotionPreference);
    };

    // Dengarkan keduanya agar perubahan breakpoint/responsive tetap terlayani.
    window.addEventListener('scroll', onScroll, { passive: true });
    contentScroller?.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    window.addEventListener('pagehide', cleanup, { once: true });
    syncMotionPreference(reducedMotion);
    reducedMotion.addEventListener?.('change', syncMotionPreference);

    if (previousY > 100 && state.view === 'dashboard') applyFilterVisibility(true);
  }
  function bindControls() {
    const presetButtons = [...document.querySelectorAll('#preset-group [data-preset]')];
    const customButton = document.querySelector('#preset-group [data-preset="custom"]');

    const applyFilter = (preset, activeEl) => {
      state.preset = preset;
      state.specificDate = null;
      state.rangeOverride = null;
      state.drill = null;
      state.granularity = 'auto';
      const granSelect = $('granularity');
      if (granSelect) granSelect.value = 'auto';
      setFilterActive(activeEl);
      showCustomBar(false);
      syncRoute(true);
      render();
    };

    presetButtons.forEach((button) => {
      button.addEventListener('click', () => {
        const preset = button.dataset.preset;
        if (preset === 'custom') {
          const dateKey = state.specificDate || D.dateKey(new Date());
          applySpecificDate(dateKey, true);
          return;
        }
        applyFilter(preset, button);
      });
    });

    const specificPicker = $('specific-date-picker');
    const specificDisplay = $('specific-date-display');
    if (specificPicker) {
      specificPicker.min = '2025-01-01';
      specificPicker.removeAttribute('max');
      specificPicker.addEventListener('change', (e) => {
        const value = String(e.target.value || '');
        if (!value || value < '2025-01-01') return;
        applySpecificDate(value);
      });
    }
    if (specificDisplay) {
      specificDisplay.addEventListener('click', () => {
        const picker = $('specific-date-picker');
        if (picker && typeof picker.showPicker === 'function') {
          try { picker.showPicker(); } catch (_) { picker.click(); }
        } else if (picker) {
          picker.click();
        }
      });
    }
    syncSpecificDateUI(state.specificDate || D.dateKey(new Date()));

    setFilterActive(document.querySelector(`#preset-group [data-preset="${state.preset}"]`) || document.querySelector('#preset-group [data-preset="month"]'));
    if (state.preset === 'custom') showCustomBar(true); else showCustomBar(false);

    state.manualOverride = null;
    applyFilterVisibility(false);
    $('filter-toggle')?.addEventListener('click', () => {
      // Di posisi paling atas filter wajib tetap terlihat.
      if (getDashboardScrollTop() <= 20) {
        state.manualOverride = null;
        applyFilterVisibility(false);
        return;
      }
      const nextHidden = !state.filterHidden;
      state.manualOverride = nextHidden;
      applyFilterVisibility(nextHidden);
    });
    bindDashboardFilterAutoReveal();

    $('granularity').addEventListener('change', (e) => {
      state.granularity = e.target.value;
      render();
    });

    const aiProviderSelect = $('set-ai-provider');
    if (aiProviderSelect) {
      aiProviderSelect.addEventListener('change', (e) => {
        applyAiProviderUI(e.target.value, { applyDefaults: true });
        const testBox = $('ai-test-result');
        if (testBox) testBox.classList.add('hidden');
      });
    }
    const toggleAiKey = $('toggle-ai-key');
    if (toggleAiKey) {
      toggleAiKey.addEventListener('click', () => {
        const keyInput = $('set-ai-key');
        if (!keyInput) return;
        const show = keyInput.type === 'password';
        keyInput.type = show ? 'text' : 'password';
        toggleAiKey.setAttribute('aria-label', show ? 'Sembunyikan API key' : 'Tampilkan API key');
        toggleAiKey.setAttribute('title', show ? 'Sembunyikan API key' : 'Tampilkan API key');
        toggleAiKey.innerHTML = `<i data-lucide="${show ? 'eye-off' : 'eye'}" class="w-4 h-4"></i>`;
        if (window.lucide) window.lucide.createIcons();
      });
    }
    const checkIntegrationBtn = $('integration-check-btn');
    if (checkIntegrationBtn) checkIntegrationBtn.addEventListener('click', () => checkIntegrationStatus({ manual: true }));
    const syncBtn = $('integration-sync-btn');
    if (syncBtn) syncBtn.addEventListener('click', syncNow);
    document.querySelectorAll('[data-reconnect-module]').forEach((btn) => {
      btn.addEventListener('click', () => reconnectModule(btn.dataset.reconnectModule));
    });
    window.addEventListener('online', applyNetworkStatusChange);
    window.addEventListener('offline', applyNetworkStatusChange);

    $('ai-question').addEventListener('keydown', (e) => { if (e.key === 'Enter') askAI(); });

    $('sales-search').addEventListener('input', () => {
      $('sales-search-clear').classList.toggle('hidden', !$('sales-search').value.trim());
      clearTimeout(state.transactionSearchTimer);
      state.transactionSearchTimer = setTimeout(() => renderSalesTable(1), 250);
    });
    $('sales-search').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { clearTimeout(state.transactionSearchTimer); renderSalesTable(1); }
    });
    $('sales-search-clear').addEventListener('click', () => {
      $('sales-search').value = '';
      $('sales-search').focus();
      $('sales-search-clear').classList.add('hidden');
      renderSalesTable(1);
    });
    ['transaction-date-from', 'transaction-date-to', 'transaction-status', 'transaction-payment', 'transaction-min', 'transaction-max']
      .forEach((id) => $(id).addEventListener('change', () => renderSalesTable(1)));
    ['transaction-min', 'transaction-max'].forEach((id) => $(id).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') renderSalesTable(1);
    }));
    $('transaction-filter-clear').addEventListener('click', () => {
      $('sales-search').value = '';
      ['transaction-date-from', 'transaction-date-to', 'transaction-status', 'transaction-payment', 'transaction-min', 'transaction-max']
        .forEach((id) => { $(id).value = ''; });
      $('sales-search-clear').classList.add('hidden');
      renderSalesTable(1);
    });
    $('transaction-prev').addEventListener('click', () => renderSalesTable(Math.max(1, state.transactionPage - 1)));
    $('transaction-next').addEventListener('click', () => renderSalesTable(Math.min(state.transactionPages, state.transactionPage + 1)));
    document.body.addEventListener('click', (e) => {
      const button = e.target.closest('[data-transaction-detail]');
      if (button) showTransactionDetail(button.dataset.transactionDetail);
      if (e.target === $('transaction-detail-dialog')) closeTransactionDetail();
    });

    bindEmployeeControls();
    if (window.AgriERPAnalytics) window.AgriERPAnalytics.init();

    window.addEventListener('erp:update', () => {
      $('sidebar-sync-time').textContent = 'Event masuk ' + new Date().toLocaleTimeString('id-ID');
      render();
    });
  }

  function refresh(manual) {
    D.load();
    render();
    if (manual) {
      const btn = document.querySelector('[onclick="App.refresh(true)"]');
      if (btn) {
        btn.classList.add('animate-spin');
        setTimeout(() => btn.classList.remove('animate-spin'), 600);
      }
    }
  }

  /* ---------------- Bootstrap ---------------- */
  async function init() {
    D.load();
    D.connectRealtime();
    bindNav();
    bindControls();
    await loadSession();
    restoreRoute();
    go(state.view, { skipRoute: true });
    setInterval(() => { $('footer-clock').textContent = new Date().toLocaleString('id-ID'); }, 30000);
    setInterval(() => {
      if (state.view === 'pengaturan' && !document.hidden) checkIntegrationStatus();
    }, 60000);
    if (window.lucide) window.lucide.createIcons();
  }

  window.App = { go, render, refresh, runAI, askAI, saveSettings, saveStoreIdentity, testAiConnection, resetData, reconnectModule, syncNow, checkIntegrationStatus, exportCSV, renderSalesTable, renderInventory, closeTransactionDetail, state };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();


