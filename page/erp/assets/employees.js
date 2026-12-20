/**
 * AgriERP — klien API akun & karyawan.
 * Semua data berasal dari backend Worker (/api/*), bukan localStorage.
 */
(function () {
  'use strict';

  async function request(path, options) {
    const opts = Object.assign({ credentials: 'same-origin' }, options || {});
    if (opts.body && typeof opts.body !== 'string') {
      opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
      opts.body = JSON.stringify(opts.body);
    }
    // Batasi waktu tunggu agar panel akun tidak terus menampilkan status memuat
    // jika endpoint sesi/API tidak merespons.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);
    if (!opts.signal) opts.signal = controller.signal;
    let res;
    try {
      res = await fetch(path, opts);
    } catch (error) {
      if (error && error.name === 'AbortError') {
        throw new Error('Server terlalu lama merespons. Periksa koneksi lalu coba lagi.');
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
    let data = {};
    try { data = await res.json(); } catch (e) { data = {}; }
    if (!res.ok) {
      const error = new Error(data.error || 'Permintaan gagal. Status ' + res.status);
      error.status = res.status;
      throw error;
    }
    return data;
  }

  window.AgriERPEmployees = {
    me: () => request('/api/auth/me'),
    list: () => request('/api/employees'),
    activity: () => request('/api/activity'),
    create: (payload) => request('/api/employees', { method: 'POST', body: payload }),
    update: (id, payload) => request('/api/employees/' + encodeURIComponent(id), { method: 'PATCH', body: payload }),
    remove: (id) => request('/api/employees/' + encodeURIComponent(id), { method: 'DELETE' }),
    logout: () => request('/api/auth/logout', { method: 'POST' })
  };
})();
