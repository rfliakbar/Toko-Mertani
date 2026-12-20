(function () {
  'use strict';

  var API = '/api/customer';
  var orders = [];
  var tickets = [];
  var activeTicketId = '';
  var categories = [
    'Pesanan belum diterima', 'Pesanan terlambat', 'Produk tidak sesuai',
    'Produk rusak atau kurang', 'Pembayaran bermasalah', 'Status pesanan tidak diperbarui',
    'Kendala pengembalian atau pembatalan pesanan', 'Kendala akun', 'Kendala lainnya'
  ];
  var statusLabels = {
    menunggu_ditinjau: 'Menunggu Ditinjau',
    sedang_diproses: 'Sedang Diproses',
    menunggu_informasi_pelanggan: 'Menunggu Informasi Pelanggan',
    selesai: 'Selesai',
    ditolak: 'Ditolak'
  };

  function $(id) { return document.getElementById(id); }
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function date(value) {
    var n = Number(value);
    return new Date(n || value).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
  }
  function money(value) { return 'Rp ' + Math.round(Number(value) || 0).toLocaleString('id-ID'); }
  async function api(path, options) {
    var opts = Object.assign({ credentials: 'same-origin', cache: 'no-store' }, options || {});
    if (opts.body && typeof opts.body !== 'string') {
      opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
      opts.body = JSON.stringify(opts.body);
    }
    var response = await fetch(path, opts);
    var data = {};
    try { data = await response.json(); } catch (_) {}
    if (!response.ok) throw new Error(data.error || 'Permintaan gagal. (' + response.status + ')');
    return data;
  }
  function notice(id, message, ok) {
    var el = $(id);
    if (!el) return;
    el.textContent = message;
    el.classList.remove('hide', 'alert-error', 'alert-info', 'alert-success');
    el.classList.add(ok ? 'alert-info' : 'alert-error');
  }
  function hideNotice(id) {
    var el = $(id);
    if (el) el.classList.add('hide');
  }
  function setBusy(button, busy, text) {
    if (!button) return;
    if (busy) {
      button.dataset.originalText = button.textContent;
      button.disabled = true;
      button.textContent = text || 'Memproses...';
    } else {
      button.disabled = false;
      button.textContent = button.dataset.originalText || text || 'Simpan';
    }
  }
  function renderProfile(user) {
    $('profileName').textContent = user.name || '-';
    $('profileEmail').textContent = user.email || '-';
    $('profilePhone').textContent = user.phone || '-';
    $('editName').value = user.name || '';
    $('editEmail').value = user.email || '';
    $('editPhone').value = user.phone || '';
  }
  function renderOrders() {
    var q = $('orderSearch').value.trim().toLowerCase();
    var filtered = orders.filter(function (o) { return !q || String(o.code || '').toLowerCase().includes(q); });
    $('orderList').innerHTML = !filtered.length ? '<div class="empty-state">Belum ada pesanan yang cocok.</div>' :
      filtered.map(function (o) {
        var status = esc(o.status || 'baru');
        var pay = esc(o.paymentStatus || o.payment_status || 'belum_dibayar');
        var created = o.createdAt || o.created_at;
        return '<article class="order-card"><div class="order-top"><div><span class="order-code">' + esc(o.code) +
          '</span><br><span class="hint">' + esc(date(created)) + '</span></div><span class="badge badge-green">' + status +
          '</span></div><div class="summary-row"><span>Pembayaran</span><strong>' + pay +
          '</strong></div><div class="summary-row"><span>Total</span><strong>' + money(o.total) +
          '</strong></div><div class="order-items">' + (o.items || []).map(function (i) {
            return esc(i.name) + ' × ' + esc(i.qty);
          }).join(' · ') + '</div></article>';
      }).join('');
    $('ticketOrder').innerHTML = '<option value="">Tidak terkait pesanan tertentu</option>' + orders.map(function (o) {
      return '<option value="' + esc(o.id || o.code) + '">' + esc(o.code) + ' — ' + money(o.total) + '</option>';
    }).join('');
  }
  function renderTickets() {
    $('ticketList').innerHTML = tickets.length ? tickets.map(function (t) {
      return '<button type="button" class="btn btn-ghost btn-block" data-ticket-id="' + esc(t.id) +
        '" style="display:flex;justify-content:space-between;align-items:center;gap:12px;text-align:left;height:auto;padding:12px;">' +
        '<span><strong>' + esc(t.code) + '</strong><br><small>' + esc(t.subject) + ' · ' + esc(date(t.created_at)) +
        '</small></span><span class="badge badge-green">' + esc(statusLabels[t.status] || t.status) + '</span></button>';
    }).join('') : '<div class="empty-state">Belum ada laporan bantuan.</div>';
  }
  async function loadTickets() {
    var data = await api(API + '/tickets');
    tickets = Array.isArray(data.tickets) ? data.tickets : [];
    renderTickets();
  }
  function renderTicketDetail(ticket) {
    var messages = Array.isArray(ticket.messages) ? ticket.messages : [];
    $('ticketDetailContent').innerHTML = '<div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;">' +
      '<strong>' + esc(ticket.code) + ' · ' + esc(ticket.subject) + '</strong><span class="badge badge-green">' +
      esc(statusLabels[ticket.status] || ticket.status) + '</span></div><p class="hint">' + esc(ticket.category) +
      (ticket.order_code ? ' · Pesanan ' + esc(ticket.order_code) : '') + '</p>' +
      '<p style="white-space:pre-wrap;">' + esc(ticket.description) + '</p>' +
      (ticket.rejection_reason ? '<p class="alert alert-error">Alasan: ' + esc(ticket.rejection_reason) + '</p>' : '') +
      (ticket.attachment_mime ? '<p><a target="_blank" rel="noopener" href="/api/customer/tickets/' + encodeURIComponent(ticket.id) + '/attachment">Lihat lampiran (' + esc(ticket.attachment_name) + ')</a></p>' : '') +
      '<div style="border-top:1px solid var(--line);padding-top:12px;margin-top:12px;"><strong>Riwayat komunikasi</strong>' +
      messages.map(function (m) {
        return '<div style="padding:10px 0;border-bottom:1px solid var(--line);"><small class="hint">' +
          esc(m.sender_name) + ' · ' + esc(date(m.created_at)) + (m.message_type === 'status' ? ' · Pembaruan status' : '') +
          '</small><p style="margin:5px 0 0;white-space:pre-wrap;">' + esc(m.message) + '</p></div>';
      }).join('') + '</div>';
    var closed = ticket.status === 'selesai' || ticket.status === 'ditolak';
    $('ticketReplyForm').classList.toggle('hide', closed);
    $('ticketDetail').classList.remove('hide');
  }
  async function openTicket(id) {
    var data = await api(API + '/tickets/' + encodeURIComponent(id));
    activeTicketId = id;
    renderTicketDetail(data.ticket);
  }
  function readAttachment(file) {
    return new Promise(function (resolve, reject) {
      if (!file) return resolve(null);
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 2 * 1024 * 1024) {
        return reject(new Error('Lampiran harus JPG, PNG, atau WebP maksimal 2 MB.'));
      }
      var reader = new FileReader();
      reader.onload = function () {
        var result = String(reader.result || '');
        resolve({ name: file.name, mimeType: file.type, dataBase64: result.split(',')[1] || '' });
      };
      reader.onerror = function () { reject(new Error('File lampiran tidak dapat dibaca.')); };
      reader.readAsDataURL(file);
    });
  }

  document.addEventListener('DOMContentLoaded', async function () {
    try {
      var data = await api(API + '/me');
      if (!data.user) {
        location.replace('/toko/login/?next=' + encodeURIComponent('/toko/akun/'));
        return;
      }
      renderProfile(data.user);
      var orderData = await api(API + '/orders');
      orders = Array.isArray(orderData.orders) ? orderData.orders : [];
      renderOrders();
      await loadTickets();
    } catch (error) {
      $('orderList').innerHTML = '<div class="alert alert-error">' + esc(error.message) + '</div>';
      if (/login|autentikasi/i.test(error.message)) location.replace('/toko/login/?next=' + encodeURIComponent('/toko/akun/'));
    }
  });

  $('orderSearch').addEventListener('input', renderOrders);

  $('editProfileBtn').addEventListener('click', function () {
    $('profileForm').classList.remove('hide');
    $('editProfileBtn').classList.add('hide');
  });
  $('cancelProfileBtn').addEventListener('click', function () {
    $('profileForm').classList.add('hide');
    $('editProfileBtn').classList.remove('hide');
    hideNotice('profileNotice');
  });
  $('profileForm').addEventListener('submit', async function (event) {
    event.preventDefault();
    hideNotice('profileNotice');
    var button = $('saveProfileBtn');
    setBusy(button, true, 'Menyimpan...');
    try {
      var data = await api(API + '/profile', {
        method: 'PATCH',
        body: { name: $('editName').value.trim(), email: $('editEmail').value.trim(), phone: $('editPhone').value.trim() }
      });
      renderProfile(data.user);
      $('profileForm').classList.add('hide');
      $('editProfileBtn').classList.remove('hide');
      notice('profileNotice', 'Profil berhasil diperbarui.', true);
    } catch (error) { notice('profileNotice', error.message, false); }
    finally { setBusy(button, false); }
  });

  $('togglePasswordForm').addEventListener('click', function () {
    $('passwordForm').classList.toggle('hide');
  });
  $('cancelPasswordBtn').addEventListener('click', function () {
    $('passwordForm').reset();
    $('passwordForm').classList.add('hide');
    hideNotice('passwordNotice');
  });
  document.querySelectorAll('[data-toggle-password]').forEach(function (button) {
    button.addEventListener('click', function () {
      var input = $(button.dataset.togglePassword);
      input.type = input.type === 'password' ? 'text' : 'password';
      button.textContent = input.type === 'password' ? 'Lihat' : 'Sembunyikan';
    });
  });
  $('passwordForm').addEventListener('submit', async function (event) {
    event.preventDefault();
    hideNotice('passwordNotice');
    var oldPassword = $('oldPassword').value;
    var newPassword = $('newPassword').value;
    if (newPassword !== $('confirmPassword').value) {
      notice('passwordNotice', 'Konfirmasi password baru tidak sama.', false);
      return;
    }
    var button = $('savePasswordBtn');
    setBusy(button, true, 'Menyimpan...');
    try {
      await api(API + '/password', { method: 'POST', body: { oldPassword: oldPassword, newPassword: newPassword } });
      $('passwordForm').reset();
      $('passwordForm').classList.add('hide');
      notice('passwordNotice', 'Password berhasil diperbarui. Sesi akun tetap aktif.', true);
    } catch (error) { notice('passwordNotice', error.message, false); }
    finally { setBusy(button, false); }
  });

  $('logoutBtn').addEventListener('click', async function () {
    if (!window.confirm('Yakin ingin keluar dari akun pelanggan?')) return;
    var button = $('logoutBtn');
    setBusy(button, true, 'Keluar...');
    try {
      await api(API + '/logout', { method: 'POST' });
      try { localStorage.removeItem('agrisuite_customer_session_v2'); } catch (_) {}
      location.replace('/toko/');
    } catch (error) {
      notice('profileNotice', 'Logout belum berhasil: ' + error.message, false);
      setBusy(button, false);
    }
  });

  $('ticketForm').addEventListener('submit', async function (event) {
    event.preventDefault();
    hideNotice('ticketNotice');
    var button = $('submitTicketBtn');
    setBusy(button, true, 'Mengirim...');
    try {
      var attachment = await readAttachment($('ticketAttachment').files[0]);
      var result = await api(API + '/tickets', {
        method: 'POST',
        body: {
          category: $('ticketCategory').value,
          orderId: $('ticketOrder').value,
          subject: $('ticketSubject').value.trim(),
          description: $('ticketDescription').value.trim(),
          attachment: attachment
        }
      });
      $('ticketForm').reset();
      notice('ticketNotice', 'Laporan berhasil dikirim. Nomor laporan: ' + result.ticket.code, true);
      await loadTickets();
      await openTicket(result.ticket.id);
    } catch (error) { notice('ticketNotice', error.message, false); }
    finally { setBusy(button, false); }
  });

  $('ticketList').addEventListener('click', async function (event) {
    var button = event.target.closest('[data-ticket-id]');
    if (!button) return;
    try { await openTicket(button.dataset.ticketId); }
    catch (error) { notice('ticketNotice', error.message, false); }
  });
  $('ticketReplyForm').addEventListener('submit', async function (event) {
    event.preventDefault();
    if (!activeTicketId) return;
    var button = $('ticketReplyForm').querySelector('button[type="submit"]');
    setBusy(button, true, 'Mengirim...');
    try {
      await api(API + '/tickets/' + encodeURIComponent(activeTicketId) + '/messages', {
        method: 'POST', body: { message: $('ticketReply').value.trim() }
      });
      $('ticketReply').value = '';
      await openTicket(activeTicketId);
      await loadTickets();
    } catch (error) { notice('ticketNotice', error.message, false); }
    finally { setBusy(button, false); }
  });

  window.addEventListener('pageshow', async function (event) {
    if (!event.persisted) return;
    $('profileName').textContent = '-';
    $('profileEmail').textContent = '-';
    $('profilePhone').textContent = '-';
    $('orderList').textContent = 'Memeriksa sesi akun...';
    $('ticketList').textContent = 'Memeriksa sesi akun...';
    $('ticketDetail').classList.add('hide');
    try {
      var data = await api(API + '/me');
      if (!data.user) {
        location.replace('/toko/login/?next=' + encodeURIComponent('/toko/akun/'));
        return;
      }
      renderProfile(data.user);
      var orderData = await api(API + '/orders');
      orders = Array.isArray(orderData.orders) ? orderData.orders : [];
      renderOrders();
      await loadTickets();
    } catch (_) { location.replace('/toko/login/?next=' + encodeURIComponent('/toko/akun/')); }
  });
})();
