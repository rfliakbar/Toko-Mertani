# Toko Pertanian Mertani

Sistem terpadu Toko Mertani untuk operasional toko, kasir, dan pengelolaan gudang.

## Link Utama

- [Beranda](https://toko-mertani.ridwanfatiya.workers.dev/)
- [Login Staf](https://toko-mertani.ridwanfatiya.workers.dev/login/)
- [Toko Pertanian Mertani](https://toko-mertani.ridwanfatiya.workers.dev/toko/)

## Hak Akses Staf

- **Pemilik:** seluruh sistem.
- **Kasir:** POS Kasir saja.
- **Gudang:** Gudang EMS saja.

Akses halaman internal diverifikasi oleh Cloudflare Worker menggunakan sesi staf pada cookie HttpOnly dan data role dari backend. Pengguna tanpa sesi diarahkan ke login; role yang tidak sesuai diarahkan ke halaman modulnya.

