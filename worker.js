/**
 * AgriSuite ERP — backend autentikasi & RBAC.
 *
 * Berjalan di Cloudflare Workers di depan static assets yang sudah ada.
 * Data akun, sesi, katalog, dan transaksi disimpan di Cloudflare D1
 * (bukan localStorage / data dummy).
 */

import {
  calculateWeatherSafetyStock,
  fetchWeatherSnapshot,
  normalizeCropType,
  normalizeSensitivity,
  weatherCacheTtlMs,
  weatherMode,
  DEFAULT_MAX_WEATHER_MULTIPLIER,
} from "./weather-safety-stock.js";
import {
  computePurchaseTotals,
  determineInitialStatus,
  normalizePaymentMethod,
  normalizePurchaseStatus,
  statusAfterAttachment,
  assertPurchaseMutable,
  assertCanVerify,
  validateAttachment,
  MAX_ATTACHMENT_BYTES,
} from "./purchase-receipts.js";

const STAFF_COOKIE_NAME = "sa_staff_session";
const CUSTOMER_COOKIE_NAME = "sa_customer_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 jam
// Cloudflare Workers WebCrypto membatasi PBKDF2 maksimal 100.000 iterasi.
const PBKDF2_ITERATIONS = 100000;
const AUTH_OBJECT_NAME = "sahabat-ai-auth";

const ROLE_LANDING = {
  owner: "/erp/",
  cashier: "/kasir/",
  warehouse: "/gudang/",
  customer: "/toko/",
};

const ROLE_LABEL = {
  owner: "Pemilik",
  cashier: "Kasir",
  warehouse: "Gudang",
  customer: "Customer",
};

// Role mapping is resolved server-side from the authenticated D1 staff record.
// It never trusts localStorage and does not create or alter account credentials.
const STAFF_EMAIL_ROLE_MAP = Object.freeze({
  "admin@tokotani.id": "owner",
  "kasir@gmail.com": "cashier",
  "gudang@gmail.com": "warehouse",
});

const CUSTOMER_LANDING = "/toko/";

// Reliable demo product image URLs. Keep known-working image hosts instead of
// generated search URLs that may return missing images in the storefront.
const DEMO_PRODUCT_IMAGE_URLS = {
  mulch: "https://down-id.img.susercontent.com/file/id-11134207-822wr-mol2m7e3v6yz61",
  fertilizer: "https://distribution-branding.pupuk-indonesia.com/landingpage/assets/images/distribusiaset/mixproduct.png",
  seedlings: "https://down-id.img.susercontent.com/file/id-11134207-8224q-mk0wmfe2oe84bf",
  gardenTools: "https://down-id.img.susercontent.com/file/id-11134207-8224w-mgdfub6r2sju33",
  polybags: "https://down-my.img.susercontent.com/file/5585483073e0e9a4427be88f992c4dda",
  seedTray: "https://www.static-src.com/wcsstore/Indraprastha/images/catalog/full/catalog-image/97/MTA-183075170/br-m036969-06838_pot-tray-semai-benih-bibit-tanaman-per-5-pcs-tray-tanam-bibit-sayuran-tray-semai-isi-200-lubang_full01-f9c2cccf.webp",
  poultryFeed: "https://down-id.img.susercontent.com/file/id-11134207-8224t-mg2rskejnn6462",
  branFeed: "https://down-id.img.susercontent.com/file/id-11134207-7rbkc-m97mdpzx02jx18",
  fishFeed: "https://down-id.img.susercontent.com/file/id-11134207-8224v-mk21x8md9ukkd2",
  petSupplies: "https://www.serbetciplastik.com/uploads/2025/01/evcil-hayvan-urunleri-1.png",
  plants: "https://images.unsplash.com/photo-1466692476868-aef1dfb1e735?auto=format&fit=crop&w=720&q=85",
  pottingSoil: "https://images.unsplash.com/photo-1416879595882-3373a0480b5b?auto=format&fit=crop&w=720&q=85",
};

function demoProductImage(name) {
  const value = String(name || "").toLocaleLowerCase("id-ID");
  if (/mulsa/.test(value)) return DEMO_PRODUCT_IMAGE_URLS.mulch;
  if (/^pupuk|kapur pertanian/.test(value)) return DEMO_PRODUCT_IMAGE_URLS.fertilizer;
  if (/benih|bibit/.test(value)) return DEMO_PRODUCT_IMAGE_URLS.seedlings;
  if (/cangkul|sekop|sprayer|gunting pangkas|selang air|gembor|garpu tanam|sarung tangan|tali rafia|tali pengikat|ajir bambu|jaring pelindung|plastik uv|label tanaman|ember panen/.test(value)) return DEMO_PRODUCT_IMAGE_URLS.gardenTools;
  if (/polybag/.test(value)) return DEMO_PRODUCT_IMAGE_URLS.polybags;
  if (/tray semai/.test(value)) return DEMO_PRODUCT_IMAGE_URLS.seedTray;
  if (/pot plastik|media tanam/.test(value)) return DEMO_PRODUCT_IMAGE_URLS.pottingSoil;
  if (/pakan ayam|konsentrat sapi|mineral ternak|vitamin unggas|pakan kambing|probiotik ternak/.test(value)) return DEMO_PRODUCT_IMAGE_URLS.poultryFeed;
  if (/dedak|jagung giling/.test(value)) return DEMO_PRODUCT_IMAGE_URLS.branFeed;
  if (/pelet ikan|pakan lele|pakan gurami|pakan nila|probiotik kolam|vitamin ikan|mineral ikan|pakan ikan hias/.test(value)) return DEMO_PRODUCT_IMAGE_URLS.fishFeed;
  if (/makanan kucing|makanan anjing|pasir kucing|snack kucing|pakan burung|vitamin kucing|shampoo hewan|suplemen burung/.test(value)) return DEMO_PRODUCT_IMAGE_URLS.petSupplies;
  // Crop-protection and plant-care items use a neutral plant image, not chemical packaging.
  return DEMO_PRODUCT_IMAGE_URLS.plants;
}

/**
 * Metode bayar yang memang sudah dikenal sistem kasir/ERP.
 * Tidak ada gateway pembayaran online yang diaktifkan otomatis: status
 * pembayaran selalu diawali sebagai belum lunas / menunggu verifikasi staf.
 */
const STORE_PAYMENT_METHODS = [
  {
    id: "qris",
    label: "QRIS",
    detail: "Bayar menggunakan aplikasi mobile banking atau e-wallet yang mendukung QRIS.",
    initialStatus: "belum_dibayar",
    image: "/toko/assets/qris-poplines.jpg",
    merchantName: "POPLINES, DIGITAL & KREATIF",
    nmid: "ID1026523851784",
  },
];

const PAYMENT_STATUSES = ["belum_dibayar", "menunggu_verifikasi", "lunas", "gagal"];

/**
 * Status pemenuhan/pengiriman sengaja dipisah dari payment_status.
 * Status lama ("baru", "diproses", "dikirim", "selesai", "batal") tetap didukung
 * supaya pesanan lama tidak rusak, sedangkan status baru lebih rinci untuk
 * timeline 11 tahap dan sinkronisasi Kasir–Gudang.
 */
const FULFILLMENT_STATUSES = [
  "baru",
  "diproses",
  "disiapkan",
  "dikemas",
  "siap_dikirim",
  "dikirim",
  "dalam_perjalanan",
  "sampai",
  "selesai",
  "batal",
];

const FULFILLMENT_STAGES = [
  { key: "dibuat", status: "baru", label: "Pesanan dibuat", note: "Pesanan tersimpan di sistem dan diteruskan ke Kasir.", notification: "A" },
  { key: "dibayar", status: "baru", label: "Pembayaran dikonfirmasi", note: "Pembayaran diverifikasi oleh Kasir.", notification: "B" },
  { key: "diproses", status: "diproses", label: "Pesanan diproses", note: "Kasir meneruskan pesanan ke Gudang.", notification: "" },
  { key: "disiapkan", status: "disiapkan", label: "Barang sedang disiapkan Gudang", note: "Tim gudang mengambil dan memeriksa barang.", notification: "C" },
  { key: "dikemas", status: "dikemas", label: "Barang selesai dikemas", note: "Gudang selesai mengemas seluruh item.", notification: "" },
  { key: "siap_dikirim", status: "siap_dikirim", label: "Pesanan siap dikirim", note: "Paket siap diambil kurir/ekspedisi.", notification: "D" },
  { key: "dikirim", status: "dikirim", label: "Pesanan sudah dikirim", note: "Paket diserahkan ke kurir/ekspedisi.", notification: "E" },
  { key: "dalam_perjalanan", status: "dalam_perjalanan", label: "Pesanan dalam perjalanan", note: "Paket sedang menuju alamat tujuan.", notification: "F" },
  { key: "sampai", status: "sampai", label: "Pesanan sudah sampai", note: "Paket tiba di alamat tujuan; menunggu konfirmasi penerimaan.", notification: "G" },
  { key: "diterima", status: "sampai", label: "Pesanan diterima dan dikonfirmasi", note: "Penerimaan dikonfirmasi pelanggan atau petugas berwenang.", notification: "H" },
  { key: "selesai", status: "selesai", label: "Pesanan selesai", note: "Transaksi selesai dan pesanan dapat dinilai.", notification: "" },
];

const EXTRA_TIMELINE_STAGES = [
  { key: "pembayaran_diperbarui", status: null, label: "Status pembayaran diperbarui", note: "Status pembayaran diperbarui oleh Kasir.", notification: "" },
  { key: "pembayaran_gagal", status: "gagal", label: "Pembayaran gagal", note: "Pembayaran dinyatakan gagal oleh Kasir.", notification: "" },
  { key: "batal", status: "batal", label: "Pesanan dibatalkan", note: "Pesanan dibatalkan; stok dikembalikan bila sudah dikurangi.", notification: "" },
];
const TIMELINE_STAGES = FULFILLMENT_STAGES.concat(EXTRA_TIMELINE_STAGES);
const STAGE_KEYS = FULFILLMENT_STAGES.map((stage) => stage.key);
const STATUS_STAGE_MAP = {
  baru: "dibuat",
  diproses: "diproses",
  disiapkan: "disiapkan",
  dikemas: "dikemas",
  siap_dikirim: "siap_dikirim",
  dikirim: "dikirim",
  dalam_perjalanan: "dalam_perjalanan",
  sampai: "sampai",
  selesai: "selesai",
  batal: "batal",
};
const NOTIFICATION_STATUSES = ["menunggu", "terkirim", "gagal"];

function whatsappTemplate(stage, order, customerName) {
  const name = cleanText(customerName || (order.customer && order.customer.name), 100) || "Pelanggan";
  const code = cleanText(order && order.code, 80);
  const shipping = (order && order.shipping) || {};
  const courier = cleanText(shipping.courierName || shipping.courier, 80) || "Kurir Toko Mertani";
  const tracking = cleanText(shipping.trackingNumber || shipping.resi, 60);
  const etd = cleanText(shipping.etd, 80);
  switch (stage) {
    case "A":
      return `Halo ${name}, terima kasih telah berbelanja di Toko Mertani!\n\nPesanan Anda dengan nomor ${code} berhasil dibuat.\n\nSilakan pantau perkembangan pesanan Anda melalui menu Pesanan Saya di website Toko Mertani.\n\nTerima kasih!`;
    case "B":
      return `Halo ${name}, pembayaran untuk pesanan ${code} telah berhasil dikonfirmasi.\n\nPesanan Anda akan segera diproses oleh tim Toko Mertani.`;
    case "C":
      return `Halo ${name}, pesanan ${code} sedang disiapkan dan dikemas oleh tim gudang Toko Mertani.\n\nKami akan memberikan informasi terbaru setelah pesanan siap dikirim.`;
    case "D":
      return `Halo ${name}, pesanan ${code} telah selesai dikemas dan siap dikirim.\n\nKami akan segera memperbarui status ketika pesanan mulai dalam perjalanan.`;
    case "E":
      return `Halo ${name}, pesanan ${code} telah dikirim oleh Toko Mertani.\n\nInformasi pengiriman:\n- Kurir / Ekspedisi: ${courier}\n- Nomor Resi: ${tracking || "-"}\n- Estimasi Sampai: ${etd || "-"}\n\nAnda dapat memantau perkembangan pesanan melalui menu Pesanan Saya.`;
    case "F":
      return `Halo ${name}, pesanan ${code} saat ini sedang dalam perjalanan menuju alamat Anda.\n\nMohon menunggu. Kami akan memberikan informasi selanjutnya setelah pesanan sampai.`;
    case "G":
      return `Halo ${name}, pesanan ${code} telah sampai di alamat tujuan.\n\nSilakan periksa barang yang Anda terima. Jika barang sudah diterima dengan baik, silakan lakukan konfirmasi melalui menu Pesanan Saya.`;
    case "H":
      return `Halo ${name}, terima kasih telah mengonfirmasi penerimaan pesanan ${code}.\n\nPesanan Anda telah selesai dan berhasil diterima.\n\nTerima kasih telah mempercayai Toko Mertani!`;
    default:
      return "";
  }
}

const MAX_PRODUCT_IMAGE_LENGTH = 1000000;

/*
 * Analitik & ongkir memakai database yang sama dengan katalog/pesanan.
 * Identitas pengunjung berupa token acak di cookie HttpOnly (bukan nama,
 * email, atau nomor telepon) supaya pelanggan tetap terukur tanpa data pribadi.
 */
const VISITOR_COOKIE = "sa_vid";
const TRACK_SESSION_COOKIE = "sa_sid";
const VISITOR_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 hari
const TRACK_SESSION_IDLE_MS = 30 * 60 * 1000; // sesi berakhir setelah 30 menit idle
const SHIPPING_QUOTE_TTL_MS = 24 * 60 * 60 * 1000;
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const RAJAONGKIR_BASE = "https://rajaongkir.komerce.id/api/v1";
const SHIPPING_ORIGIN_SEARCH = "56364"; // Kode pos Toko Mertani (Ngadisono, Kaliwiro)
const SHIPPING_ORIGIN_LABEL =
  "Toko Mertani, Jalan Raya Pasuruan, Ngadisono, Kaliwiro, Wonosobo, Jawa Tengah 56364";

/** Kode ekspedisi resmi RajaOngkir V2 (tanpa tarif buatan). */
const SHIPPING_COURIERS = [
  { code: "jne", label: "JNE" },
  { code: "jnt", label: "J&T Express" },
  { code: "sicepat", label: "SiCepat" },
  { code: "tiki", label: "TIKI" },
  { code: "pos", label: "POS Indonesia" },
  { code: "spx", label: "SPX Express" },
  { code: "ide", label: "ID Express" },
  { code: "ninja", label: "Ninja Xpress" },
  { code: "lion", label: "Lion Parcel" },
  { code: "sap", label: "SAP Express" },
  { code: "wahana", label: "Wahana Express" },
  { code: "sentral", label: "Sentral Cargo" },
  { code: "rex", label: "Royal Express Asia" },
];

const TRACK_EVENTS = new Set([
  "page_view",
  "view_item",
  "add_to_cart",
  "begin_checkout",
  "whatsapp_click",
  "search",
  "category_click",
]);

function wibDay(timestamp = Date.now()) {
  return new Date(timestamp + WIB_OFFSET_MS).toISOString().slice(0, 10);
}

function wibDayStart(day) {
  return Date.parse(`${day}T00:00:00.000Z`) - WIB_OFFSET_MS;
}

function clampInt(value, min, max, fallback) {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function visitorCookie(name, token, url, maxAge) {
  const parts = [
    `${name}=${encodeURIComponent(token)}`,
    "Path=/",
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (url.protocol === "https:") parts.push("Secure");
  return parts.join("; ");
}

function appendCookies(response, cookies) {
  for (const cookie of cookies || []) response.headers.append("Set-Cookie", cookie);
  return response;
}

/** Hanya field analitik bukan pribadi yang boleh masuk database. */
function publicEventProps(event, props) {
  const source = props && typeof props === "object" && !Array.isArray(props) ? props : {};
  const allowed = {
    page_view: ["path", "title"],
    view_item: ["product_id", "product_name", "category", "value"],
    add_to_cart: ["product_id", "product_name", "category", "value"],
    begin_checkout: ["value", "items_count"],
    whatsapp_click: ["source"],
    search: ["query", "results"],
    category_click: ["category"],
    shipping_check: ["courier", "service", "cost", "weight_grams"],
    purchase: ["value", "items_count"],
    order_created: ["value", "items_count"],
  };
  const output = {};
  for (const key of allowed[event] || []) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) output[key] = value;
    else if (typeof value === "string") output[key] = cleanText(value, 120);
  }
  return output;
}

function deviceFromUserAgent(header) {
  const ua = String(header || "").toLowerCase();
  if (/ipad|tablet|kindle/.test(ua)) return "tablet";
  if (/mobile|iphone|ipod|android/.test(ua)) return "mobile";
  return "desktop";
}

/**
 * Katalog awal. Dipakai HANYA bila Durable Object belum punya katalog
 * (mis. sebelum halaman Gudang pernah menyimpan produk).
 */
const SEED_CATALOG = [
  /* Katalog awal kosong; data produk diisi pemilik toko. */];

function publicCustomer(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone || "",
    role: "customer",
    role_label: ROLE_LABEL.customer,
    active: Boolean(row.active),
    created_at: row.created_at,
    updated_at: row.updated_at,
    redirect: CUSTOMER_LANDING,
  };
}

/* ------------------------------------------------------------------ */
/* Kriptografi                                                         */
/* ------------------------------------------------------------------ */

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function derivePassword(password, salt, iterations) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256,
  );
  return bytesToBase64(new Uint8Array(bits));
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derivePassword(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${hash}`;
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2-sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isSafeInteger(iterations) || iterations !== 100000) return false;
  let salt;
  try {
    salt = base64ToBytes(parts[2]);
  } catch {
    return false;
  }
  const hash = await derivePassword(password, salt, iterations);
  return constantTimeEqual(hash, parts[3]);
}

/* ------------------------------------------------------------------ */
/* Helper                                                              */
/* ------------------------------------------------------------------ */

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    role_label: ROLE_LABEL[row.role] || row.role,
    active: Boolean(row.active),
    created_at: row.created_at,
    updated_at: row.updated_at,
    redirect: ROLE_LANDING[row.role] || "/login/",
  };
}

function isValidEmail(email) {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

/** Password kuat: minimal 8 karakter, huruf besar, huruf kecil, angka, dan karakter spesial. */
function isStrongPassword(password) {
  const value = typeof password === "string" ? password : "";
  return value.length >= 8 &&
    /[A-Z]/.test(value) &&
    /[a-z]/.test(value) &&
    /[0-9]/.test(value) &&
    /[^A-Za-z0-9\s]/.test(value);
}

/**
 * Normalisasi nomor WhatsApp Indonesia ke format internasional +62.
 * Menerima 812..., 0812..., 62812..., dan +62812...
 * Huruf ditolak; 0 depan dan kode 62 ganda dibuang.
 */
function normalizeWhatsapp(value) {
  let raw = String(value == null ? "" : value).trim();
  if (!raw) return { ok: false, value: "", error: "Nomor WhatsApp wajib diisi." };
  if (/[A-Za-z]/.test(raw)) {
    return { ok: false, value: "", error: "Nomor WhatsApp hanya boleh berisi angka." };
  }
  raw = raw.replace(/[\s().-]/g, "");
  if (raw.startsWith("+")) {
    if (!raw.startsWith("+62")) {
      return { ok: false, value: "", error: "Nomor WhatsApp harus memakai kode negara +62." };
    }
    raw = raw.slice(3);
  } else if (raw.startsWith("62")) {
    raw = raw.slice(2);
  }
  raw = raw.replace(/^0+/, "");
  if (!/^\d+$/.test(raw)) {
    return { ok: false, value: "", error: "Nomor WhatsApp hanya boleh berisi angka." };
  }
  if (raw.length < 10 || raw.length > 13) {
    return { ok: false, value: "", error: "Nomor WhatsApp harus 10-13 digit setelah +62." };
  }
  return { ok: true, value: "+62" + raw, error: "" };
}

function cleanText(value, max = 100) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function normalizePhone(value) {
  return cleanText(value, 30).replace(/[^\d]/g, "");
}

/**
 * Identitas nomor telepon untuk deteksi duplikasi akun.
 * Menyeragamkan +62..., 62..., 0..., dan angka lokal menjadi digit inti
 * sehingga nomor yang sama dengan format berbeda tetap dianggap satu nomor.
 */
function phoneIdentity(value) {
  let digits = cleanText(value, 40).replace(/[^\d]/g, "");
  if (!digits) return "";
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("62")) digits = digits.slice(2);
  digits = digits.replace(/^0+/, "");
  return digits;
}

/** Alamat lengkap disimpan sebagai satu field, tapi komponennya tetap tersedia untuk Kasir. */
function addressFields(input) {
  const source = input && typeof input === "object" ? input : {};
  return {
    name: cleanText(source.name, 100),
    phone: cleanText(source.phone, 30),
    address: cleanText(source.address, 300),
    district: cleanText(source.district, 100),
    city: cleanText(source.city, 100),
    province: cleanText(source.province, 100),
    zipCode: cleanText(source.zipCode, 10),
  };
}

function fullAddress(customer) {
  return [
    customer.address,
    customer.district && `Kec. ${customer.district}`,
    customer.city && `Kab/Kota ${customer.city}`,
    customer.province,
    customer.zipCode,
  ]
    .filter(Boolean)
    .join(", ");
}

function addressFingerprint(customer) {
  return [
    customer.name,
    normalizePhone(customer.phone),
    customer.address,
    customer.district,
    customer.city,
    customer.province,
    customer.zipCode,
  ]
    .map((value) => String(value || "").trim().toLowerCase())
    .join("|");
}

/** Sidik jari keranjang memakai berat dari katalog, bukan angka dari browser. */
function itemsFingerprint(lines) {
  return lines
    .map((line) => ({
      id: String(line.id || ""),
      qty: Math.max(0, Math.floor(Number(line.qty) || 0)),
      weight: Math.max(100, Math.floor(Number(line.weightGrams) || 1000)),
    }))
    .filter((line) => line.id && line.qty > 0)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((line) => `${line.id}:${line.qty}:${line.weight}`)
    .join("|");
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

/** Log tahapan tanpa email, nomor, password, OTP, token, API key, atau rahasia lain. */
function logStage(processName, stage, requestId, extra = {}) {
  console.log(JSON.stringify({ process: processName, stage, requestId, ...extra }));
}

/** Pesan error disanitasi sebelum dicatat; detail internal tidak dikirim ke klien. */
function sanitizeErrorText(error) {
  let text = String((error && error.message) || error || "");
  if (!text) return "[redacted]";
  text = text
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/\+?\d[\d\s().-]{5,}\d/g, "[number]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(/\b(password|passwd|pwd|otp|token|api[_-]?key|secret)\b\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/https?:\/\/[^\s]+/gi, "[url]");
  return text.slice(0, 200) || "[redacted]";
}

/** Log error terstruktur dengan request ID, tahapan, tipe, kode DB, dan pesan aman. */
function logApiError(processName, stage, error, requestId) {
  console.error(JSON.stringify({
    process: processName,
    stage,
    requestId,
    errorType: error && error.name ? error.name : "Error",
    errorCode: (error && (error.code || (error.cause && error.cause.code))) || null,
    errorMessage: sanitizeErrorText(error),
  }));
}

function readCookie(header, name) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

function sessionCookie(token, url, maxAge = null, name = STAFF_COOKIE_NAME) {
  const parts = [
    `${name}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  // Cookie staf dibuat sebagai session-cookie: tidak ada Max-Age/Expires,
  // sehingga browser normalnya menghapusnya saat sesi browser ditutup.
  // Customer tetap dapat meminta cookie persisten dengan maxAge eksplisit.
  if (Number.isFinite(maxAge) && maxAge > 0) parts.push(`Max-Age=${Math.floor(maxAge)}`);
  if (url.protocol === "https:") parts.push("Secure");
  return parts.join("; ");
}

function clearCookie(url, name = STAFF_COOKIE_NAME) {
  const parts = [
    `${name}=`,
    "Path=/",
    "Max-Age=0",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (url.protocol === "https:") parts.push("Secure");
  return parts.join("; ");
}

function redirect(location) {
  return new Response(null, {
    status: 307,
    headers: { Location: location, "Cache-Control": "no-store" },
  });
}

/**
 * URL pendek di _redirects tetap dipetakan secara eksplisit supaya
 * pemeriksaan akses dilakukan sebelum assets diputar.
 */
const EXACT_ALIASES = {
  "/erp": "/page/erp/",
  "/kasir": "/page/kasir/",
  "/gudang": "/page/gudang/",
  "/admin": "/page/admin/",
  "/toko": "/toko/",
  "/toko/produk": "/toko/produk/",
  "/toko/tentang-kami": "/toko/tentang-kami/",
  "/toko/cek-ongkir": "/toko/cek-ongkir/",
  "/toko/pesanan-saya": "/toko/pesanan-saya/",
  "/analytics": "/page/analytics/",
};

function resolveInternalPath(pathname) {
  for (const [alias, target] of Object.entries(EXACT_ALIASES)) {
    if (pathname === alias) return target;
    if (pathname.startsWith(`${alias}/`)) return target + pathname.slice(alias.length + 1);
  }
  return pathname;
}

function allowedRolesFor(pathname) {
  const isUnder = (base) => pathname === base || pathname.startsWith(`${base}/`);
  // Katalog, detail produk, keranjang, dan halaman toko lain bersifat publik.
  // Halaman yang menyimpan data pelanggan saja yang memerlukan login customer.
  if (["/toko/checkout", "/toko/akun", "/toko/pesanan", "/toko/pesanan-saya"].some(isUnder)) return ["customer"];
  if (isUnder("/toko")) return null;
  if (pathname === "/page/erp/support.html" || pathname === "/erp/support.html") return ["owner", "cashier"];

  // Lindungi URL kanonis, URL alias pendek, dan direktori asset /page.
  // Jangan mengandalkan _redirects/redirect client karena halaman internal
  // harus diperiksa sesi server sebelum HTML atau JS dikirim ke browser.
  if (isUnder("/page/erp") || isUnder("/erp")) return ["owner"];
  if (isUnder("/page/kasir") || isUnder("/kasir")) return ["owner", "cashier"];
  if (isUnder("/page/gudang") || isUnder("/gudang")) return ["owner", "warehouse"];
  if (isUnder("/page/admin") || isUnder("/admin")) return ["owner"];
  if (isUnder("/page/analytics") || isUnder("/analytics")) return ["owner"];
  return null;
}

const nullableIntText = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/**
 * Normalisasi field cuaca per produk.
 * Data lama tanpa field ini memakai default aman:
 * crop_type umum, base_min_stock dari batas minimal lama, effective = base.
 */
function normalizeWeatherProductFields(product = {}, old = {}) {
  const pick = (...keys) => {
    for (const key of keys) {
      if (product && product[key] !== undefined) return product[key];
    }
    for (const key of keys) {
      if (old && old[key] !== undefined) return old[key];
    }
    return undefined;
  };

  const legacyBase = old.rackMinStock ?? old.shelfMin ?? old.baseMinStock ?? old.base_min_stock;
  const baseRaw = pick("baseMinStock", "base_min_stock", "shelfMin", "shelf_min");
  const baseMinStock = Math.max(0, Math.min(1000000, Math.floor(Number(baseRaw ?? legacyBase) || 0)));
  const rackRaw = pick("rackCapacity", "rack_capacity", "shelfMax", "shelf_max");
  const rackCapacity = rackRaw === undefined || rackRaw === null ? null : Math.max(0, Math.floor(Number(rackRaw) || 0));
  const effectiveRaw = pick("effectiveMinStock", "effective_min_stock");
  let effectiveMinStock = effectiveRaw === undefined
    ? baseMinStock
    : Math.max(0, Math.min(1000000, Math.floor(Number(effectiveRaw) || 0)));
  if (rackCapacity !== null && rackCapacity > 0) effectiveMinStock = Math.min(effectiveMinStock, rackCapacity);

  const manualRaw = pick("manualOverrideMinStock", "manual_override_min_stock");
  const maxRaw = Number(pick("maxWeatherMultiplier", "max_weather_multiplier"));
  const maxWeatherMultiplier = Number.isFinite(maxRaw) && maxRaw > 0
    ? Math.min(3, Math.max(1, maxRaw))
    : DEFAULT_MAX_WEATHER_MULTIPLIER;

  return {
    cropType: normalizeCropType(pick("cropType", "crop_type")),
    weatherSensitivity: normalizeSensitivity(pick("weatherSensitivity", "weather_sensitivity", "sensitivity")),
    baseMinStock,
    effectiveMinStock,
    rackCapacity,
    maxWeatherMultiplier,
    manualOverrideMinStock: manualRaw === null || manualRaw === undefined || manualRaw === ""
      ? null
      : Math.max(0, Math.min(1000000, Math.floor(Number(manualRaw) || 0))),
    weatherOverrideExpiresAt: (() => {
      const v = pick("weatherOverrideExpiresAt", "weather_override_expires_at");
      if (v === null || v === undefined || v === "") return null;
      const d = new Date(v);
      return Number.isFinite(d.getTime()) ? d.toISOString() : null;
    })(),
    weatherMultiplier: nullableIntText(pick("weatherMultiplier", "weather_multiplier")) ?? 1,
    lastWeatherReason: cleanText(pick("lastWeatherReason", "last_weather_reason") ?? "", 300),
    lastWeatherAdjustedAt: (() => {
      const v = pick("lastWeatherAdjustedAt", "last_weather_adjusted_at");
      if (!v) return null;
      const d = new Date(v);
      return Number.isFinite(d.getTime()) ? d.toISOString() : null;
    })(),
  };
}

function weatherFieldsSnake(fields) {
  return {
    crop_type: fields.cropType,
    weather_sensitivity: fields.weatherSensitivity,
    base_min_stock: fields.baseMinStock,
    effective_min_stock: fields.effectiveMinStock,
    max_weather_multiplier: fields.maxWeatherMultiplier,
    manual_override_min_stock: fields.manualOverrideMinStock,
    weather_override_expires_at: fields.weatherOverrideExpiresAt,
  };
}

function publicProduct(row, catalogUpdatedAt) {
  if (!row) return null;
  const weather = normalizeWeatherProductFields(row, {});
  return {
    id: row.id,
    sku: row.sku || "",
    name: row.name,
    category: row.category || "Lainnya",
    price: Math.max(0, Number(row.price) || 0),
    unit: row.unit || "unit",
    stock: Math.max(0, Number(row.stock) || 0),
    weightGrams: Math.max(100, Math.floor(Number(row.weightGrams) || 1000)),
    weightMissing: !(Number(row.weightGrams) > 0),
    image: typeof row.image === "string" ? row.image : "",
    active: row.active !== false,
    originalPrice: Number(row.originalPrice) > Number(row.price) ? Math.floor(Number(row.originalPrice)) : null,
    discountLabel: row.discountLabel || "",
    isPromo: row.isPromo === true && Number(row.originalPrice) > Number(row.price),
    isDemo: row.isDemo === true || String(row.id || "").startsWith("DEMO-PRD-"),
    updatedAt: row.updatedAt || catalogUpdatedAt,
    ...weather,
    ...weatherFieldsSnake(weather),
  };
}

/* ------------------------------------------------------------------ */
/* Durable Object — satu penyimpanan tetap untuk seluruh akun          */
/* ------------------------------------------------------------------ */

class D1Store {
  constructor(env) {
    this.env = env;
    this.db = env.DB;
    this._initPromise = null;
  }

  async _ensureInit() {
    if (!this._initPromise) {
      this._initPromise = D1Store._sharedInitPromise || this._init();
      D1Store._sharedInitPromise = this._initPromise;
    }
    return this._initPromise;
  }

  async _locked(fn) {
    const prev = D1Store._lockTail || Promise.resolve();
    let release;
    const cur = new Promise((resolve) => { release = resolve; });
    D1Store._lockTail = prev.then(() => cur);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async _q(sql, ...params) {
    return (await this.db.prepare(sql).bind(...params).all()).results;
  }

  async _r(sql, ...params) {
    await this.db.prepare(sql).bind(...params).run();
  }

  async q(sql, ...params) {
    await this._ensureInit();
    return this._q(sql, ...params);
  }

  async r(sql, ...params) {
    await this._ensureInit();
    return this._r(sql, ...params);
  }

  async kvGet(key) {
    const rows = await this._q("SELECT value FROM kv_store WHERE key = ?", key);
    if (!rows.length) return undefined;
    try { return JSON.parse(rows[0].value); } catch { return rows[0].value; }
  }

  async kvPut(key, value) {
    await this._r("INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)", key, JSON.stringify(value));
  }

  async _init() {
    await this._r("CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      await this._r(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          email TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('owner', 'cashier', 'warehouse')),
          active INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        )
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS activity_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          actor_id TEXT,
          actor_name TEXT,
          action TEXT NOT NULL,
          detail TEXT,
          created_at INTEGER NOT NULL
        )
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS customers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          email TEXT NOT NULL UNIQUE,
          phone TEXT,
          password_hash TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS catalog (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          data TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS weather_snapshots (
          id TEXT PRIMARY KEY,
          location_key TEXT NOT NULL,
          rain_mm REAL NOT NULL DEFAULT 0,
          humidity_pct REAL NOT NULL DEFAULT 70,
          temp_c REAL NOT NULL DEFAULT 28,
          source TEXT NOT NULL DEFAULT 'bmkg',
          fetched_at INTEGER NOT NULL
        )
      `);
      await this._r(`
        CREATE INDEX IF NOT EXISTS idx_weather_snapshots_location
        ON weather_snapshots(location_key, fetched_at DESC)
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS safety_stock_adjustments (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL,
          old_min_stock INTEGER NOT NULL DEFAULT 0,
          new_min_stock INTEGER NOT NULL DEFAULT 0,
          multiplier REAL NOT NULL DEFAULT 1,
          reason TEXT NOT NULL DEFAULT '',
          mode TEXT NOT NULL DEFAULT 'dry_run',
          created_at INTEGER NOT NULL
        )
      `);
      await this._r(`
        CREATE INDEX IF NOT EXISTS idx_safety_adjustments_product
        ON safety_stock_adjustments(product_id, created_at DESC)
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS purchase_receipts (
          id TEXT PRIMARY KEY,
          receipt_number TEXT NOT NULL UNIQUE,
          supplier_name TEXT NOT NULL DEFAULT '',
          purchase_date TEXT NOT NULL DEFAULT '',
          payment_method TEXT NOT NULL DEFAULT 'transfer',
          payment_reference TEXT NOT NULL DEFAULT '',
          payment_date TEXT NOT NULL DEFAULT '',
          subtotal_amount INTEGER NOT NULL DEFAULT 0,
          discount_amount INTEGER NOT NULL DEFAULT 0,
          tax_amount INTEGER NOT NULL DEFAULT 0,
          shipping_amount INTEGER NOT NULL DEFAULT 0,
          total_amount INTEGER NOT NULL DEFAULT 0,
          paid_amount INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'pending_verification',
          notes TEXT NOT NULL DEFAULT '',
          rejection_reason TEXT NOT NULL DEFAULT '',
          created_by TEXT NOT NULL DEFAULT '',
          created_by_name TEXT NOT NULL DEFAULT '',
          verified_by TEXT NOT NULL DEFAULT '',
          verified_by_name TEXT NOT NULL DEFAULT '',
          verified_at INTEGER,
          stock_applied_at INTEGER,
          idempotency_key TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      await this._r(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_purchase_receipts_idempotency
        ON purchase_receipts(idempotency_key) WHERE idempotency_key IS NOT NULL AND idempotency_key <> ''
      `);
      await this._r(`
        CREATE INDEX IF NOT EXISTS idx_purchase_receipts_status_date
        ON purchase_receipts(status, purchase_date DESC, created_at DESC)
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS purchase_receipt_items (
          id TEXT PRIMARY KEY,
          receipt_id TEXT NOT NULL,
          product_sku TEXT NOT NULL DEFAULT '',
          product_name TEXT NOT NULL DEFAULT '',
          qty_units INTEGER NOT NULL DEFAULT 0,
          unit_cost INTEGER NOT NULL DEFAULT 0,
          line_total INTEGER NOT NULL DEFAULT 0,
          stock_ledger_id TEXT,
          FOREIGN KEY (receipt_id) REFERENCES purchase_receipts(id)
        )
      `);
      await this._r(`
        CREATE INDEX IF NOT EXISTS idx_purchase_items_receipt
        ON purchase_receipt_items(receipt_id)
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS purchase_receipt_attachments (
          id TEXT PRIMARY KEY,
          receipt_id TEXT NOT NULL,
          file_key TEXT NOT NULL DEFAULT '',
          file_name TEXT NOT NULL DEFAULT '',
          mime_type TEXT NOT NULL DEFAULT '',
          file_size_bytes INTEGER NOT NULL DEFAULT 0,
          file_data BLOB,
          uploaded_by TEXT NOT NULL DEFAULT '',
          uploaded_by_name TEXT NOT NULL DEFAULT '',
          uploaded_at INTEGER NOT NULL,
          FOREIGN KEY (receipt_id) REFERENCES purchase_receipts(id)
        )
      `);
      await this._r(`
        CREATE INDEX IF NOT EXISTS idx_purchase_attachments_receipt
        ON purchase_receipt_attachments(receipt_id, uploaded_at DESC)
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS shop_orders (
          id TEXT PRIMARY KEY,
          code TEXT NOT NULL UNIQUE,
          email TEXT,
          name TEXT,
          phone TEXT,
          address TEXT,
          note TEXT,
          payment TEXT,
          payment_status TEXT NOT NULL DEFAULT 'belum_dibayar',
          channel TEXT NOT NULL DEFAULT 'toko',
          client_id TEXT,
          total INTEGER NOT NULL,
          status TEXT NOT NULL,
          items TEXT NOT NULL,
          history TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS support_tickets (
          id TEXT PRIMARY KEY,
          code TEXT NOT NULL UNIQUE,
          customer_id TEXT NOT NULL,
          order_id TEXT,
          order_code TEXT NOT NULL DEFAULT '',
          category TEXT NOT NULL,
          subject TEXT NOT NULL,
          description TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'menunggu_ditinjau',
          rejection_reason TEXT NOT NULL DEFAULT '',
          attachment_data TEXT NOT NULL DEFAULT '',
          attachment_mime TEXT NOT NULL DEFAULT '',
          attachment_name TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS support_ticket_messages (
          id TEXT PRIMARY KEY,
          ticket_id TEXT NOT NULL,
          sender_id TEXT NOT NULL,
          sender_role TEXT NOT NULL,
          sender_name TEXT NOT NULL,
          message TEXT NOT NULL,
          message_type TEXT NOT NULL DEFAULT 'message',
          created_at INTEGER NOT NULL
        )
      `);
      await this._r("CREATE INDEX IF NOT EXISTS idx_support_tickets_customer ON support_tickets(customer_id, created_at DESC)");
      await this._r("CREATE INDEX IF NOT EXISTS idx_support_tickets_status ON support_tickets(status, updated_at DESC)");
      await this._r("CREATE INDEX IF NOT EXISTS idx_support_messages_ticket ON support_ticket_messages(ticket_id, created_at ASC)");
      await this._r(`
        CREATE TABLE IF NOT EXISTS customer_password_attempts (
          customer_id TEXT NOT NULL,
          attempted_at INTEGER NOT NULL
        )
      `);
      await this._r("CREATE INDEX IF NOT EXISTS idx_customer_password_attempts ON customer_password_attempts(customer_id, attempted_at)");
      // Migrasi additive untuk database yang sudah berisi pesanan lama.
      for (const sql of [
        "ALTER TABLE shop_orders ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'belum_dibayar'",
        "ALTER TABLE shop_orders ADD COLUMN channel TEXT NOT NULL DEFAULT 'toko'",
        "ALTER TABLE shop_orders ADD COLUMN client_id TEXT",
        "ALTER TABLE customers ADD COLUMN customer_type TEXT NOT NULL DEFAULT 'online'",
        "ALTER TABLE customers ADD COLUMN address TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE customers ADD COLUMN phone_key TEXT",
        "ALTER TABLE shop_orders ADD COLUMN shipping_cost INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE shop_orders ADD COLUMN shipping_courier TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shop_orders ADD COLUMN shipping_service TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shop_orders ADD COLUMN shipping_etd TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shop_orders ADD COLUMN shipping_quote_id TEXT",
        "ALTER TABLE shop_orders ADD COLUMN shipping_destination TEXT NOT NULL DEFAULT ''",
      ]) {
        try { await this._r(sql); } catch { /* kolom sudah ada */ }
      }
      // Kunci nomor telepon ternormalisasi: mengisi ulang baris lama agar
      // validasi duplikasi ikut memeriksa data yang sudah tersimpan, tanpa
      // mengubah nomor asli yang ditampilkan ke pelanggan.
      try {
        const legacyPhoneRows = await this._q("SELECT id, phone FROM customers WHERE phone_key IS NULL OR phone_key = ''");
        for (const row of legacyPhoneRows) {
          const key = phoneIdentity(row.phone);
          if (key) {
            await this._r("UPDATE customers SET phone_key = ? WHERE id = ?", key, row.id);
          }
        }
        await this._r(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_phone_key
          ON customers(phone_key) WHERE phone_key IS NOT NULL AND phone_key <> ''
        `);
      } catch {
        // Duplikasi data lama tidak boleh memblokir startup; validasi aplikasi
        // tetap berjalan di registerCustomer.
      }
      await this._r(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_shop_orders_client_id
        ON shop_orders(client_id) WHERE client_id IS NOT NULL
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS pos_sales (
          id TEXT PRIMARY KEY,
          client_id TEXT NOT NULL UNIQUE,
          invoice TEXT,
          payment TEXT,
          payment_label TEXT,
          subtotal INTEGER NOT NULL,
          discount INTEGER NOT NULL DEFAULT 0,
          tax INTEGER NOT NULL DEFAULT 0,
          total INTEGER NOT NULL,
          items TEXT NOT NULL,
          cashier TEXT,
          source TEXT NOT NULL DEFAULT 'kasir',
          created_at INTEGER NOT NULL,
          customer_id TEXT,
          customer_name TEXT NOT NULL DEFAULT '',
          customer_phone TEXT NOT NULL DEFAULT ''
        )
      `);
      await this._r("CREATE INDEX IF NOT EXISTS idx_shop_orders_created_at ON shop_orders(created_at DESC)");
      await this._r("CREATE INDEX IF NOT EXISTS idx_pos_sales_created_at ON pos_sales(created_at DESC)");
      for (const sql of ["ALTER TABLE customers ADD COLUMN points INTEGER NOT NULL DEFAULT 0", "ALTER TABLE pos_sales ADD COLUMN earned_points INTEGER NOT NULL DEFAULT 0"]) { try { await this._r(sql); } catch { /* kolom sudah ada */ } }
      for (const sql of [
        "ALTER TABLE pos_sales ADD COLUMN customer_id TEXT",
        "ALTER TABLE pos_sales ADD COLUMN customer_name TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE pos_sales ADD COLUMN customer_phone TEXT NOT NULL DEFAULT ''",
      ]) {
        try { await this._r(sql); } catch { /* kolom sudah ada */ }
      }

      // Analitik internal: hanya ID acak, perangkat kasar, dan event — tanpa data pribadi.
      await this._r(`
        CREATE TABLE IF NOT EXISTS web_visitors (
          token_hash TEXT PRIMARY KEY,
          created_at INTEGER NOT NULL,
          last_seen INTEGER NOT NULL
        )
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS web_sessions (
          id TEXT PRIMARY KEY,
          visitor_hash TEXT NOT NULL,
          user_id TEXT,
          started_at INTEGER NOT NULL,
          last_seen INTEGER NOT NULL,
          device TEXT NOT NULL DEFAULT 'desktop',
          referrer TEXT NOT NULL DEFAULT '',
          landing_path TEXT NOT NULL DEFAULT '',
          pageviews INTEGER NOT NULL DEFAULT 0
        )
      `);
      await this._r(`
        CREATE INDEX IF NOT EXISTS idx_web_sessions_visitor ON web_sessions(visitor_hash)
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS analytics_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL DEFAULT '',
          visitor_hash TEXT NOT NULL DEFAULT '',
          user_id TEXT,
          event TEXT NOT NULL,
          path TEXT NOT NULL DEFAULT '',
          props TEXT NOT NULL DEFAULT '{}',
          order_id TEXT,
          created_at INTEGER NOT NULL
        )
      `);
      await this._r(`
        CREATE INDEX IF NOT EXISTS idx_analytics_events_created ON analytics_events(created_at)
      `);
      await this._r(`
        CREATE INDEX IF NOT EXISTS idx_analytics_events_event ON analytics_events(event)
      `);
      await this._r(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_analytics_purchase_order
        ON analytics_events(order_id) WHERE event = 'purchase' AND order_id IS NOT NULL
      `);

      // Ongkir: kuota harian, kutipan tarif dari RajaOngkir, dan cache lokasi asal.
      await this._r(`
        CREATE TABLE IF NOT EXISTS shipping_checks (
          id TEXT PRIMARY KEY,
          identity_key TEXT NOT NULL,
          day TEXT NOT NULL,
          courier TEXT NOT NULL,
          destination TEXT NOT NULL DEFAULT '',
          weight_grams INTEGER NOT NULL,
          rate_count INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        )
      `);
      await this._r(`
        CREATE INDEX IF NOT EXISTS idx_shipping_checks_identity ON shipping_checks(identity_key, day)
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS shipping_quotes (
          id TEXT PRIMARY KEY,
          check_id TEXT NOT NULL,
          identity_key TEXT NOT NULL,
          origin_id TEXT NOT NULL,
          origin_label TEXT NOT NULL,
          destination_id TEXT NOT NULL,
          destination_label TEXT NOT NULL,
          courier TEXT NOT NULL,
          courier_name TEXT NOT NULL,
          service TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          cost INTEGER NOT NULL,
          etd TEXT NOT NULL DEFAULT '',
          weight_grams INTEGER NOT NULL,
          used_in_order TEXT,
          created_at INTEGER NOT NULL
        )
      `);
      await this._r(`
        CREATE INDEX IF NOT EXISTS idx_shipping_quotes_identity ON shipping_quotes(identity_key, created_at)
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS shipping_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);

      // Pesanan online: satu sumber status untuk Toko, Kasir, dan Gudang.
      for (const sql of [
        "ALTER TABLE shop_orders ADD COLUMN customer_id TEXT",
        "ALTER TABLE shop_orders ADD COLUMN customer_district TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shop_orders ADD COLUMN customer_city TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shop_orders ADD COLUMN customer_province TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shop_orders ADD COLUMN customer_zip TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shop_orders ADD COLUMN subtotal INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE shop_orders ADD COLUMN tracking_number TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shop_orders ADD COLUMN courier_name TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shop_orders ADD COLUMN shipping_internal INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE shop_orders ADD COLUMN prep_note TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shop_orders ADD COLUMN payment_verified_at INTEGER",
        "ALTER TABLE shop_orders ADD COLUMN payment_proof_data TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shop_orders ADD COLUMN payment_proof_type TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shop_orders ADD COLUMN payment_proof_name TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shop_orders ADD COLUMN payment_proof_at INTEGER",
        "ALTER TABLE shop_orders ADD COLUMN payment_note TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shop_orders ADD COLUMN forwarded_at INTEGER",
        "ALTER TABLE shop_orders ADD COLUMN packed_at INTEGER",
        "ALTER TABLE shop_orders ADD COLUMN ready_at INTEGER",
        "ALTER TABLE shop_orders ADD COLUMN shipped_at INTEGER",
        "ALTER TABLE shop_orders ADD COLUMN in_transit_at INTEGER",
        "ALTER TABLE shop_orders ADD COLUMN delivered_at INTEGER",
        "ALTER TABLE shop_orders ADD COLUMN confirmed_at INTEGER",
        "ALTER TABLE shop_orders ADD COLUMN confirmed_by TEXT",
        "ALTER TABLE shop_orders ADD COLUMN confirmed_by_name TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shop_orders ADD COLUMN cancelled_at INTEGER",
        "ALTER TABLE shipping_quotes ADD COLUMN address_fingerprint TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shipping_quotes ADD COLUMN items_fingerprint TEXT NOT NULL DEFAULT ''",
      ]) {
        try { await this._r(sql); } catch { /* kolom sudah ada */ }
      }
      await this._r(`
        CREATE INDEX IF NOT EXISTS idx_shop_orders_customer_id ON shop_orders(customer_id)
      `);
      for (const sql of [
        "ALTER TABLE shop_orders ADD COLUMN customer_account_name TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shop_orders ADD COLUMN customer_account_email TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE shop_orders ADD COLUMN customer_account_phone TEXT NOT NULL DEFAULT ''",
      ]) {
        try { await this._r(sql); } catch { /* kolom sudah ada */ }
      }
      await this._r(`
        UPDATE shop_orders
        SET customer_id = (SELECT c.id FROM customers c WHERE lower(trim(c.email)) = lower(trim(shop_orders.email)) LIMIT 1)
        WHERE (customer_id IS NULL OR customer_id = '')
          AND email IS NOT NULL AND trim(email) <> ''
          AND (SELECT COUNT(*) FROM customers c WHERE lower(trim(c.email)) = lower(trim(shop_orders.email))) = 1
      `);
      await this._r(`
        UPDATE shop_orders
        SET customer_account_name = COALESCE(NULLIF(customer_account_name, ''), (SELECT c.name FROM customers c WHERE c.id = shop_orders.customer_id)),
            customer_account_email = COALESCE(NULLIF(customer_account_email, ''), (SELECT c.email FROM customers c WHERE c.id = shop_orders.customer_id)),
            customer_account_phone = COALESCE(NULLIF(customer_account_phone, ''), (SELECT c.phone FROM customers c WHERE c.id = shop_orders.customer_id))
        WHERE customer_id IS NOT NULL
      `);

      await this._r(`
        CREATE TABLE IF NOT EXISTS order_timeline (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          stage TEXT NOT NULL,
          label TEXT NOT NULL,
          status TEXT,
          note TEXT NOT NULL DEFAULT '',
          actor_id TEXT,
          actor_name TEXT NOT NULL DEFAULT '',
          actor_role TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          UNIQUE(order_id, stage)
        )
      `);
      await this._r(`
        CREATE INDEX IF NOT EXISTS idx_order_timeline_order ON order_timeline(order_id, created_at)
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS order_notifications (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          stage TEXT NOT NULL,
          template TEXT NOT NULL,
          status TEXT NOT NULL,
          channel TEXT NOT NULL DEFAULT 'whatsapp',
          phone TEXT NOT NULL DEFAULT '',
          message TEXT NOT NULL,
          provider TEXT NOT NULL DEFAULT '',
          provider_message_id TEXT NOT NULL DEFAULT '',
          error TEXT NOT NULL DEFAULT '',
          attempts INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          sent_at INTEGER,
          UNIQUE(order_id, stage)
        )
      `);
      await this._r(`
        CREATE INDEX IF NOT EXISTS idx_order_notifications_order ON order_notifications(order_id, created_at)
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS order_prep_items (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          product_id TEXT NOT NULL,
          name TEXT NOT NULL DEFAULT '',
          qty INTEGER NOT NULL DEFAULT 0,
          picked_qty INTEGER NOT NULL DEFAULT 0,
          packed_qty INTEGER NOT NULL DEFAULT 0,
          note TEXT NOT NULL DEFAULT '',
          updated_at INTEGER NOT NULL,
          UNIQUE(order_id, product_id)
        )
      `);
      await this._r(`
        CREATE TABLE IF NOT EXISTS order_reviews (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          product_id TEXT NOT NULL,
          product_name TEXT NOT NULL DEFAULT '',
          customer_id TEXT NOT NULL,
          rating INTEGER NOT NULL,
          comment TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(order_id, product_id)
        )
      `);
      // Pengosongan sekali seluruh data operasional bersama Kasir/Gudang.
      // Data login staf dan akun pelanggan sengaja dipertahankan.
      if (!(await this.kvGet("business_data_reset_2026_12_20"))) {
        for (const table of [
          "purchase_receipt_attachments", "purchase_receipt_items", "purchase_receipts",
          "order_prep_items", "order_notifications", "order_timeline",
          "order_reviews", "shop_orders", "pos_sales", "catalog"
        ]) await this._r(`DELETE FROM ${table}`);
        await this.kvPut("business_data_reset_2026_12_20", true);
      }

      await this.seedOwner();
      await this.syncConfiguredStaffRoles();
  }

  async seedOwner() {
    const email = normalizeEmail(this.env.INITIAL_OWNER_EMAIL || "admin@tokotani.id");
    const now = Date.now();

    // Prioritaskan akun pemilik yang ditetapkan konfigurasi, meskipun database
    // sudah berisi akun ber-role owner lain. Jika tidak, email pemilik utama
    // bisa tetap ber-role karyawan dan API /api/auth/me menampilkan profil salah.
    const configuredOwner = (await this._q("SELECT id, role FROM users WHERE lower(email) = ? LIMIT 1", email))[0];
    if (configuredOwner) {
      if (configuredOwner.role !== "owner") {
        await this._r("UPDATE users SET role = 'owner', updated_at = ? WHERE id = ?", now, configuredOwner.id);
      }
      return;
    }

    // Jangan membuat akun pemilik duplikat bila sudah ada pemilik terdaftar.
    const existing = await this._q("SELECT id FROM users WHERE role = 'owner' LIMIT 1");
    if (existing.length) return;

    const password = this.env.INITIAL_OWNER_PASSWORD || "admin123";
    await this._r(
      `INSERT INTO users (id, name, email, password_hash, role, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'owner', 1, ?, ?)`,
      "usr_owner",
      cleanText(this.env.INITIAL_OWNER_NAME || "Pemilik Toko", 100),
      email,
      await hashPassword(password),
      now,
      now,
    );
  }

  async syncConfiguredStaffRoles() {
    const now = Date.now();
    for (const [email, role] of Object.entries(STAFF_EMAIL_ROLE_MAP)) {
      await this._r(
        "UPDATE users SET role = ?, updated_at = ? WHERE lower(email) = ? AND role <> ?",
        role,
        now,
        email,
        role,
      );
    }
  }

  async authenticate(email, password) {
    const row = (await this.q("SELECT * FROM users WHERE email = ? LIMIT 1", normalizeEmail(email)))[0];
    if (!row || !row.active) return { ok: false, error: "Email atau password salah." };
    const valid = await verifyPassword(password, row.password_hash);
    if (!valid) return { ok: false, error: "Email atau password salah." };
    return { ok: true, user: publicUser(row) };
  }

  async createSession(userId, requestId = null) {
    if (requestId) logStage("customer_register", "CREATE_SESSION", requestId);
    const token = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const tokenHash = await sha256Hex(token);
    const now = Date.now();
    await this.r(
      "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      tokenHash,
      userId,
      now,
      now + SESSION_TTL_MS,
    );
    await this.r("DELETE FROM sessions WHERE expires_at <= ?", now);
    return token;
  }

  async getSession(token) {
    if (!token) return null;
    const tokenHash = await sha256Hex(token);
    const now = Date.now();
    const row = (await this.q(
        `SELECT u.* FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1
         LIMIT 1`,
        tokenHash,
        now,
      ))[0];
    if (row) return publicUser(row);

    const customer = (await this.q(
        `SELECT c.* FROM sessions s
         JOIN customers c ON c.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ? AND c.active = 1
         LIMIT 1`,
        tokenHash,
        now,
      ))[0];
    return customer ? publicCustomer(customer) : null;
  }

  async destroySession(token) {
    if (!token) return;
    await this.r(
      "DELETE FROM sessions WHERE token_hash = ?",
      await sha256Hex(token),
    );
  }

  async listEmployees() {
    return await this.q("SELECT * FROM users WHERE role <> 'owner' ORDER BY created_at DESC")
      .map(publicUser);
  }

  async findUser(id) {
    return (await this.q("SELECT * FROM users WHERE id = ? LIMIT 1", id))[0];
  }

  async createEmployee(input) {
    const name = cleanText(input.name, 100);
    const email = normalizeEmail(input.email);
    const password = typeof input.password === "string" ? input.password : "";
    const role = input.role;

    if (name.length < 2) return { ok: false, error: "Nama lengkap minimal 2 karakter." };
    if (!isValidEmail(email)) return { ok: false, error: "Email tidak valid." };
    if (password.length < 8) return { ok: false, error: "Password minimal 8 karakter." };
    if (role !== "cashier" && role !== "warehouse") {
      return { ok: false, error: "Role harus Kasir atau Gudang." };
    }
    if (await this.findUserByEmail(email)) {
      return { ok: false, error: "Email sudah terdaftar." };
    }

    const id = crypto.randomUUID();
    const now = Date.now();
    await this.r(
      `INSERT INTO users (id, name, email, password_hash, role, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      id,
      name,
      email,
      await hashPassword(password),
      role,
      now,
      now,
    );
    return { ok: true, user: publicUser(await this.findUser(id)) };
  }

  async findUserByEmail(email) {
    return (await this.q("SELECT * FROM users WHERE email = ? LIMIT 1", normalizeEmail(email)))[0];
  }

  async updateEmployee(id, input) {
    const row = await this.findUser(id);
    if (!row || row.role === "owner") return { ok: false, error: "Karyawan tidak ditemukan." };

    const name = input.name === undefined ? row.name : cleanText(input.name, 100);
    const email = input.email === undefined ? row.email : normalizeEmail(input.email);
    const role = input.role === undefined ? row.role : input.role;
    const active = input.active === undefined ? row.active : input.active ? 1 : 0;

    if (name.length < 2) return { ok: false, error: "Nama lengkap minimal 2 karakter." };
    if (!isValidEmail(email)) return { ok: false, error: "Email tidak valid." };
    if (role !== "cashier" && role !== "warehouse") {
      return { ok: false, error: "Role harus Kasir atau Gudang." };
    }
    const duplicate = await this.findUserByEmail(email);
    if (duplicate && duplicate.id !== id) return { ok: false, error: "Email sudah terdaftar." };

    let passwordHash = row.password_hash;
    if (input.password !== undefined && input.password !== "") {
      if (String(input.password).length < 8) {
        return { ok: false, error: "Password minimal 8 karakter." };
      }
      passwordHash = await hashPassword(String(input.password));
    }

    await this.r(
      `UPDATE users SET name = ?, email = ?, role = ?, active = ?, password_hash = ?, updated_at = ?
       WHERE id = ?`,
      name,
      email,
      role,
      active,
      passwordHash,
      Date.now(),
      id,
    );
    if (!active) {
      await this.r("DELETE FROM sessions WHERE user_id = ?", id);
    }
    return { ok: true, user: publicUser(await this.findUser(id)) };
  }

  async deleteEmployee(id) {
    const row = await this.findUser(id);
    if (!row || row.role === "owner") return { ok: false, error: "Karyawan tidak ditemukan." };
    await this.r("DELETE FROM sessions WHERE user_id = ?", id);
    await this.r("DELETE FROM users WHERE id = ?", id);
    return { ok: true };
  }

  async log(actor, action, detail, requestId = null) {
    if (requestId) logStage("customer_register", "ACTIVITY_LOG", requestId, { action });
    await this.r(
      `INSERT INTO activity_log (actor_id, actor_name, action, detail, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      actor ? actor.id : null,
      actor ? actor.name : "Sistem",
      action,
      detail ? String(detail).slice(0, 300) : null,
      Date.now(),
    );
  }

  async listActivity(limit = 20) {
    return await this.q(
        "SELECT * FROM activity_log ORDER BY created_at DESC LIMIT ?",
        Math.min(Math.max(Number(limit) || 20, 1), 100),
      );
  }

  /* ------------------------------------------------------------------ */
  /* Customer (Toko) — akun, katalog, dan pesanan                       */
  /* ------------------------------------------------------------------ */

  async updateCustomerProfile(customerId, input = {}) {
    const id = String(customerId || "");
    const name = cleanText(input.name, 100);
    const email = normalizeEmail(input.email);
    const whatsapp = normalizeWhatsapp(input.phone);
    if (name.length < 2) return { ok: false, error: "Nama minimal 2 karakter." };
    if (!isValidEmail(email)) return { ok: false, error: "Format email tidak valid." };
    if (!whatsapp.ok) return { ok: false, error: whatsapp.error };

    const current = (await this.q("SELECT id FROM customers WHERE id = ? LIMIT 1", id))[0];
    if (!current) return { ok: false, error: "Akun pelanggan tidak ditemukan." };
    const customerEmail = await this.findCustomerByEmail(email);
    if (customerEmail && customerEmail.id !== id) return { ok: false, error: "Email sudah digunakan akun lain." };
    if (await this.findUserByEmail(email)) return { ok: false, error: "Email sudah digunakan akun staf." };

    const phone = whatsapp.value;
    const phoneKey = phoneIdentity(phone);
    const phoneConflict = (await this.q(
      "SELECT id FROM customers WHERE phone_key = ? AND id <> ? LIMIT 1", phoneKey, id
    ))[0];
    const legacyConflict = (await this.q(
      "SELECT id, phone FROM customers WHERE id <> ? AND (phone_key IS NULL OR phone_key = '')", id
    )).some((row) => phoneIdentity(row.phone) === phoneKey);
    if (phoneConflict || legacyConflict) return { ok: false, error: "Nomor telepon sudah digunakan akun lain." };

    try {
      await this.r(
        "UPDATE customers SET name = ?, email = ?, phone = ?, phone_key = ?, updated_at = ? WHERE id = ?",
        name, email, phone, phoneKey || null, Date.now(), id
      );
    } catch (error) {
      const message = String((error && error.message) || "");
      if (/UNIQUE constraint failed: customers\.email/.test(message)) {
        return { ok: false, error: "Email sudah digunakan akun lain." };
      }
      if (/UNIQUE constraint failed: customers\.phone_key/.test(message)) {
        return { ok: false, error: "Nomor telepon sudah digunakan akun lain." };
      }
      throw error;
    }
    const row = (await this.q("SELECT * FROM customers WHERE id = ? LIMIT 1", id))[0];
    return { ok: true, customer: publicCustomer(row) };
  }

  async changeCustomerPassword(customerId, oldPassword, newPassword) {
    const id = String(customerId || "");
    const row = (await this.q("SELECT * FROM customers WHERE id = ? AND active = 1 LIMIT 1", id))[0];
    if (!row) return { ok: false, error: "Akun pelanggan tidak ditemukan." };
    const now = Date.now();
    await this.r("DELETE FROM customer_password_attempts WHERE attempted_at < ?", now - 15 * 60 * 1000);
    const recentAttempts = (await this.q(
      "SELECT COUNT(*) AS total FROM customer_password_attempts WHERE customer_id = ? AND attempted_at >= ?",
      id, now - 15 * 60 * 1000
    ))[0];
    if (Number(recentAttempts && recentAttempts.total) >= 5) {
      return { ok: false, error: "Terlalu banyak percobaan. Coba kembali setelah 15 menit." };
    }
    if (typeof oldPassword !== "string" || !oldPassword || !(await verifyPassword(oldPassword, row.password_hash))) {
      await this.r("INSERT INTO customer_password_attempts (customer_id, attempted_at) VALUES (?, ?)", id, now);
      return { ok: false, error: "Password lama tidak sesuai." };
    }
    await this.r("DELETE FROM customer_password_attempts WHERE customer_id = ?", id);
    if (!isStrongPassword(newPassword)) {
      return { ok: false, error: "Password baru minimal 8 karakter dan harus memuat huruf besar, huruf kecil, angka, serta simbol." };
    }
    if (oldPassword === newPassword) return { ok: false, error: "Password baru harus berbeda dari password lama." };
    const passwordHash = await hashPassword(newPassword);
    await this.r(
      "UPDATE customers SET password_hash = ?, updated_at = ? WHERE id = ?",
      passwordHash, Date.now(), id
    );
    return { ok: true };
  }

  async createSupportTicket(customer, input = {}) {
    const categories = ["Pesanan belum diterima", "Pesanan terlambat", "Produk tidak sesuai", "Produk rusak atau kurang", "Pembayaran bermasalah", "Status pesanan tidak diperbarui", "Kendala pengembalian atau pembatalan pesanan", "Kendala akun", "Kendala lainnya"];
    const category = cleanText(input.category, 100);
    const subject = cleanText(input.subject, 120);
    const description = cleanText(input.description, 5000);
    if (!categories.includes(category)) return { ok: false, error: "Kategori laporan tidak valid." };
    if (subject.length < 5) return { ok: false, error: "Subjek laporan minimal 5 karakter." };
    if (description.length < 10) return { ok: false, error: "Deskripsi laporan minimal 10 karakter." };

    let orderId = "";
    let orderCode = "";
    if (input.orderId) {
      const order = (await this.q(
        "SELECT id, code FROM shop_orders WHERE (id = ? OR code = ?) AND customer_id = ? LIMIT 1",
        String(input.orderId), String(input.orderId), customer.id
      ))[0];
      if (!order) return { ok: false, error: "Pesanan tidak ditemukan pada akun Anda." };
      orderId = order.id;
      orderCode = order.code;
    }

    let attachmentData = "";
    let attachmentMime = "";
    let attachmentName = "";
    if (input.attachment && typeof input.attachment === "object") {
      const mime = String(input.attachment.mimeType || "");
      const data = String(input.attachment.dataBase64 || "");
      const name = cleanText(input.attachment.name, 120);
      if (!["image/jpeg", "image/png", "image/webp"].includes(mime) ||
          data.length > 2800000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
        return { ok: false, error: "Lampiran harus berupa JPG, PNG, atau WebP maksimal 2 MB." };
      }
      let bytes;
      try { bytes = base64ToBytes(data); } catch { return { ok: false, error: "Isi lampiran tidak valid." }; }
      if (bytes.length > 2 * 1024 * 1024) return { ok: false, error: "Ukuran lampiran maksimal 2 MB." };
      const signatureOk = mime === "image/jpeg"
        ? bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
        : mime === "image/png"
          ? bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
          : bytes.length > 12 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
      if (!signatureOk) return { ok: false, error: "Isi file tidak sesuai dengan tipe gambar." };
      attachmentData = data;
      attachmentMime = mime;
      attachmentName = name || "lampiran";
    }

    const id = "tkt_" + crypto.randomUUID();
    const code = "MRT-" + new Date().getFullYear() + "-" + crypto.randomUUID().slice(0, 8).toUpperCase();
    const now = Date.now();
    await this.r(
      `INSERT INTO support_tickets
       (id, code, customer_id, order_id, order_code, category, subject, description, status, attachment_data, attachment_mime, attachment_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'menunggu_ditinjau', ?, ?, ?, ?, ?)`,
      id, code, customer.id, orderId || null, orderCode, category, subject, description,
      attachmentData, attachmentMime, attachmentName, now, now
    );
    await this.r(
      `INSERT INTO support_ticket_messages
       (id, ticket_id, sender_id, sender_role, sender_name, message, message_type, created_at)
       VALUES (?, ?, ?, 'customer', ?, ?, 'message', ?)`,
      "msg_" + crypto.randomUUID(), id, customer.id, customer.name, description, now
    );
    return { ok: true, ticket: await this.getSupportTicket(id, customer.id, false) };
  }

  async getSupportAttachment(id, customerId = "", staff = false) {
    const row = (await this.q(
      "SELECT customer_id, attachment_data, attachment_mime, attachment_name FROM support_tickets WHERE id = ? LIMIT 1",
      String(id)
    ))[0];
    if (!row || (!staff && row.customer_id !== customerId) || !row.attachment_data) return null;
    return { dataBase64: row.attachment_data, mimeType: row.attachment_mime, name: row.attachment_name };
  }

  async getSupportTicket(id, customerId = "", staff = false) {
    const row = (await this.q(
      `SELECT t.id, t.code, t.customer_id, t.order_id, t.order_code, t.category, t.subject, t.description,
              t.status, t.rejection_reason, t.attachment_mime, t.attachment_name, t.created_at, t.updated_at,
              c.name AS customer_name, c.email AS customer_email, c.phone AS customer_phone
       FROM support_tickets t LEFT JOIN customers c ON c.id = t.customer_id
       WHERE t.id = ? LIMIT 1`,
      String(id)
    ))[0];
    if (!row || (!staff && row.customer_id !== customerId)) return null;
    const messages = await this.q(
      "SELECT id, sender_role, sender_name, message, message_type, created_at FROM support_ticket_messages WHERE ticket_id = ? ORDER BY created_at ASC",
      row.id
    );
    return { ...row, messages };
  }

  async listSupportTickets(customerId = "", staff = false) {
    const rows = staff
      ? await this.q(`SELECT t.id, t.code, t.customer_id, t.order_id, t.order_code, t.category, t.subject, t.description,
          t.status, t.rejection_reason, t.created_at, t.updated_at, c.name AS customer_name, c.email AS customer_email
          FROM support_tickets t LEFT JOIN customers c ON c.id = t.customer_id
          ORDER BY t.updated_at DESC LIMIT 300`)
      : await this.q("SELECT id, code, customer_id, order_id, order_code, category, subject, description, status, rejection_reason, created_at, updated_at FROM support_tickets WHERE customer_id = ? ORDER BY updated_at DESC LIMIT 100", customerId);
    return rows;
  }

  async addSupportMessage(ticketId, actor, message) {
    const text = cleanText(message, 3000);
    if (text.length < 2) return { ok: false, error: "Balasan minimal 2 karakter." };
    const row = (await this.q("SELECT * FROM support_tickets WHERE id = ? LIMIT 1", String(ticketId)))[0];
    if (!row || (actor.role === "customer" && row.customer_id !== actor.id)) {
      return { ok: false, error: "Laporan tidak ditemukan." };
    }
    if (row.status === "selesai" || row.status === "ditolak") {
      return { ok: false, error: "Laporan yang sudah ditutup tidak menerima balasan." };
    }
    const now = Date.now();
    await this.r(
      `INSERT INTO support_ticket_messages
       (id, ticket_id, sender_id, sender_role, sender_name, message, message_type, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'message', ?)`,
      "msg_" + crypto.randomUUID(), row.id, actor.id, actor.role, actor.name, text, now
    );
    const nextStatus = actor.role === "customer" ? "menunggu_ditinjau" : "menunggu_informasi_pelanggan";
    await this.r("UPDATE support_tickets SET status = ?, updated_at = ? WHERE id = ?", nextStatus, now, row.id);
    return { ok: true, ticket: await this.getSupportTicket(row.id, actor.id, actor.role !== "customer") };
  }

  async updateSupportTicketStatus(ticketId, actor, status, reason = "") {
    const allowed = ["menunggu_ditinjau", "sedang_diproses", "menunggu_informasi_pelanggan", "selesai", "ditolak"];
    if (!allowed.includes(status)) return { ok: false, error: "Status laporan tidak valid." };
    const row = (await this.q("SELECT * FROM support_tickets WHERE id = ? LIMIT 1", String(ticketId)))[0];
    if (!row) return { ok: false, error: "Laporan tidak ditemukan." };
    const rejectionReason = status === "ditolak" ? cleanText(reason, 500) : "";
    if (status === "ditolak" && rejectionReason.length < 5) return { ok: false, error: "Alasan penolakan wajib diisi minimal 5 karakter." };
    const now = Date.now();
    await this.r("UPDATE support_tickets SET status = ?, rejection_reason = ?, updated_at = ? WHERE id = ?", status, rejectionReason, now, row.id);
    await this.r(
      `INSERT INTO support_ticket_messages
       (id, ticket_id, sender_id, sender_role, sender_name, message, message_type, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'status', ?)`,
      "msg_" + crypto.randomUUID(), row.id, actor.id, actor.role, actor.name,
      "Status laporan diperbarui menjadi " + status + (rejectionReason ? ". Alasan: " + rejectionReason : ""), now
    );
    return { ok: true, ticket: await this.getSupportTicket(row.id, "", true) };
  }

  async findCustomerByEmail(email) {
    return (await this.q("SELECT * FROM customers WHERE email = ? LIMIT 1", normalizeEmail(email)))[0];
  }

  /** Cek duplikasi akun untuk validasi frontend; registerCustomer tetap otoritatif. */
  async checkCustomerAvailability(input = {}, requestId = null) {
    const email = normalizeEmail(input.email);
    const whatsapp = normalizeWhatsapp(input.phone);
    if (requestId) logStage("customer_availability", "CHECK_EMAIL", requestId);
    const emailTaken = email ? Boolean(await this.findCustomerByEmail(email)) : false;
    if (requestId) logStage("customer_availability", "CHECK_PHONE", requestId);
    const phoneTaken = whatsapp.ok
      ? (await this.phoneKeyTaken(phoneIdentity(whatsapp.value))) || (await this.legacyPhoneTaken(whatsapp.value))
      : false;
    return { emailTaken, phoneTaken };
  }

  async phoneKeyTaken(phoneKey) {
    if (!phoneKey) return false;
    return Boolean(
      (await this.q("SELECT id FROM customers WHERE phone_key = ? LIMIT 1", phoneKey))[0],
    );
  }

  /** Baris lama/offline bisa belum punya phone_key; bandingkan bentuk kanoniknya. */
  async legacyPhoneTaken(phone) {
    const key = phoneIdentity(phone);
    if (!key) return false;
    const rows = await this.q("SELECT phone FROM customers WHERE phone_key IS NULL OR phone_key = ''");
    return rows.some((row) => phoneIdentity(row.phone) === key);
  }

  async registerCustomer(input, requestId = null) {
    if (requestId) logStage("customer_register", "VALIDATE_INPUT", requestId);
    const name = cleanText(input.name, 100);
    const email = normalizeEmail(input.email);
    const whatsapp = normalizeWhatsapp(input.phone);
    const password = typeof input.password === "string" ? input.password : "";

    if (name.length < 2) return { ok: false, error: "Nama lengkap minimal 2 karakter." };
    if (!isValidEmail(email)) {
      return { ok: false, error: "Format email tidak valid. Gunakan format nama@domain.com." };
    }
    if (!whatsapp.ok) return { ok: false, error: whatsapp.error };
    if (!isStrongPassword(password)) {
      return {
        ok: false,
        error: "Password kurang kuat. Gunakan minimal 8 karakter dengan huruf kapital, huruf kecil, angka, dan karakter spesial.",
      };
    }

    const passwordHash = await hashPassword(password);
    // blockConcurrencyWhile membuat pemeriksaan dan penyisipan berjalan atomik:
    // dua pendaftaran bersamaan tidak dapat memakai email/nomor yang sama.
    return this._locked(() =>
      this.insertCustomerLocked({
        name,
        email,
        whatsapp,
        phoneKey: phoneIdentity(whatsapp.value),
        passwordHash,
        requestId,
      }),
    );
  }

  async insertCustomerLocked({ name, email, whatsapp, phoneKey, passwordHash, requestId = null }) {
    if (requestId) logStage("customer_register", "CHECK_EMAIL", requestId);
    if (await this.findUserByEmail(email)) {
      return { ok: false, error: "Email tersebut dipakai akun staf. Gunakan email lain." };
    }
    const emailTaken = Boolean(await this.findCustomerByEmail(email));
    if (requestId) logStage("customer_register", "CHECK_PHONE", requestId);
    const phoneTaken = (await this.phoneKeyTaken(phoneKey)) || (await this.legacyPhoneTaken(whatsapp.value));
    if (emailTaken && phoneTaken) {
      return {
        ok: false,
        error: "Email dan nomor telepon sudah terdaftar. Silakan gunakan email dan nomor lain, atau masuk ke akun Anda.",
      };
    }
    if (emailTaken) {
      return {
        ok: false,
        error: "Email sudah terdaftar. Silakan gunakan email lain atau masuk ke akun Anda.",
      };
    }
    if (phoneTaken) {
      return { ok: false, error: "Nomor telepon sudah terdaftar. Silakan gunakan nomor lain." };
    }

    const id = "cus_" + crypto.randomUUID();
    const now = Date.now();
    if (requestId) logStage("customer_register", "CREATE_CUSTOMER", requestId);
    try {
      await this.r(
        `INSERT INTO customers (id, name, email, phone, phone_key, password_hash, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        id,
        name,
        email,
        whatsapp.value,
        phoneKey || null,
        passwordHash,
        now,
        now,
      );
    } catch (error) {
      const message = String((error && error.message) || "");
      if (/UNIQUE constraint failed: customers\.email/.test(message)) {
        return {
          ok: false,
          error: "Email sudah terdaftar. Silakan gunakan email lain atau masuk ke akun Anda.",
        };
      }
      if (/UNIQUE constraint failed: customers\.phone_key/.test(message)) {
        return { ok: false, error: "Nomor telepon sudah terdaftar. Silakan gunakan nomor lain." };
      }
      throw error;
    }
    return { ok: true, customer: publicCustomer(await this.findCustomerByEmail(email)) };
  }

  async authenticateCustomer(email, password) {
    const row = await this.findCustomerByEmail(email);
    if (!row || !row.active) return { ok: false, error: "Email atau password salah." };
    const valid = await verifyPassword(password, row.password_hash);
    if (!valid) return { ok: false, error: "Email atau password salah." };
    return { ok: true, customer: publicCustomer(row) };
  }

  async getStorefrontBanners() {
    await this.r("CREATE TABLE IF NOT EXISTS storefront_banners (id TEXT PRIMARY KEY, data TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0)");
    const rows = await this.q("SELECT data FROM storefront_banners ORDER BY sort_order ASC");
    if (!rows.length && !(await this.kvGet("storefront_banners_initialized"))) {
      return [
        { id: "default-nataru", title: "Selamat Natal dan Tahun Baru", alt: "Poster Selamat Natal dan Tahun Baru dari Toko Pertanian MERTANI", image: "/toko/assets/banner-selamat-nataru.png", link: "", active: true },
        { id: "default-produk-baru", title: "Produk Baru", alt: "Poster produk baru Toko Pertanian MERTANI", image: "/toko/assets/banner-produk-baru.png", link: "", active: true },
        { id: "default-sale", title: "Promo Akhir Tahun", alt: "Banner promosi Toko Pertanian MERTANI", image: "/toko/assets/banner-end-year-sale.png", link: "", active: true },
      ];
    }
    return rows.map((row) => { try { return JSON.parse(row.data); } catch { return null; } }).filter(Boolean);
  }

  async setStorefrontBanners(banners) {
    await this.r("CREATE TABLE IF NOT EXISTS storefront_banners (id TEXT PRIMARY KEY, data TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0)");
    await this.r("DELETE FROM storefront_banners");
    for (const [index, banner] of banners.entries()) {
      await this.r("INSERT INTO storefront_banners (id, data, sort_order) VALUES (?, ?, ?)", banner.id, JSON.stringify(banner), index);
    }
    await this.kvPut("storefront_banners_initialized", true);
    return banners;
  }


  async refreshDemoProductImages() {
    const catalog = await this.getCatalog();
    let changed = false;
    const products = catalog.products.map((product) => {
      // Only refresh seeded demo products. Never touch manually managed products.
      if (product.isDemo !== true) return product;
      const image = demoProductImage(product.name);
      const match = String(product.id || "").match(/^DEMO-PRD-(\d{3})$/);
      const number = match ? Number(match[1]) : 0;
      // Restore the original demo promo set if its promo metadata was lost.
      // Promo products are the first three items in categories 3, 6, 7, and 8.
      const promoIds = new Set([21, 22, 23, 51, 52, 53, 61, 62, 63, 71, 72, 73]);
      let promoFields = {};
      if (promoIds.has(number)) {
        const originalPrice = Number(product.originalPrice) > Number(product.price)
          ? Number(product.originalPrice)
          : Number(product.price);
        const promoPrice = Math.round(originalPrice * 0.9 / 100) * 100;
        promoFields = {
          price: promoPrice,
          originalPrice,
          discountLabel: "Promo MERTANI",
          isPromo: true
        };
      }
      const needsPromoRepair = promoIds.has(number) && (
        product.isPromo !== true ||
        !(Number(product.originalPrice) > Number(product.price)) ||
        !product.discountLabel
      );
      if (product.image === image && !needsPromoRepair) return product;
      changed = true;
      return { ...product, image, ...promoFields };
    });
    if (!changed) return catalog;
    const result = await this.setCatalog(products);
    return result.ok ? { products: result.products, updatedAt: Date.now() } : catalog;
  }

  async seedDemoData() {
    const categories = [
      { name: "Produk Pertanian", image: "/toko/assets/categories/pestisida.jpg", products: [
        ["Herbisida Sistemik 1 Liter",78000,"botol"],["Insektisida Pertanian 100 ml",32000,"botol"],["Fungisida Protektif 250 gram",46000,"pack"],["Perekat Perata Tanaman 100 ml",18000,"botol"],["Nutrisi Daun Tanaman 500 ml",35000,"botol"],["Kapur Pertanian 5 kg",22000,"karung"],["Mulsa Plastik Hitam Perak 1 kg",58000,"roll"],["Perangkap Serangga Kuning 10 lembar",15000,"pack"],["ZPT Perangsang Akar 100 ml",27000,"botol"],["Media Tanam Siap Pakai 5 kg",24000,"karung"]
      ]},
      { name: "Pupuk", image: "/toko/assets/categories/pupuk.jpg", products: [
        ["Pupuk NPK 16-16-16 1 kg",18000,"kg"],["Pupuk Urea 1 kg",12000,"kg"],["Pupuk KCl 1 kg",16000,"kg"],["Pupuk SP-36 1 kg",14000,"kg"],["Pupuk Organik Granul 5 kg",28000,"karung"],["Pupuk Kompos 5 kg",22000,"karung"],["Pupuk ZA 1 kg",11000,"kg"],["Pupuk Dolomit 5 kg",19000,"karung"],["Pupuk MKP 250 gram",26000,"pack"],["Pupuk Gandasil B 100 gram",14000,"pack"]
      ]},
      { name: "Benih dan Bibit", image: "/toko/assets/categories/benih.jpg", products: [
        ["Benih Cabai Rawit 10 gram",18000,"pack"],["Benih Tomat 10 gram",12000,"pack"],["Benih Mentimun 10 gram",11000,"pack"],["Benih Kangkung 100 gram",15000,"pack"],["Benih Bayam 100 gram",14000,"pack"],["Benih Jagung Manis 250 gram",28000,"pack"],["Benih Padi Inpari 1 kg",24000,"kg"],["Bibit Terong Ungu",5000,"batang"],["Bibit Pepaya California",12000,"batang"],["Bibit Jeruk Siam",25000,"batang"]
      ]},
      { name: "Peralatan Pertanian", image: "/toko/assets/categories/alat-pertanian.jpg", products: [
        ["Cangkul Baja Gagang Kayu",65000,"pcs"],["Sekop Taman Serbaguna",42000,"pcs"],["Sprayer Manual 2 Liter",48000,"pcs"],["Gunting Pangkas Tanaman",35000,"pcs"],["Selang Air 10 Meter",55000,"roll"],["Gembor Plastik 5 Liter",28000,"pcs"],["Garpu Tanam 3 Gigi",24000,"pcs"],["Hand Sprayer 16 Liter",185000,"pcs"],["Sarung Tangan Kebun",18000,"pasang"],["Tali Pengikat Tanaman 100 Meter",16000,"roll"]
      ]},
      { name: "Perlengkapan Pertanian", image: "/toko/assets/categories/alat-pertanian.jpg", products: [
        ["Polybag 15 x 20 cm isi 100",12000,"pack"],["Polybag 20 x 25 cm isi 100",18000,"pack"],["Tray Semai 105 Lubang",22000,"pcs"],["Pot Plastik Tanaman 20 cm",9000,"pcs"],["Ajir Bambu 1 Meter",1500,"batang"],["Tali Rafia 1 kg",22000,"roll"],["Jaring Pelindung Tanaman 2 x 5 m",48000,"lembar"],["Plastik UV Greenhouse 1 m",18000,"meter"],["Label Tanaman isi 20",10000,"pack"],["Ember Panen 20 Liter",35000,"pcs"]
      ]},
      { name: "Produk Peternakan", image: "/toko/assets/categories/pakan-ternak.jpg", products: [
        ["Pakan Ayam Pedaging Starter 1 kg",12500,"kg"],["Pakan Ayam Pedaging Finisher 1 kg",11500,"kg"],["Pakan Ayam Petelur 1 kg",12000,"kg"],["Konsentrat Sapi 1 kg",14500,"kg"],["Dedak Halus 5 kg",26000,"karung"],["Jagung Giling 1 kg",8500,"kg"],["Mineral Ternak 500 gram",22000,"pack"],["Vitamin Unggas 100 ml",18000,"botol"],["Pakan Kambing Pelet 1 kg",13500,"kg"],["Probiotik Ternak 100 ml",25000,"botol"]
      ]},
      { name: "Produk Perikanan", image: "/toko/assets/categories/pakan-ternak.jpg", products: [
        ["Pelet Ikan Apung 1 mm 1 kg",18000,"kg"],["Pelet Ikan Apung 2 mm 1 kg",17000,"kg"],["Pelet Ikan Tenggelam 1 kg",15000,"kg"],["Pakan Lele Starter 1 kg",19000,"kg"],["Pakan Lele Pembesaran 1 kg",14500,"kg"],["Pakan Gurami 1 kg",16500,"kg"],["Pakan Nila 1 kg",15500,"kg"],["Probiotik Kolam 100 ml",28000,"botol"],["Vitamin Ikan 100 ml",22000,"botol"],["Mineral Ikan 250 gram",18000,"pack"]
      ]},
      { name: "Produk Hewan Peliharaan", image: "/toko/assets/categories/pakan-ternak.jpg", products: [
        ["Makanan Kucing Adult 1 kg",38000,"pack"],["Makanan Kucing Kitten 500 gram",26000,"pack"],["Makanan Anjing Adult 1 kg",42000,"pack"],["Pasir Kucing Bentonite 5 Liter",32000,"pack"],["Snack Kucing 60 gram",14000,"pack"],["Pakan Burung Kicau 500 gram",18000,"pack"],["Pakan Ikan Hias 100 gram",12000,"pack"],["Vitamin Kucing 30 ml",25000,"botol"],["Shampoo Hewan 250 ml",28000,"botol"],["Suplemen Burung 30 ml",16000,"botol"]
      ]}
    ];
    const catalog = await this.getCatalog();
    const existingIds = new Set(catalog.products.map((p) => String(p.id)));
    const demoProducts = [];
    let number = 1;
    for (const category of categories) {
      for (let index = 0; index < category.products.length; index += 1) {
        const [name, basePrice, unit] = category.products[index];
        const id = "DEMO-PRD-" + String(number).padStart(3, "0");
        const promoEligible = ["Benih dan Bibit", "Produk Peternakan", "Produk Perikanan", "Produk Hewan Peliharaan"].includes(category.name);
        const isPromo = promoEligible && index < 3;
        const price = isPromo ? Math.round(basePrice * 0.9 / 100) * 100 : basePrice;
        const productImage = demoProductImage(name);
        demoProducts.push({
          id, sku: "DEMO-SKU-" + String(number).padStart(3, "0"), name, category: category.name,
          price, originalPrice: isPromo ? basePrice : null, discountLabel: isPromo ? "Promo MERTANI" : "",
          isPromo, isDemo: true, unit, stock: 15 + ((number * 7) % 36), weightGrams: unit === "kg" ? 1000 : 500,
          image: productImage, active: true, rackCategory: category.name, rackMinStock: 3,
          shelfMin: 3, baseMinStock: 3, effectiveMinStock: 3, rackCapacity: 20, shelfMax: 20
        });
        number += 1;
      }
    }
    const demoById = new Map(demoProducts.map((product) => [product.id, product]));
    const merged = [
      ...catalog.products.map((product) => {
        const refreshedDemo = demoById.get(String(product.id));
        // Refresh only the image of previously seeded demo products; preserve
        // any edits made to their names, prices, stock, and other fields.
        return refreshedDemo && product.isDemo === true
          ? {
              ...product,
              image: refreshedDemo.image,
              rackCategory: product.rackCategory || refreshedDemo.rackCategory,
              rackMinStock: product.rackMinStock ?? refreshedDemo.rackMinStock,
              shelfMin: product.shelfMin ?? refreshedDemo.shelfMin,
              baseMinStock: product.baseMinStock ?? refreshedDemo.baseMinStock,
              effectiveMinStock: product.effectiveMinStock ?? refreshedDemo.effectiveMinStock,
              rackCapacity: product.rackCapacity ?? refreshedDemo.rackCapacity,
              shelfMax: product.shelfMax ?? refreshedDemo.shelfMax
            }
          : product;
      }),
      ...demoProducts.filter((product) => !existingIds.has(product.id))
    ];
    const catalogResult = await this.setCatalog(merged);
    if (!catalogResult.ok) return catalogResult;
    const customers = [
      ["demo_customer_01","Andi Pratama","demo+andi@local.invalid","080000000101","Jl. Melati No. 12, Semarang"],
      ["demo_customer_02","Siti Rahma","demo+siti@local.invalid","080000000102","Jl. Kenanga No. 8, Semarang"],
      ["demo_customer_03","Budi Santoso","demo+budi@local.invalid","080000000103","Jl. Mawar No. 4, Ungaran"],
      ["demo_customer_04","Dewi Lestari","demo+dewi@local.invalid","080000000104","Jl. Cempaka No. 21, Demak"],
      ["demo_customer_05","Rizky Maulana","demo+rizky@local.invalid","080000000105","Jl. Anggrek No. 7, Kendal"],
      ["demo_customer_06","Nur Aisyah","demo+aisyah@local.invalid","080000000106","Jl. Flamboyan No. 5, Salatiga"],
      ["demo_customer_07","Agus Setiawan","demo+agus@local.invalid","080000000107","Jl. Teratai No. 10, Semarang"],
      ["demo_customer_08","Maya Putri","demo+maya@local.invalid","080000000108","Jl. Dahlia No. 3, Ambarawa"]
    ];
    const now = Date.now();
    const dummyHash = await hashPassword("demo-account-disabled-" + crypto.randomUUID());
    for (const [id, name, email, phone, address] of customers) {
      await this.r(
        "INSERT OR IGNORE INTO customers (id, name, email, phone, password_hash, active, created_at, updated_at, customer_type, address) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'demo', ?)",
        id, name, email, phone, dummyHash, now, now, address
      );
    }
    const paymentMethods = [["tunai","Tunai"],["transfer","Transfer Bank"],["qris","QRIS"]];
    for (let index = 0; index < 12; index += 1) {
      const first = demoProducts[(index * 5 + 2) % demoProducts.length];
      const second = demoProducts[(index * 7 + 19) % demoProducts.length];
      const items = [
        { id:first.id, sku:first.sku, name:first.name, category:first.category, price:first.price, qty:1+(index%3), unit:first.unit },
        { id:second.id, sku:second.sku, name:second.name, category:second.category, price:second.price, qty:1+(index%2), unit:second.unit }
      ];
      const subtotal = items.reduce((sum,item)=>sum+item.price*item.qty,0);
      const discount = index%4===0 ? Math.round(subtotal*0.05) : 0;
      const total = subtotal-discount;
      const payment = paymentMethods[index%paymentMethods.length];
      const customer = customers[index%customers.length];
      const createdAt = now-(index*2+1)*86400000;
      const suffix = String(index+1).padStart(3,"0");
      await this.r(
        "INSERT OR IGNORE INTO pos_sales (id, client_id, invoice, payment, payment_label, subtotal, discount, tax, total, items, cashier, source, created_at, customer_id, customer_name, customer_phone) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'Data Demo', 'demo', ?, ?, ?, ?)",
        "demo_sale_"+suffix, "demo-client-"+suffix, "DEMO-INV-"+suffix, payment[0], payment[1],
        subtotal, discount, total, JSON.stringify(items), createdAt, customer[0], customer[1], customer[3]
      );
    }
    return { ok:true, productsAdded:demoProducts.filter((p)=>!existingIds.has(p.id)).length, customersAdded:customers.length, transactionsAdded:12 };
  }

  async getCatalog() {
    const row = (await this.q("SELECT data, updated_at FROM catalog WHERE id = 1 LIMIT 1"))[0];
    if (row) {
      try {
        const parsed = JSON.parse(row.data);
        const storedProducts = (Array.isArray(parsed) ? parsed : []);
        const isSeedProduct = (p) => /^(?:PRD-20(?:0[1-9]|[1-7]\d|80)|PRD-1\d{3})$/.test(String(p && p.id || ''));
        const products = storedProducts
          .filter((product) => !isSeedProduct(product))
          .map((product) => ({ ...product, ...normalizeWeatherProductFields(product, product) }));
        if (products.length !== storedProducts.length) {
          const now = Date.now();
          await this.r(
            "INSERT OR REPLACE INTO catalog (id, data, updated_at) VALUES (1, ?, ?)",
            JSON.stringify(products), now,
          );
          return { products, updatedAt: now };
        }
        return { products, updatedAt: row.updated_at };
      } catch {
        return { products: [], updatedAt: row.updated_at };
      }
    }
    const now = Date.now(), products = [];
    await this.r(
      "INSERT OR REPLACE INTO catalog (id, data, updated_at) VALUES (1, ?, ?)",
      JSON.stringify(products), now,
    );
    return { products, updatedAt: now };
  }

  async setCatalog(inputProducts) {
    if (!Array.isArray(inputProducts)) {
      return { ok: false, error: "Data katalog tidak valid." };
    }
    const existing = new Map((await this.getCatalog()).products.map((product) => [String(product.id), product]));
    const products = inputProducts
      .filter((p) => p && p.id && p.name)
      .map((p) => {
        const old = existing.get(String(p.id));
        const rawMin = p.rackMinStock === undefined ? old?.rackMinStock : p.rackMinStock;
        return {
        id: String(p.id),
        sku: cleanText(p.sku, 60),
        name: cleanText(p.name, 160),
        category: cleanText(p.category || "Lainnya", 60) || "Lainnya",
        price: Math.max(0, Number(p.price) || 0),
        unit: cleanText(p.unit || "unit", 30) || "unit",
        stock: Math.max(0, Number(p.stock) || 0),
        weightGrams: (() => {
          const rawWeight = p.weightGrams === undefined || p.weightGrams === null || p.weightGrams === "" ? old?.weightGrams : p.weightGrams;
          return Math.max(100, Math.floor(Number(rawWeight) || 1000));
        })(),
        image: typeof p.image === "string" ? p.image.slice(0, MAX_PRODUCT_IMAGE_LENGTH) : "",
        active: p.active !== false,
        originalPrice: Number(p.originalPrice) > Number(p.price) ? Math.floor(Number(p.originalPrice)) : null,
        discountLabel: cleanText(p.discountLabel, 60),
        isPromo: p.isPromo === true && Number(p.originalPrice) > Number(p.price),
        isDemo: p.isDemo === true || String(p.id).startsWith("DEMO-PRD-"),
          rackCategory: cleanText(p.rackCategory === undefined ? old?.rackCategory : p.rackCategory, 100),
          rackMinStock: Number.isFinite(Number(rawMin)) ? Math.max(0, Math.min(1000000, Math.floor(Number(rawMin)))) : 0,
          ...normalizeWeatherProductFields(p, old || {}),
        updatedAt: Date.now(),
        };
      });
    await this.r(
      "INSERT OR REPLACE INTO catalog (id, data, updated_at) VALUES (1, ?, ?)",
      JSON.stringify(products),
      Date.now(),
    );
    return { ok: true, products };
  }

  weatherLocationKey() {
    const env = this.env || {};
    return cleanText(env.BMKG_ADM4_CODE || env.WEATHER_LOCATION_KEY || "default", 80) || "default";
  }

  weatherSnapshotFromRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      locationKey: row.location_key,
      location_key: row.location_key,
      rain_mm: Number(row.rain_mm) || 0,
      humidity_pct: Number(row.humidity_pct) || 0,
      temp_c: Number(row.temp_c) || 0,
      source: row.source || "bmkg",
      fetchedAt: new Date(row.fetched_at).toISOString(),
      fetched_at: row.fetched_at,
    };
  }

  async latestWeatherSnapshot(locationKey) {
    const row = (await this.q("SELECT * FROM weather_snapshots WHERE location_key = ? ORDER BY fetched_at DESC LIMIT 1", locationKey))[0];
    return this.weatherSnapshotFromRow(row);
  }

  async saveWeatherSnapshot(snapshot) {
    const now = Date.now();
    const id = crypto.randomUUID();
    await this.r(
      "INSERT INTO weather_snapshots (id, location_key, rain_mm, humidity_pct, temp_c, source, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id,
      snapshot.location_key || snapshot.locationKey || "default",
      Math.max(0, Number(snapshot.rain_mm) || 0),
      Math.min(100, Math.max(0, Number(snapshot.humidity_pct) || 0)),
      Number(snapshot.temp_c) || 0,
      cleanText(snapshot.source || "bmkg", 40) || "bmkg",
      now,
    );
    return this.weatherSnapshotFromRow({
      id,
      location_key: snapshot.location_key || snapshot.locationKey || "default",
      rain_mm: snapshot.rain_mm,
      humidity_pct: snapshot.humidity_pct,
      temp_c: snapshot.temp_c,
      source: snapshot.source || "bmkg",
      fetched_at: now,
    });
  }

  async recordSafetyAdjustment({ productId, oldMinStock, newMinStock, multiplier, reason, mode }) {
    const id = crypto.randomUUID();
    const now = Date.now();
    await this.r(
      "INSERT INTO safety_stock_adjustments (id, product_id, old_min_stock, new_min_stock, multiplier, reason, mode, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      String(productId),
      Math.max(0, Math.floor(Number(oldMinStock) || 0)),
      Math.max(0, Math.floor(Number(newMinStock) || 0)),
      Math.max(0, Number(multiplier) || 1),
      cleanText(reason || "", 300),
      mode === "live" ? "live" : "dry_run",
      now,
    );
    return { id, productId: String(productId), createdAt: new Date(now).toISOString() };
  }

  async listSafetyAdjustments(productId = "", limit = 50) {
    const safeLimit = Math.min(200, Math.max(1, Math.floor(Number(limit) || 50)));
    const rows = productId
      ? await this.q(
          "SELECT * FROM safety_stock_adjustments WHERE product_id = ? ORDER BY created_at DESC LIMIT ?",
          String(productId), safeLimit,
        )
      : await this.q(
          "SELECT * FROM safety_stock_adjustments ORDER BY created_at DESC LIMIT ?",
          safeLimit,
        );
    return rows.map((row) => ({
      id: row.id,
      productId: row.product_id,
      product_id: row.product_id,
      oldMinStock: row.old_min_stock,
      old_min_stock: row.old_min_stock,
      newMinStock: row.new_min_stock,
      new_min_stock: row.new_min_stock,
      multiplier: Number(row.multiplier) || 1,
      reason: row.reason || "",
      mode: row.mode || "dry_run",
      createdAt: new Date(row.created_at).toISOString(),
      created_at: row.created_at,
    }));
  }

  /**
   * Sinkronkan batas rak efektif dari cuaca terbaru.
   * Mode dry_run hanya mencatat simulasi; live memperbarui katalog.
   * Kegagalan provider tidak mengubah effective_min_stock terakhir.
   */
  async syncWeatherSafetyStock({ force = false, fetchFn } = {}) {
    const env = this.env || {};
    const mode = weatherMode(env);
    const locationKey = this.weatherLocationKey(env);
    const { products } = await this.getCatalog();
    const latest = await this.latestWeatherSnapshot(locationKey);

    if (mode === "off") {
      return { mode, weather: latest, stale: false, fetched: false, adjusted: [], skipped: true, products };
    }

    const ttlMs = weatherCacheTtlMs(env);
    const cacheFresh = latest && Date.now() - latest.fetched_at < ttlMs;
    let weatherRow = latest;
    let stale = false;
    let fetched = false;
    let error = null;

    if (force || !cacheFresh) {
      try {
        const provider = cleanText(env.WEATHER_PROVIDER || "bmkg", 30).toLowerCase() || "bmkg";
        let snapshot;
        try {
          snapshot = await fetchWeatherSnapshot({
            provider,
            adm4Code: locationKey,
            latitude: env.WEATHER_LATITUDE,
            longitude: env.WEATHER_LONGITUDE,
            fetchFn,
            apiKey: cleanText(env.BMKG_API_KEY || env.WEATHER_API_KEY || "", 200),
          });
        } catch (primaryError) {
          const allowFallback = String(env.WEATHER_FALLBACK_OPEN_METEO || "").toLowerCase() === "true";
          if (!allowFallback || provider === "openmeteo" || provider === "open-meteo") throw primaryError;
          snapshot = await fetchWeatherSnapshot({
            provider: "openmeteo",
            latitude: env.WEATHER_LATITUDE,
            longitude: env.WEATHER_LONGITUDE,
            fetchFn,
          });
        }
        weatherRow = await this.saveWeatherSnapshot(snapshot);
        fetched = true;
        stale = false;
      } catch (e) {
        error = e?.message || "Gagal mengambil cuaca";
        stale = Boolean(latest);
        weatherRow = latest;
      }
    }

    if (!weatherRow) {
      return { mode, weather: null, stale: true, fetched: false, error, adjusted: [], products };
    }

    const weather = {
      rain_mm: weatherRow.rain_mm,
      humidity_pct: weatherRow.humidity_pct,
      temp_c: weatherRow.temp_c,
    };
    const adjusted = [];
    const updated = [];
    for (const product of products) {
      const fields = normalizeWeatherProductFields(product, product);
      const oldEffective = fields.effectiveMinStock;
      const result = calculateWeatherSafetyStock({
        cropType: fields.cropType,
        sensitivity: fields.weatherSensitivity,
        baseMinStock: fields.baseMinStock,
        rackCapacity: fields.rackCapacity,
        maxWeatherMultiplier: fields.maxWeatherMultiplier,
        manualOverrideMinStock: fields.manualOverrideMinStock,
        weatherOverrideExpiresAt: fields.weatherOverrideExpiresAt,
        currentMinStock: oldEffective,
        lastAdjustedAt: fields.lastWeatherAdjustedAt,
        weather,
      });
      if (result.effectiveMinStock === oldEffective) { updated.push(product); continue; }
      const record = await this.recordSafetyAdjustment({
        productId: product.id,
        oldMinStock: oldEffective,
        newMinStock: result.effectiveMinStock,
        multiplier: result.multiplier,
        reason: result.reasonLabel || result.reason,
        mode,
      });
      adjusted.push({
        id: record.id,
        productId: product.id,
        productName: product.name,
        oldMinStock: oldEffective,
        old_min_stock: oldEffective,
        newMinStock: result.effectiveMinStock,
        new_min_stock: result.effectiveMinStock,
        multiplier: result.multiplier,
        reason: result.reasonLabel || result.reason,
        mode,
      });
      if (mode !== "live") { updated.push(product); continue; }
      updated.push({
        ...product,
        ...fields,
        effectiveMinStock: result.effectiveMinStock,
        weatherMultiplier: result.multiplier,
        lastWeatherReason: result.reasonLabel || result.reason,
        lastWeatherAdjustedAt: new Date().toISOString(),
      });
    }

    let savedProducts = products;
    if (mode === "live" && adjusted.length) {
      const saved = await this.setCatalog(updated);
      if (saved.ok) savedProducts = saved.products;
    }

    return { mode, weather: weatherRow, stale, fetched, error, adjusted, products: savedProducts };
  }

  async purchaseFromRow(row, includeItems = false) {
    if (!row) return null;
    const base = {
      id: row.id,
      receiptNumber: row.receipt_number,
      receipt_number: row.receipt_number,
      supplierName: row.supplier_name || "",
      supplier_name: row.supplier_name || "",
      purchaseDate: row.purchase_date || "",
      purchase_date: row.purchase_date || "",
      paymentMethod: row.payment_method || "transfer",
      payment_method: row.payment_method || "transfer",
      paymentReference: row.payment_reference || "",
      payment_reference: row.payment_reference || "",
      paymentDate: row.payment_date || "",
      payment_date: row.payment_date || "",
      subtotalAmount: Number(row.subtotal_amount) || 0,
      subtotal_amount: Number(row.subtotal_amount) || 0,
      discountAmount: Number(row.discount_amount) || 0,
      discount_amount: Number(row.discount_amount) || 0,
      taxAmount: Number(row.tax_amount) || 0,
      tax_amount: Number(row.tax_amount) || 0,
      shippingAmount: Number(row.shipping_amount) || 0,
      shipping_amount: Number(row.shipping_amount) || 0,
      totalAmount: Number(row.total_amount) || 0,
      total_amount: Number(row.total_amount) || 0,
      paidAmount: Number(row.paid_amount) || 0,
      paid_amount: Number(row.paid_amount) || 0,
      status: row.status || "draft",
      notes: row.notes || "",
      rejectionReason: row.rejection_reason || "",
      rejection_reason: row.rejection_reason || "",
      createdBy: row.created_by || "",
      created_by: row.created_by || "",
      createdByName: row.created_by_name || "",
      created_by_name: row.created_by_name || "",
      verifiedBy: row.verified_by || "",
      verified_by: row.verified_by || "",
      verifiedByName: row.verified_by_name || "",
      verified_by_name: row.verified_by_name || "",
      verifiedAt: row.verified_at ? new Date(row.verified_at).toISOString() : null,
      verified_at: row.verified_at || null,
      stockAppliedAt: row.stock_applied_at ? new Date(row.stock_applied_at).toISOString() : null,
      stock_applied_at: row.stock_applied_at || null,
      stockApplied: Boolean(row.stock_applied_at),
      createdAt: new Date(row.created_at).toISOString(),
      created_at: row.created_at,
      updatedAt: new Date(row.updated_at).toISOString(),
      updated_at: row.updated_at,
    };
    if (!includeItems) return base;
    const items = await this.q("SELECT * FROM purchase_receipt_items WHERE receipt_id = ? ORDER BY rowid ASC", row.id)
      .map((item) => ({
        id: item.id,
        productSku: item.product_sku,
        product_sku: item.product_sku,
        productName: item.product_name,
        product_name: item.product_name,
        qtyUnits: Number(item.qty_units) || 0,
        qty_units: Number(item.qty_units) || 0,
        unitCost: Number(item.unit_cost) || 0,
        unit_cost: Number(item.unit_cost) || 0,
        lineTotal: Number(item.line_total) || 0,
        line_total: Number(item.line_total) || 0,
        stockLedgerId: item.stock_ledger_id || null,
        stock_ledger_id: item.stock_ledger_id || null,
      }));
    const attachments = await this.q("SELECT id, receipt_id, file_key, file_name, mime_type, file_size_bytes, uploaded_by, uploaded_by_name, uploaded_at FROM purchase_receipt_attachments WHERE receipt_id = ? ORDER BY uploaded_at DESC", row.id)
      .map((att) => ({
        id: att.id,
        receiptId: att.receipt_id,
        receipt_id: att.receipt_id,
        fileKey: att.file_key,
        file_key: att.file_key,
        fileName: att.file_name,
        file_name: att.file_name,
        mimeType: att.mime_type,
        mime_type: att.mime_type,
        fileSizeBytes: Number(att.file_size_bytes) || 0,
        file_size_bytes: Number(att.file_size_bytes) || 0,
        uploadedBy: att.uploaded_by || "",
        uploaded_by: att.uploaded_by || "",
        uploadedByName: att.uploaded_by_name || "",
        uploaded_by_name: att.uploaded_by_name || "",
        uploadedAt: new Date(att.uploaded_at).toISOString(),
        uploaded_at: att.uploaded_at,
        downloadUrl: `/api/purchases/${row.id}/attachments/${att.id}`,
        url: `/api/purchases/${row.id}/attachments/${att.id}`,
      }));
    const audit = [
      { action: "created", by: base.createdByName || base.createdBy, byId: base.createdBy, at: base.createdAt, createdAt: base.createdAt },
    ];
    if (base.stockAppliedAt) audit.push({ action: "stock_applied", by: base.createdByName || base.createdBy, byId: base.createdBy, at: base.stockAppliedAt });
    attachments.slice().reverse().forEach((att) => audit.push({ action: "attachment_uploaded", by: att.uploadedByName || att.uploadedBy, byId: att.uploadedBy, at: att.uploadedAt, fileName: att.fileName }));
    if (base.verifiedAt) audit.push({ action: base.status === "rejected" ? "rejected" : "verified", by: base.verifiedByName || base.verifiedBy, byId: base.verifiedBy, at: base.verifiedAt, reason: base.rejectionReason });
    return { ...base, items, attachments, audit };
  }

  async findPurchaseByIdempotency(key) {
    if (!key) return null;
    const row = (await this.q("SELECT * FROM purchase_receipts WHERE idempotency_key = ? LIMIT 1", String(key).slice(0, 200)))[0];
    return row ? this.purchaseFromRow(row, true) : null;
  }

  async nextPurchaseReceiptNumber(now = Date.now()) {
    const d = new Date(now);
    const prefix = `PB-${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}-`;
    const row = (await this.q("SELECT COUNT(*) AS n FROM purchase_receipts WHERE receipt_number LIKE ?", `${prefix}%`))[0];
    return `${prefix}${String((Number(row?.n) || 0) + 1).padStart(4, "0")}`;
  }

  async listPurchases({ q = "", from = "", to = "", paymentMethod = "", status = "", page = 1, limit = 25 } = {}) {
    const where = [];
    const params = [];
    if (from) { where.push("purchase_date >= ?"); params.push(from); }
    if (to) { where.push("purchase_date <= ?"); params.push(to); }
    if (paymentMethod) { where.push("payment_method = ?"); params.push(paymentMethod); }
    if (status) { where.push("status = ?"); params.push(status); }
    const needle = String(q || "").trim().toLowerCase();
    if (needle) {
      where.push("(LOWER(receipt_number) LIKE ? OR LOWER(supplier_name) LIKE ? OR EXISTS (SELECT 1 FROM purchase_receipt_items i WHERE i.receipt_id = purchase_receipts.id AND (LOWER(i.product_sku) LIKE ? OR LOWER(i.product_name) LIKE ?)))");
      const like = `%${needle}%`;
      params.push(like, like, like, like);
    }
    const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";
    const totalRow = (await this.q(`SELECT COUNT(*) AS n FROM purchase_receipts${whereSql}`, ...params))[0];
    const total = Number(totalRow?.n) || 0;
    const safeLimit = Math.min(100, Math.max(1, Math.floor(Number(limit) || 25)));
    const safePage = Math.max(1, Math.floor(Number(page) || 1));
    const rows = await this.q(`SELECT * FROM purchase_receipts${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`, ...params, safeLimit, (safePage - 1) * safeLimit);
    const pages = Math.max(1, Math.ceil(total / safeLimit));

    const monthStart = new Date();
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(0, 0, 0, 0);
    const monthTotal = (await this.q("SELECT COALESCE(SUM(total_amount), 0) AS v, COUNT(*) AS n FROM purchase_receipts WHERE created_at >= ?", monthStart.getTime()))[0];
    const verified = (await this.q("SELECT COUNT(*) AS n FROM purchase_receipts WHERE status = 'verified' AND created_at >= ?", monthStart.getTime()))[0];
    const pending = (await this.q("SELECT COUNT(*) AS n FROM purchase_receipts WHERE status IN ('pending_verification', 'missing_proof')"))[0];
    const paid = (await this.q("SELECT COALESCE(SUM(paid_amount), 0) AS v FROM purchase_receipts WHERE created_at >= ?", monthStart.getTime()))[0];

    return {
      purchases: await Promise.all(rows.map((row) => this.purchaseFromRow(row, false))),
      total,
      pages,
      page: safePage,
      summary: {
        monthTotalAmount: Number(monthTotal?.v) || 0,
        monthTotal: Number(monthTotal?.v) || 0,
        monthCount: Number(monthTotal?.n) || 0,
        verifiedCount: Number(verified?.n) || 0,
        pendingCount: Number(pending?.n) || 0,
        pendingOrMissingCount: Number(pending?.n) || 0,
        totalPaidAmount: Number(paid?.v) || 0,
        totalPaid: Number(paid?.v) || 0,
      },
    };
  }

  async getPurchase(id) {
    const row = (await this.q("SELECT * FROM purchase_receipts WHERE id = ? LIMIT 1", String(id)))[0];
    return row ? this.purchaseFromRow(row, true) : null;
  }

  async createPurchase(user, input = {}, idempotencyKey = "") {
    const key = cleanText(idempotencyKey || input.idempotencyKey || "", 200);
    if (key) {
      const existing = await this.findPurchaseByIdempotency(key);
      if (existing) return { ok: true, purchase: existing, duplicate: true };
    }

    const paymentMethod = normalizePaymentMethod(input.payment_method ?? input.paymentMethod);
    if (!paymentMethod) return { ok: false, error: "Metode pembayaran tidak valid." };
    const requestedStatus = normalizePurchaseStatus(input.status);
    if (input.status && !requestedStatus) return { ok: false, error: "Status verifikasi tidak valid." };

    const totals = computePurchaseTotals(input);
    if (!totals.ok) return { ok: false, error: totals.error };

    const applyToStock = input.apply_to_warehouse_stock === true || input.applyToWarehouseStock === true;
    const { products } = await this.getCatalog();
    const bySku = new Map(products.map((p) => [String(p.sku || "").toLowerCase(), p]));
    if (applyToStock) {
      const missing = totals.items.filter((item) => !bySku.has(item.product_sku.toLowerCase()));
      if (missing.length) {
        return { ok: false, error: `SKU tidak ditemukan di katalog: ${missing.map((i) => i.product_sku).join(", ")}` };
      }
    }

    const now = Date.now();
    const id = crypto.randomUUID();
    const receiptNumber = cleanText(input.receipt_number ?? input.receiptNumber ?? "", 80) || await this.nextPurchaseReceiptNumber(now);
    const dupNumber = (await this.q("SELECT id FROM purchase_receipts WHERE receipt_number = ? LIMIT 1", receiptNumber))[0];
    if (dupNumber) return { ok: false, error: `Nomor bukti ${receiptNumber} sudah digunakan.` };

    const paidRaw = input.paid_amount ?? input.paidAmount;
    const paidAmount = paidRaw === undefined || paidRaw === null || paidRaw === ""
      ? (paymentMethod === "tempo" ? 0 : totals.totalAmount)
      : Math.max(0, Math.round(Number(paidRaw) || 0));
    const status = determineInitialStatus({
      paymentMethod,
      applyToWarehouseStock: applyToStock,
      attachmentCount: 0,
      requestedStatus,
    });

    await this.r(
      `INSERT INTO purchase_receipts
       (id, receipt_number, supplier_name, purchase_date, payment_method, payment_reference, payment_date,
        subtotal_amount, discount_amount, tax_amount, shipping_amount, total_amount, paid_amount,
        status, notes, created_by, created_by_name, stock_applied_at, idempotency_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      receiptNumber,
      cleanText(input.supplier_name ?? input.supplierName ?? "", 160),
      cleanText(input.purchase_date ?? input.purchaseDate ?? new Date(now).toISOString().slice(0, 10), 20),
      paymentMethod,
      cleanText(input.payment_reference ?? input.paymentReference ?? "", 160),
      cleanText(input.payment_date ?? input.paymentDate ?? "", 20),
      totals.subtotalAmount,
      totals.discountAmount,
      totals.taxAmount,
      totals.shippingAmount,
      totals.totalAmount,
      paidAmount,
      status,
      cleanText(input.notes ?? "", 1000),
      String(user?.id || ""),
      cleanText(user?.name || "", 160),
      applyToStock ? now : null,
      key || null,
      now,
      now,
    );

    for (const item of totals.items) {
      const itemId = crypto.randomUUID();
      await this.r(
        "INSERT INTO purchase_receipt_items (id, receipt_id, product_sku, product_name, qty_units, unit_cost, line_total, stock_ledger_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        itemId,
        id,
        item.product_sku,
        item.product_name,
        item.qty_units,
        item.unit_cost,
        item.line_total,
        applyToStock ? id : null,
      );
    }

    if (applyToStock) {
      const qtyBySku = new Map();
      totals.items.forEach((item) => {
        const keySku = item.product_sku.toLowerCase();
        qtyBySku.set(keySku, (qtyBySku.get(keySku) || 0) + item.qty_units);
      });
      const updated = products.map((product) => {
        const add = qtyBySku.get(String(product.sku || "").toLowerCase()) || 0;
        return add ? { ...product, stock: Math.max(0, Number(product.stock) || 0) + add } : product;
      });
      const saved = await this.setCatalog(updated);
      if (!saved.ok) return { ok: false, error: saved.error || "Gagal menerapkan stok gudang." };
    }

    return { ok: true, purchase: await this.getPurchase(id), duplicate: false };
  }

  async addPurchaseAttachment(user, receiptId, input = {}) {
    const receiptRow = (await this.q("SELECT * FROM purchase_receipts WHERE id = ? LIMIT 1", String(receiptId)))[0];
    if (!receiptRow) return { ok: false, error: "Bukti pembelian tidak ditemukan.", statusCode: 404 };
    const mutable = assertPurchaseMutable({ status: receiptRow.status });
    if (!mutable.ok) return { ok: false, error: mutable.error, statusCode: 409 };

    const dataBase64 = String(input.dataBase64 ?? input.data_base64 ?? input.data ?? "");
    const check = validateAttachment({
      mimeType: input.mime_type ?? input.mimeType,
      fileSizeBytes: input.file_size_bytes ?? input.fileSizeBytes,
      dataBase64,
    });
    if (!check.ok) return { ok: false, error: check.error, statusCode: 400 };
    if (!dataBase64) return { ok: false, error: "Isi file lampiran wajib ada.", statusCode: 400 };

    const now = Date.now();
    const id = crypto.randomUUID();
    const fileName = cleanText(input.file_name ?? input.fileName ?? "bukti", 200) || "bukti";
    let bytes;
    try {
      const binary = atob(dataBase64.replace(/^data:[^,]+,/, ""));
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    } catch {
      return { ok: false, error: "Data file tidak valid (base64).", statusCode: 400 };
    }
    if (bytes.length > MAX_ATTACHMENT_BYTES) return { ok: false, error: "Ukuran file melebihi batas 5 MB.", statusCode: 400 };

    await this.r(
      "INSERT INTO purchase_receipt_attachments (id, receipt_id, file_key, file_name, mime_type, file_size_bytes, file_data, uploaded_by, uploaded_by_name, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      receiptRow.id,
      id,
      fileName,
      check.mimeType,
      bytes.length,
      bytes,
      String(user?.id || ""),
      cleanText(user?.name || "", 160),
      now,
    );

    const nextStatus = statusAfterAttachment(receiptRow.status);
    await this.r(
      "UPDATE purchase_receipts SET status = ?, updated_at = ? WHERE id = ?",
      nextStatus, now, receiptRow.id,
    );
    return { ok: true, attachmentId: id, purchase: await this.getPurchase(receiptRow.id) };
  }

  async getPurchaseAttachment(receiptId, attachmentId) {
    const row = (await this.q("SELECT * FROM purchase_receipt_attachments WHERE id = ? AND receipt_id = ? LIMIT 1", String(attachmentId), String(receiptId)))[0];
    return row || null;
  }

  async verifyPurchase(user, receiptId, { reject = false, reason = "" } = {}) {
    const row = (await this.q("SELECT * FROM purchase_receipts WHERE id = ? LIMIT 1", String(receiptId)))[0];
    if (!row) return { ok: false, error: "Bukti pembelian tidak ditemukan.", statusCode: 404 };
    const now = Date.now();

    if (reject) {
      const text = cleanText(reason, 500);
      if (!text) return { ok: false, error: "Alasan penolakan wajib diisi.", statusCode: 400 };
      if (row.status === "verified") return { ok: false, error: "Transaksi sudah terverifikasi dan tidak dapat ditolak.", statusCode: 409 };
      await this.r(
        "UPDATE purchase_receipts SET status = 'rejected', rejection_reason = ?, verified_by = ?, verified_by_name = ?, verified_at = ?, updated_at = ? WHERE id = ?",
        text, String(user?.id || ""), cleanText(user?.name || "", 160), now, now, row.id,
      );
      return { ok: true, purchase: await this.getPurchase(row.id) };
    }

    const countRow = (await this.q("SELECT COUNT(*) AS n FROM purchase_receipt_attachments WHERE receipt_id = ?", row.id))[0];
    const can = assertCanVerify({ status: row.status, payment_method: row.payment_method }, Number(countRow?.n) || 0);
    if (!can.ok) return { ok: false, error: can.error, statusCode: 409 };
    await this.r(
      "UPDATE purchase_receipts SET status = 'verified', rejection_reason = '', verified_by = ?, verified_by_name = ?, verified_at = ?, updated_at = ? WHERE id = ?",
      String(user?.id || ""), cleanText(user?.name || "", 160), now, now, row.id,
    );
    return { ok: true, purchase: await this.getPurchase(row.id) };
  }

  orderFromRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      code: row.code,
      customer: {
        name: row.name,
        email: row.email,
        phone: row.phone,
        address: row.address,
        district: row.customer_district || "",
        city: row.customer_city || "",
        province: row.customer_province || "",
        zipCode: row.customer_zip || "",
      },
      customerId: row.customer_id || "",
      customerIdentity: {
        id: row.customer_id || "",
        name: row.customer_account_name || "",
        email: row.customer_account_email || "",
        phone: row.customer_account_phone || "",
      },
      note: row.note,
      payment: row.payment,
      paymentStatus: row.payment_status || "belum_dibayar",
      paymentNote: row.payment_note || "",
      paymentProof: {
        uploaded: Boolean(row.payment_proof_data),
        url: row.payment_proof_data ? `/api/orders/${encodeURIComponent(row.id)}/payment-proof` : "",
        mimeType: row.payment_proof_type || "",
        fileName: row.payment_proof_name || "",
        uploadedAt: row.payment_proof_at || null,
      },
      channel: row.channel || "toko",
      clientId: row.client_id || "",
      subtotal: Math.max(0, Number(row.subtotal) || safeJsonArray(row.items).reduce((sum, l) => sum + (Number(l.subtotal) || 0), 0)),
      total: row.total,
      status: row.status,
      stage: STATUS_STAGE_MAP[row.status] || "dibuat",
      shipping: {
        cost: Math.max(0, Number(row.shipping_cost) || 0),
        courier: row.shipping_courier || "",
        courierName: row.courier_name || "",
        service: row.shipping_service || "",
        etd: row.shipping_etd || "",
        quoteId: row.shipping_quote_id || "",
        destination: row.shipping_destination || "",
        trackingNumber: row.tracking_number || "",
        internal: Boolean(row.shipping_internal),
      },
      prepNote: row.prep_note || "",
      timestamps: {
        created: row.created_at,
        paid: row.payment_verified_at || null,
        forwarded: row.forwarded_at || null,
        packed: row.packed_at || null,
        ready: row.ready_at || null,
        shipped: row.shipped_at || null,
        inTransit: row.in_transit_at || null,
        delivered: row.delivered_at || null,
        confirmed: row.confirmed_at || null,
        cancelled: row.cancelled_at || null,
        updated: row.updated_at,
      },
      confirmedBy: row.confirmed_by_name || "",
      items: safeJsonArray(row.items),
      history: safeJsonArray(row.history),
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  async nextOrderCode() {
    const d = new Date();
    const prefix = `AGS-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
    const row = (await this.q("SELECT COUNT(*) AS n FROM shop_orders WHERE code LIKE ?", `${prefix}-%`))[0];
    const suffix = Array.from(crypto.getRandomValues(new Uint8Array(2)))
      .map((b) => b.toString(36))
      .join("")
      .toUpperCase()
      .padStart(4, "0");
    return `${prefix}-${String((Number(row && row.n) || 0) + 1).padStart(3, "0")}-${suffix}`;
  }

  async findOrderByClientId(clientId) {
    if (!clientId) return null;
    return (await this.q("SELECT * FROM shop_orders WHERE client_id = ? LIMIT 1", clientId))[0] || null;
  }

  async addTimeline(orderId, stage, actor, note, at = Date.now(), status = null) {
    const definition = TIMELINE_STAGES.find((item) => item.key === stage);
    const id = `tl_${orderId}_${stage}`;
    await this.r(
      `INSERT OR IGNORE INTO order_timeline
        (id, order_id, stage, label, status, note, actor_id, actor_name, actor_role, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      orderId,
      stage,
      definition ? definition.label : cleanText(stage, 80),
      status || (definition ? definition.status : null),
      cleanText(note || (definition ? definition.note : ""), 300),
      actor && actor.id ? actor.id : null,
      actor ? cleanText(actor.name, 100) : "Sistem",
      actor ? cleanText(actor.role, 30) : "sistem",
      at,
    );
  }

  async listTimeline(orderId) {
    return await this.q("SELECT * FROM order_timeline WHERE order_id = ? ORDER BY created_at ASC", orderId)
      .map((row) => ({
        id: row.id,
        stage: row.stage,
        label: row.label,
        status: row.status || "",
        note: row.note || "",
        actor: row.actor_name ? { name: row.actor_name, role: row.actor_role || "" } : null,
        at: new Date(row.created_at).toISOString(),
        createdAt: row.created_at,
      }));
  }

  async listNotifications(orderId) {
    return await this.q("SELECT * FROM order_notifications WHERE order_id = ? ORDER BY created_at ASC", orderId)
      .map((row) => ({
        id: row.id,
        stage: row.stage,
        template: row.template,
        status: row.status,
        channel: row.channel,
        phone: row.phone || "",
        message: row.message,
        provider: row.provider || "",
        error: row.error || "",
        attempts: Number(row.attempts) || 0,
        createdAt: new Date(row.created_at).toISOString(),
        sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null,
      }));
  }

  async getNotification(id) {
    return (await this.q("SELECT * FROM order_notifications WHERE id = ? LIMIT 1", id))[0] || null;
  }

  /** Satu pesan per tahap per pesanan. Nomor telepon kosong = tidak ada broadcast. */
  async enqueueNotification(orderId, stage, actor, order = null) {
    const definition = FULFILLMENT_STAGES.find((item) => item.key === stage);
    const template = definition && definition.notification ? definition.notification : "";
    if (!template) return null;
    const row =
      order ||
      (await this.q("SELECT * FROM shop_orders WHERE id = ? LIMIT 1", orderId))[0];
    if (!row) return null;
    const phone = normalizePhone(row.phone);
    if (!phone) return null;
    const id = `ntf_${orderId}_${template}`;
    const existing = await this.getNotification(id);
    // Satu template hanya dikirim sekali otomatis. Gagal/terkirim tidak dikirim
    // ulang oleh perubahan status berulang; pengiriman ulang adalah aksi eksplisit.
    if (existing && existing.status !== "menunggu") return null;
    const message = whatsappTemplate(
      template,
      this.orderFromRow(row),
      cleanText((actor && actor.name) || row.name, 100),
    );
    if (!message) return null;
    const now = Date.now();
    if (existing) {
      await this.r(
        `UPDATE order_notifications
            SET stage = ?, phone = ?, message = ?, error = '', updated_at = ?
          WHERE id = ?`,
        stage,
        phone,
        message,
        now,
        id,
      );
      return this.getNotification(id);
    }
    await this.r(
      `INSERT INTO order_notifications
        (id, order_id, stage, template, status, channel, phone, message, provider,
         provider_message_id, error, attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'menunggu', 'whatsapp', ?, ?, '', '', '', 0, ?, ?)`,
      id,
      orderId,
      stage,
      template,
      phone,
      message,
      now,
      now,
    );
    return this.getNotification(id);
  }

  async setNotificationResult(id, result) {
    const row = await this.getNotification(id);
    if (!row) return null;
    const sent = Boolean(result && result.ok);
    const status = sent ? "terkirim" : "gagal";
    const now = Date.now();
    await this.r(
      `UPDATE order_notifications
         SET status = ?, provider = ?, provider_message_id = ?, error = ?,
             attempts = attempts + 1, updated_at = ?, sent_at = ?
       WHERE id = ?`,
      status,
      cleanText(result && result.provider, 60),
      cleanText(result && result.messageId, 120),
      cleanText(result && result.error, 300),
      now,
      sent ? now : null,
      id,
    );
    return this.getNotification(id);
  }

  async listReviews(orderId) {
    return await this.q("SELECT * FROM order_reviews WHERE order_id = ? ORDER BY created_at ASC", orderId)
      .map((row) => ({
        id: row.id,
        productId: row.product_id,
        productName: row.product_name || "",
        rating: Math.max(1, Math.min(5, Number(row.rating) || 1)),
        comment: row.comment || "",
        createdAt: new Date(row.created_at).toISOString(),
      }));
  }

  async createReview(orderId, customer, input) {
    const row = await this.getOrder(orderId);
    if (!row) return { ok: false, error: "Pesanan tidak ditemukan." };
    const owns = Boolean(customer && customer.id && row.customer_id === customer.id);
    if (!owns) return { ok: false, error: "Pesanan ini bukan milik Anda." };
    if (row.status !== "selesai") return { ok: false, error: "Penilaian hanya tersedia untuk pesanan selesai." };
    const productId = cleanText(input && input.productId, 80);
    const line = safeJsonArray(row.items).find((item) => item.id === productId);
    if (!line) return { ok: false, error: "Produk tidak ditemukan dalam pesanan ini." };
    const rating = Math.floor(Number(input && input.rating) || 0);
    if (rating < 1 || rating > 5) return { ok: false, error: "Rating harus antara 1 sampai 5." };
    const id = `rev_${orderId}_${productId}`;
    const existing = (await this.q("SELECT id FROM order_reviews WHERE id = ? LIMIT 1", id))[0];
    if (existing) return { ok: false, error: "Produk ini sudah dinilai pada pesanan ini." };
    const now = Date.now();
    await this.r(
      `INSERT INTO order_reviews
        (id, order_id, product_id, product_name, customer_id, rating, comment, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      orderId,
      productId,
      cleanText(line.name, 160),
      customer.id,
      rating,
      cleanText(input && input.comment, 1000),
      now,
      now,
    );
    await this.log(customer, "ORDER_REVIEW", `${row.code} · ${line.name} (${rating} bintang)`);
    return { ok: true, review: (await this.listReviews(orderId)).find((item) => item.productId === productId) };
  }

  async listPrepItems(orderId) {
    return await this.q("SELECT * FROM order_prep_items WHERE order_id = ? ORDER BY product_id ASC", orderId)
      .map((row) => ({
        productId: row.product_id,
        name: row.name || "",
        qty: Number(row.qty) || 0,
        pickedQty: Number(row.picked_qty) || 0,
        packedQty: Number(row.packed_qty) || 0,
        note: row.note || "",
      }));
  }

  async ensurePrepItems(orderId, items) {
    const now = Date.now();
    for (const line of safeJsonArray(items)) {
      const productId = cleanText(line && line.id, 80);
      if (!productId) continue;
      const id = `prep_${orderId}_${productId}`;
      await this.r(
        `INSERT OR IGNORE INTO order_prep_items
          (id, order_id, product_id, name, qty, picked_qty, packed_qty, note, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 0, '', ?)`,
        id,
        orderId,
        productId,
        cleanText(line.name, 160),
        Math.max(0, Number(line.qty) || 0),
        now,
      );
    }
    return this.listPrepItems(orderId);
  }

  async createOrder(customer, input, context = {}) {
    // Cek duplikat, potong stok, dan INSERT menjadi satu bagian yang tidak bisa
    // disela request lain pada Durable Object yang sama.
    return this._locked(() => this.createOrderLocked(customer, input, context));
  }

  async createOrderLocked(customer, input, context = {}) {
    const clientId = cleanText(input.clientId, 120);
    if (!clientId) return { ok: false, error: "ID checkout wajib ada." };
    const duplicate = await this.findOrderByClientId(clientId);
    if (duplicate) {
      if (duplicate.customer_id !== customer.id) {
        return { ok: false, error: "ID checkout tidak cocok dengan akun ini." };
      }
      return { ok: true, order: this.orderFromRow(duplicate), duplicate: true };
    }

    // Gabungkan item ganda agar stok tidak dipotong dua kali untuk produk yang sama.
    const requested = new Map();
    for (const it of Array.isArray(input.items) ? input.items : []) {
      const id = cleanText(it && it.id, 80);
      const qty = Math.max(0, Math.floor(Number(it && it.qty) || 0));
      if (!id || qty < 1) continue;
      requested.set(id, (requested.get(id) || 0) + qty);
    }
    if (!requested.size) return { ok: false, error: "Keranjang kosong." };

    const { products } = await this.getCatalog();
    const lines = [];
    for (const [id, qty] of requested) {
      const p = products.find((x) => x.id === id);
      if (!p || p.active === false) return { ok: false, error: "Produk tidak tersedia: " + id };
      if (p.stock < qty) return { ok: false, error: `Stok ${p.name} hanya ${p.stock}` };
      lines.push({
        id: p.id,
        name: p.name,
        category: p.category || "Lainnya",
        price: p.price,
        qty,
        unit: p.unit,
        weightGrams: Math.max(100, Math.floor(Number(p.weightGrams) || 1000)),
        subtotal: p.price * qty,
      });
    }

    const customerFields = addressFields(input.customer);
    const accountIdentity = {
      id: customer.id,
      name: cleanText(customer.name, 100),
      email: normalizeEmail(customer.email),
      phone: cleanText(customer.phone, 30),
    };
    const fingerprint = itemsFingerprint(lines);

    // Ongkir tidak pernah dipercaya dari frontend: ambil kutipan tarif yang
    // dibuat server dan masih berlaku untuk identitas, alamat, dan isi keranjang yang sama.
    let shipping = {
      cost: 0,
      courier: "",
      courierName: "",
      service: "",
      etd: "",
      quoteId: "",
      destination: "",
      trackingNumber: "",
      internal: false,
    };
    const quoteId = cleanText(input.shipping && input.shipping.quoteId, 120);
    if (!quoteId && cleanText(this.env && this.env.RAJAONGKIR_API_KEY, 200)) {
      return {
        ok: false,
        error: "Silakan cek dan pilih layanan ongkos kirim terlebih dahulu sebelum checkout.",
      };
    }
    if (quoteId) {
      const keys = [cleanText(context.identityKey, 160)];
      if (context.visitorHash) keys.push(`visitor:${context.visitorHash}`);
      let quote = null;
      for (const key of keys) {
        quote = await this.findShippingQuote(quoteId, key);
        if (quote) break;
      }
      if (!quote) {
        return {
          ok: false,
          error: "Pilihan ongkir tidak valid atau sudah kedaluwarsa. Silakan cek ongkir ulang.",
        };
      }
      if (
        String(quote.items_fingerprint || "") !== fingerprint ||
        String(quote.address_fingerprint || "") !== addressFingerprint(customerFields)
      ) {
        return {
          ok: false,
          error: "Alamat atau isi keranjang berubah setelah ongkir dihitung. Silakan cek ongkir ulang.",
        };
      }
      shipping = {
        cost: Math.max(0, Number(quote.cost) || 0),
        courier: quote.courier,
        courierName: quote.courier_name || quote.courier,
        service: quote.service,
        etd: quote.etd,
        quoteId: quote.id,
        destination: quote.destination_label,
        trackingNumber: "",
        internal: false,
      };
    }

    const subtotal = lines.reduce((sum, l) => sum + l.subtotal, 0);
    const total = subtotal + shipping.cost;
    const method = STORE_PAYMENT_METHODS.find((m) => m.id === input.payment) || STORE_PAYMENT_METHODS[0];
    const now = Date.now();
    const id = "ord_" + crypto.randomUUID();
    const code = await this.nextOrderCode();
    const history = [{ status: "baru", at: new Date(now).toISOString() }];
    const order = {
      id,
      code,
      customer: {
        ...customerFields,
        address: fullAddress(customerFields),
        email: normalizeEmail(customer.email),
      },
      customerId: customer.id,
      customerIdentity: accountIdentity,
      subtotal,
      note: cleanText(input.note, 300),
      payment: method.id,
      paymentStatus: method.initialStatus,
      channel: "toko",
      clientId,
      shipping,
      items: lines,
      total,
      status: "baru",
      createdAt: new Date(now).toISOString(),
      history,
    };

    try {
      await this.r(
        `INSERT INTO shop_orders
          (id, code, email, name, phone, address, customer_id, customer_account_name,
           customer_account_email, customer_account_phone, customer_district, customer_city,
           customer_province, customer_zip, subtotal, note, payment, payment_status, channel,
           client_id, shipping_cost, shipping_courier, courier_name, shipping_service,
           shipping_etd, shipping_quote_id, shipping_destination, tracking_number,
           shipping_internal, total, status, items, history, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'baru', ?, ?, ?, ?)`,
        id,
        code,
        order.customer.email,
        order.customer.name,
        order.customer.phone,
        order.customer.address,
        customer.id,
        accountIdentity.name,
        accountIdentity.email,
        accountIdentity.phone,
        order.customer.district,
        order.customer.city,
        order.customer.province,
        order.customer.zipCode,
        subtotal,
        order.note,
        order.payment,
        order.paymentStatus,
        order.channel,
        clientId,
        shipping.cost,
        shipping.courier,
        shipping.courierName,
        shipping.service,
        shipping.etd,
        shipping.quoteId || null,
        shipping.destination,
        "",
        0,
        total,
        JSON.stringify(lines),
        JSON.stringify(history),
        now,
        now,
      );
    } catch (error) {
      const existing = await this.findOrderByClientId(clientId);
      if (existing && existing.customer_id === customer.id) {
        return { ok: true, order: this.orderFromRow(existing), duplicate: true };
      }
      throw error;
    }

    lines.forEach((line) => {
      const product = products.find((x) => x.id === line.id);
      if (product) product.stock = Math.max(0, Number(product.stock) - line.qty);
    });
    await this.setCatalog(products);
    await this.addTimeline(id, "dibuat", customer, "Pesanan berhasil dibuat dan diteruskan ke Kasir.", now);
    const notification = await this.enqueueNotification(id, "dibuat", customer);
    if (shipping.quoteId) await this.markShippingQuoteUsed(shipping.quoteId, id);
    await this.recordEvent(
      context,
      "order_created",
      { value: total, items_count: lines.length },
      now,
      id,
    );
    return { ok: true, order, notification };
  }

  async recordPosSale(user, input) {
    const clientId = cleanText(input.clientId, 120);
    if (!clientId) return { ok: false, error: "ID transaksi kasir wajib ada." };
    const existing = (await this.q("SELECT * FROM pos_sales WHERE client_id = ? LIMIT 1", clientId))[0];
    if (existing) return { ok: true, sale: this.posSaleFromRow(existing), duplicate: true };

    const customerId = cleanText(input.customer && input.customer.id, 120) || null;
    let customer = null;
    if (customerId) {
      customer = (await this.q("SELECT id, name, phone, points FROM customers WHERE id = ? LIMIT 1", customerId))[0];
      if (!customer) return { ok: false, error: "Pelanggan kasir tidak ditemukan." };
    }

    const { products } = await this.getCatalog();
    const requested = new Map();
    for (const it of Array.isArray(input.items) ? input.items : []) {
      const sku = cleanText(it && it.sku, 60);
      const qty = Math.max(0, Math.floor(Number(it && it.qty) || 0));
      if (!sku || qty < 1) continue;
      requested.set(sku, (requested.get(sku) || 0) + qty);
    }
    if (!requested.size) return { ok: false, error: "Item transaksi kasir kosong." };

    const lines = [];
    for (const [sku, qty] of requested) {
      const p = products.find((x) => x.sku === sku || x.id === sku);
      if (!p || p.active === false) return { ok: false, error: "Produk kasir tidak ditemukan: " + sku };
      if (p.stock < qty) return { ok: false, error: `Stok ${p.name} hanya ${p.stock}` };
      lines.push({ sku: p.sku || p.id, id: p.id, name: p.name, category: p.category || "Lainnya", price: p.price, qty, subtotal: p.price * qty });
    }

    const subtotal = lines.reduce((sum, l) => sum + l.subtotal, 0);
    const discount = Math.max(0, Math.min(subtotal, Number(input.discountAmount) || 0));
    const includeTax = Boolean(input.includeTax);
    const expectedTax = includeTax ? Math.round((subtotal - discount) * 0.11) : 0;
    const tax = Math.max(0, Number(input.taxAmount) || 0);
    if (Math.abs(tax - expectedTax) > 1) {
      return { ok: false, error: "Perhitungan pajak kasir tidak sesuai." };
    }
    const total = subtotal - discount + tax;
    if (Math.abs(Number(input.total) - total) > 1) {
      return { ok: false, error: "Total transaksi kasir tidak sesuai katalog." };
    }

    lines.forEach((l) => {
      const p = products.find((x) => x.id === l.id);
      if (p) p.stock = Math.max(0, p.stock - l.qty);
    });
    await this.setCatalog(products);

    const payment = input.payment === "qris" ? "qris" : "cash";
    // 1 point per Rp10.000 of final total (discount + tax included), rounded down.
    const earnedPoints = customer ? Math.floor(total / 10000) : 0;
    if (customer && earnedPoints > 0) await this.r("UPDATE customers SET points = COALESCE(points, 0) + ?, updated_at = ? WHERE id = ?", earnedPoints, Date.now(), customerId);
    const customerName = customer ? customer.name : cleanText(input.customer && input.customer.name, 100);
    const customerPhone = customer ? customer.phone : cleanText(input.customer && input.customer.phone, 30);
    const now = Date.now();
    const sale = {
      id: "pos_" + crypto.randomUUID(),
      clientId,
      invoice: cleanText(input.invoice, 80),
      payment,
      paymentLabel: cleanText(input.paymentLabel, 80) || (payment === "qris" ? "QRIS / Gateway" : "Tunai"),
      subtotal,
      discount,
      tax,
      total,
      items: lines,
      customerId,
      customerName,
      customerPhone,
      earnedPoints,
      customerPoints: customer ? Number(customer.points || 0) + earnedPoints : 0,
      cashier: user ? user.name : "Kasir",
      source: "kasir",
      createdAt: new Date(now).toISOString(),
    };
    await this.r(
      `INSERT INTO pos_sales
        (id, client_id, invoice, payment, payment_label, subtotal, discount, tax, total, items, cashier, source, created_at, customer_id, customer_name, customer_phone, earned_points)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'kasir', ?, ?, ?, ?, ?)`,
      sale.id,
      sale.clientId,
      sale.invoice,
      sale.payment,
      sale.paymentLabel,
      sale.subtotal,
      sale.discount,
      sale.tax,
      sale.total,
      JSON.stringify(lines),
      sale.cashier,
      now,
      customerId,
      customerName,
      customerPhone,
      earnedPoints,
    );
    return { ok: true, sale };
  }

  posSaleFromRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      clientId: row.client_id,
      invoice: row.invoice,
      payment: row.payment,
      paymentLabel: row.payment_label,
      subtotal: row.subtotal,
      discount: row.discount,
      tax: row.tax,
      total: row.total,
      items: safeJsonArray(row.items),
      cashier: row.cashier,
      source: row.source,
      customerId: row.customer_id || null,
      customerName: row.customer_name || "",
      customerPhone: row.customer_phone || "",
      earnedPoints: Number(row.earned_points || 0),
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  async listPosCustomers() {
    const customers = await this.q(
      `SELECT c.id, c.name, c.email, c.phone, c.address, c.customer_type, c.created_at, COALESCE(c.points, 0) AS points,
        (SELECT COUNT(*) FROM shop_orders o WHERE o.email = c.email OR (c.phone <> '' AND o.phone = c.phone)) AS online_orders,
        (SELECT COALESCE(SUM(total), 0) FROM shop_orders o WHERE o.email = c.email OR (c.phone <> '' AND o.phone = c.phone)) AS online_total,
        (SELECT COUNT(*) FROM pos_sales p WHERE p.customer_id = c.id) AS pos_orders,
        (SELECT COALESCE(SUM(total), 0) FROM pos_sales p WHERE p.customer_id = c.id) AS pos_total
       FROM customers c ORDER BY c.created_at DESC LIMIT 1000`
    );
    const orders = await this.q("SELECT email, phone, items FROM shop_orders ORDER BY created_at DESC LIMIT 1000");
    const sales = await this.q("SELECT customer_id, items FROM pos_sales ORDER BY created_at DESC LIMIT 2000");
    const catalog = await this.getCatalog();
    const categoryById = new Map(catalog.products.map((p) => [p.id, p.category || "Lainnya"]));
    return customers.map((c) => ({
      id: c.id, name: c.name, email: c.email || "", phone: c.phone || "", address: c.address || "", points: Number(c.points || 0), isDemo: String(c.id).startsWith("demo_customer_"),
      type: c.customer_type || "online", onlineOrders: c.online_orders || 0, posOrders: c.pos_orders || 0,
      totalSpent: (c.online_total || 0) + (c.pos_total || 0),
      interests: [...new Set([
        ...orders.filter((o) => (c.email && o.email === c.email) || (c.phone && o.phone === c.phone)).flatMap((o) => safeJsonArray(o.items).map((i) => i.category || categoryById.get(i.id)).filter(Boolean)),
        ...sales.filter((s) => s.customer_id === c.id).flatMap((s) => safeJsonArray(s.items).map((i) => i.category || categoryById.get(i.id)).filter(Boolean)),
      ])],
    }));
  }

  /**
   * Riwayat transaksi gabungan (kasir + pesanan online) dengan filter rentang
   * waktu WIB. Batas `from`/`to` dikirim sebagai epoch milidetik dan sudah
   * dihitung sebagai awal hari sampai akhir hari oleh klien.
   */
  async listTransactions(query = {}) {
    // Argumen RPC harus structured-cloneable, jadi pemanggil mengirim objek biasa
    // alih-alih URLSearchParams. Getter ini tetap menerima keduanya agar aman.
    const getParam = (key) =>
      query && typeof query.get === "function" ? query.get(key) : query ? query[key] : null;
    const page = Math.max(1, Math.floor(Number(getParam("page")) || 1));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(getParam("limit")) || 25)));
    const fromValue = getParam("from");
    const toValue = getParam("to");
    const from = fromValue === null || fromValue === undefined || fromValue === "" ? null : Number(fromValue);
    const to = toValue === null || toValue === undefined || toValue === "" ? null : Number(toValue);
    const q = cleanText(getParam("q"), 120).toLowerCase();
    const status = cleanText(getParam("status"), 20).toLowerCase();
    const payment = cleanText(getParam("payment") || getParam("dashboardPayment"), 30).toLowerCase();
    const category = cleanText(getParam("category"), 80).toLowerCase();
    const sku = cleanText(getParam("sku"), 80).toLowerCase();
    const min = Math.max(0, Number(getParam("min")) || 0);
    const maxValue = Number(getParam("max"));
    const max = Number.isFinite(maxValue) && maxValue > 0 ? maxValue : null;

    const where = [];
    const params = [];
    if (Number.isFinite(from)) { where.push("created_at >= ?"); params.push(from); }
    if (Number.isFinite(to)) { where.push("created_at < ?"); params.push(to); }
    const whereSql = where.length ? " WHERE " + where.join(" AND ") : "";

    const orders = await this.q(`SELECT * FROM shop_orders${whereSql} ORDER BY created_at DESC LIMIT 3000`, ...params);
    const sales = await this.q(`SELECT * FROM pos_sales${whereSql} ORDER BY created_at DESC LIMIT 3000`, ...params);

    const online = orders.map((row) => {
      const order = this.orderFromRow(row);
      return {
        id: order.id,
        code: order.code,
        createdAt: order.createdAt,
        customer: order.customer,
        items: order.items,
        subtotal: order.subtotal,
        discount: 0,
        tax: 0,
        shipping: order.shipping && order.shipping.cost ? order.shipping.cost : 0,
        total: order.total,
        payment: order.payment,
        paymentLabel: (STORE_PAYMENT_METHODS.find((method) => method.id === order.payment) || {}).label || order.payment,
        paymentStatus: order.paymentStatus,
        status: order.status,
        channel: "online",
        cashier: "",
        note: order.note || "",
      };
    });

    const offline = sales.map((row) => {
      const sale = this.posSaleFromRow(row);
      return {
        id: sale.id,
        code: sale.invoice || sale.id,
        createdAt: sale.createdAt,
        customer: {
          name: sale.customerName || "Pelanggan Umum",
          phone: sale.customerPhone || "",
          email: "",
          address: "",
        },
        items: sale.items,
        subtotal: sale.subtotal,
        discount: sale.discount,
        tax: sale.tax,
        shipping: null,
        total: sale.total,
        payment: sale.payment,
        paymentLabel: sale.paymentLabel,
        paymentStatus: "lunas",
        status: "selesai",
        channel: sale.source === "demo" ? "demo" : "offline",
        source: sale.source || "kasir",
        isDemo: sale.source === "demo",
        cashier: sale.cashier || "",
        note: "",
      };
    });

    const matches = (tx) => {
      if (status && String(tx.status).toLowerCase() !== status) return false;
      if (payment && !String(tx.payment || "").toLowerCase().includes(payment) &&
        !String(tx.paymentLabel || "").toLowerCase().includes(payment)) return false;
      if (min && tx.total < min) return false;
      if (max && tx.total > max) return false;
      const items = Array.isArray(tx.items) ? tx.items : [];
      if (category && !items.some((item) => String(item.category || "").toLowerCase() === category)) return false;
      if (sku && !items.some((item) => String(item.sku || item.id || "").toLowerCase() === sku)) return false;
      if (!q) return true;
      const haystack = [
        tx.code, tx.id, tx.customer && tx.customer.name, tx.customer && tx.customer.phone,
        tx.customer && tx.customer.email, tx.cashier,
        ...items.map((item) => `${item.name || ""} ${item.sku || item.id || ""}`),
      ].join(" ").toLowerCase();
      return haystack.includes(q);
    };

    const filtered = [...online, ...offline]
      .filter(matches)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    const total = filtered.length;
    const pages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, pages);
    const start = (safePage - 1) * limit;
    return {
      transactions: filtered.slice(start, start + limit),
      total,
      pages,
      page: safePage,
    };
  }

  async createPosCustomer(input) {
    const name = cleanText(input.name, 100);
    const phone = cleanText(input.phone, 30);
    if (!name || !phone) return { ok: false, error: "Nama dan nomor telepon wajib diisi." };
    const id = "offline_" + crypto.randomUUID();
    const email = `offline+${crypto.randomUUID()}@local.invalid`;
    const now = Date.now();
    await this.r(
      `INSERT INTO customers (id, name, email, phone, password_hash, active, created_at, updated_at, customer_type, address)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'offline', ?)`,
      id, name, email, phone, await hashPassword(bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)))), now, now, cleanText(input.address, 300),
    );
    return { ok: true, customer: (await this.listPosCustomers()).find((c) => c.id === id) };
  }

  async getOrder(id) {
    return (await this.q("SELECT * FROM shop_orders WHERE id = ? LIMIT 1", id))[0] || null;
  }

  async getOrderDetail(id) {
    const row = await this.getOrder(id);
    if (!row) return null;
    return {
      order: this.orderFromRow(row),
      timeline: await this.listTimeline(id),
      notifications: await this.listNotifications(id),
      reviews: await this.listReviews(id),
      prep: await this.listPrepItems(id),
      stages: TIMELINE_STAGES.map((stage) => ({
        key: stage.key,
        label: stage.label,
        status: stage.status,
        note: stage.note,
        template: stage.notification || "",
      })),
    };
  }

  async getPaymentProof(id) {
    const row = (await this.q(
        "SELECT payment_proof_data, payment_proof_type, payment_proof_name FROM shop_orders WHERE id = ? LIMIT 1",
        id,
      ))[0];
    if (!row || !row.payment_proof_data) return null;
    return {
      dataBase64: row.payment_proof_data,
      mimeType: row.payment_proof_type || "image/jpeg",
      fileName: row.payment_proof_name || "bukti-qris.jpg",
    };
  }

  async uploadPaymentProof(id, customer, proof) {
    return this._locked(async () => {
      const row = await this.getOrder(id);
      if (!row) return { ok: false, error: "Pesanan tidak ditemukan.", statusCode: 404 };
      const sameOwner = Boolean(customer && customer.id && row.customer_id === customer.id);
      if (!sameOwner) return { ok: false, error: "Pesanan tidak ditemukan.", statusCode: 404 };
      if (row.status === "batal") {
        return { ok: false, error: "Pesanan sudah dibatalkan.", statusCode: 400 };
      }
      if (row.payment_status === "lunas") {
        return { ok: false, error: "Pembayaran pesanan ini sudah dikonfirmasi.", statusCode: 400 };
      }
      const dataBase64 = String((proof && proof.dataBase64) || "");
      const mimeType = cleanText(proof && proof.mimeType, 60);
      const fileName = cleanText(proof && proof.fileName, 160) || "bukti-qris.jpg";
      if (!dataBase64 || !["image/jpeg", "image/png", "image/webp"].includes(mimeType)) {
        return { ok: false, error: "Format bukti pembayaran harus JPG, JPEG, PNG, atau WEBP.", statusCode: 400 };
      }
      const now = Date.now();
      const history = safeJsonArray(row.history);
      history.push({
        status: row.status,
        payment: "menunggu_verifikasi",
        action: "upload_payment_proof",
        at: new Date(now).toISOString(),
        by: customer && customer.name,
      });
      await this.r(
        `UPDATE shop_orders
            SET payment_status = 'menunggu_verifikasi',
                payment_proof_data = ?,
                payment_proof_type = ?,
                payment_proof_name = ?,
                payment_proof_at = ?,
                payment_note = '',
                history = ?,
                updated_at = ?
          WHERE id = ?`,
        dataBase64,
        mimeType,
        fileName,
        now,
        JSON.stringify(history),
        now,
        id,
      );
      await this.addTimeline(
        id,
        "pembayaran_diperbarui",
        customer,
        "Pelanggan mengunggah bukti pembayaran QRIS; menunggu verifikasi Kasir.",
        now,
        row.status,
      );
      await this.log(customer, "ORDER_PAYMENT_PROOF", `${row.code} (${fileName})`);
      return { ok: true, order: this.orderFromRow(await this.getOrder(id)) };
    });
  }

  async setPaymentStatus(id, status, context = {}, actor = null, note = "") {
    if (!PAYMENT_STATUSES.includes(status)) return { ok: false, error: "Status pembayaran tidak valid." };
    const row = await this.getOrder(id);
    if (!row) return { ok: false, error: "Pesanan tidak ditemukan." };
    if (row.payment_status === status && (status !== "gagal" || !cleanText(note, 300))) {
      return { ok: true, order: this.orderFromRow(row), notifications: [] };
    }
    if (row.status === "batal") return { ok: false, error: "Pesanan dibatalkan tidak dapat diubah pembayarannya." };
    const now = Date.now();
    const cleanNote =
      status === "gagal"
        ? cleanText(note, 300) || "Pembayaran ditolak Kasir. Silakan periksa dan unggah ulang bukti pembayaran."
        : "";
    const shouldAdvanceToDiproses = status === "lunas" && row.status === "baru";
    const nextStatus = shouldAdvanceToDiproses ? "diproses" : row.status;
    const history = safeJsonArray(row.history);
    history.push({ status: nextStatus, payment: status, at: new Date(now).toISOString(), by: actor && actor.name });
    await this.r(
      `UPDATE shop_orders
         SET payment_status = ?,
             payment_verified_at = ?,
             payment_note = ?,
             status = ?,
             forwarded_at = COALESCE(forwarded_at, ?),
             history = ?,
             updated_at = ?
       WHERE id = ?`,
      status,
      status === "lunas" ? now : null,
      cleanNote,
      nextStatus,
      shouldAdvanceToDiproses ? now : null,
      JSON.stringify(history),
      now,
      id,
    );
    const stage =
      status === "lunas"
        ? "dibayar"
        : status === "gagal"
          ? "pembayaran_gagal"
          : "pembayaran_diperbarui";
    await this.addTimeline(
      id,
      stage,
      actor,
      status === "lunas"
        ? "Kasir mengonfirmasi pembayaran pesanan."
        : status === "gagal"
          ? cleanNote
          : "Status pembayaran diperbarui Kasir.",
      now,
      nextStatus,
    );
    if (shouldAdvanceToDiproses) {
      await this.addTimeline(
        id,
        "diproses",
        actor,
        "Pembayaran berhasil diverifikasi; pesanan diteruskan untuk diproses.",
        now + 1,
        "diproses",
      );
    }
    let notifications = [];
    if (status === "lunas") {
      const notification = await this.enqueueNotification(id, "dibayar", actor);
      if (notification) notifications.push(notification);
      await this.recordEvent(
        context,
        "purchase",
        { value: Math.max(0, Number(row.total) || 0), items_count: safeJsonArray(row.items).length },
        now,
        id,
      );
    }
    await this.log(actor, "ORDER_PAYMENT", `${row.code} -> ${status}`);
    return {
      ok: true,
      order: this.orderFromRow(await this.getOrder(id)),
      notifications,
    };
  }

  async listOrders(customer, all = false) {
    let rows;
    if (all) {
      rows = await this.q("SELECT * FROM shop_orders ORDER BY created_at DESC LIMIT 500");
    } else if (customer && customer.role === "warehouse") {
      rows = await this.q("SELECT * FROM shop_orders WHERE status NOT IN ('selesai', 'batal') ORDER BY created_at DESC LIMIT 200");
    } else {
      rows = await this.q(
        "SELECT * FROM shop_orders WHERE customer_id = ? ORDER BY created_at DESC LIMIT 200",
        customer && customer.id ? customer.id : "",
      );
    }
    return rows.map((row) => this.orderFromRow(row));
  }

  /** Satu-satunya jalur perubahan status pesanan; dipanggil Kasir, Gudang, dan Pesanan Saya. */
  async advanceOrder(id, payload, actor, context = {}) {
    // Perubahan status, penulisan timeline, dan pengembalian stok berjalan
    // sebagai satu transaksi logis; dua pembatalan bersamaan tidak mungkin
    // mengembalikan stok dua kali.
    return this._locked(() => this.advanceOrderLocked(id, payload, actor, context));
  }

  async advanceOrderLocked(id, payload, actor, context = {}) {
    const row = await this.getOrder(id);
    if (!row) return { ok: false, error: "Pesanan tidak ditemukan." };
    const action = cleanText(payload && payload.action, 40);
    const role = cleanText(actor && actor.role, 20);
    const now = Date.now();
    const isStaff = ["owner", "cashier", "warehouse"].includes(role);
    const isCustomer = role === "customer";
    const owns = Boolean(actor && actor.id && row.customer_id === actor.id);
    if (isCustomer && !owns) return { ok: false, error: "Pesanan ini bukan milik Anda." };

    let next = row.status;
    let stage = "";
    let note = cleanText(payload && payload.note, 300);
    const patch = {};
    let extraStages = [];

    if (action === "cancel_order") {
      const allowedCustomer = isCustomer && row.status === "baru" && row.payment_status !== "lunas";
      const allowedStaff = isStaff && ["baru", "diproses", "disiapkan", "dikemas"].includes(row.status);
      if (!allowedCustomer && !allowedStaff) {
        return { ok: false, error: "Pesanan tidak dapat dibatalkan pada status ini." };
      }
      next = "batal";
      stage = "batal";
      patch.cancelled_at = now;
      note = note || (isCustomer ? "Pelanggan membatalkan pesanan." : "Petugas membatalkan pesanan.");
    } else if (action === "forward_to_warehouse") {
      if (!["owner", "cashier"].includes(role)) return { ok: false, error: "Hanya Kasir yang dapat meneruskan pesanan." };
      if (row.status !== "baru") return { ok: false, error: "Pesanan tidak dalam status baru." };
      const forceForward =
        payload && (payload.forceForward === true || payload.forceForward === "true" || payload.forceForward === 1);
      if (row.payment_status !== "lunas" && !forceForward) {
        return { ok: false, error: "Verifikasi pembayaran terlebih dahulu sebelum diteruskan ke Gudang." };
      }
      next = "diproses";
      stage = "diproses";
      patch.forwarded_at = now;
      await this.ensurePrepItems(id, safeJsonArray(row.items));
    } else if (action === "start_prep") {
      if (!["owner", "warehouse"].includes(role)) return { ok: false, error: "Hanya Gudang yang dapat memulai persiapan." };
      if (row.status !== "diproses") return { ok: false, error: "Pesanan belum diteruskan Kasir ke Gudang." };
      next = "disiapkan";
      stage = "disiapkan";
      await this.ensurePrepItems(id, safeJsonArray(row.items));
    } else if (action === "mark_packed") {
      if (!["owner", "warehouse"].includes(role)) return { ok: false, error: "Hanya Gudang yang dapat menandai pengemasan." };
      if (!["disiapkan", "dikemas"].includes(row.status)) return { ok: false, error: "Pesanan belum siap ditandai selesai dikemas." };
      next = "dikemas";
      stage = "dikemas";
      patch.packed_at = row.packed_at || now;
    } else if (action === "mark_ready") {
      if (!["owner", "warehouse"].includes(role)) return { ok: false, error: "Hanya Gudang yang dapat menandai siap dikirim." };
      if (!["dikemas", "siap_dikirim"].includes(row.status)) return { ok: false, error: "Barang belum selesai dikemas." };
      next = "siap_dikirim";
      stage = "siap_dikirim";
      patch.ready_at = row.ready_at || now;
    } else if (action === "mark_shipped") {
      if (!["owner", "cashier"].includes(role)) return { ok: false, error: "Hanya Kasir yang dapat mengirim pesanan." };
      if (!["siap_dikirim", "dikemas", "dikirim"].includes(row.status)) {
        return { ok: false, error: "Pesanan belum siap dikirim dari Gudang." };
      }
      const internal =
        payload &&
        (payload.internal === true || payload.internal === "true" || payload.internal === 1 || row.shipping_internal === 1);
      const courier =
        cleanText(payload && payload.courierName, 80) ||
        cleanText(row.courier_name, 80) ||
        (internal ? "Kurir Internal Toko Mertani" : "");
      const tracking = cleanText(payload && payload.trackingNumber, 60) || cleanText(row.tracking_number, 60);
      if (!internal && !courier) return { ok: false, error: "Nama kurir/ekspedisi wajib diisi." };
      if (!internal && !tracking) return { ok: false, error: "Nomor resi wajib diisi untuk ekspedisi external." };
      next = "dikirim";
      stage = "dikirim";
      patch.shipping_courier = cleanText(payload && payload.courier, 20) || cleanText(row.shipping_courier, 20) || (internal ? "internal" : courier);
      patch.courier_name = courier;
      patch.tracking_number = internal ? "" : tracking;
      patch.shipping_internal = internal ? 1 : 0;
      patch.shipping_etd = cleanText(payload && payload.etd, 80);
      patch.shipped_at = row.shipped_at || now;
    } else if (action === "mark_in_transit") {
      if (!["owner", "cashier"].includes(role)) return { ok: false, error: "Role ini tidak dapat memperbarui pengiriman." };
      if (row.status !== "dikirim") return { ok: false, error: "Pesanan belum dinyatakan dikirim." };
      next = "dalam_perjalanan";
      stage = "dalam_perjalanan";
      patch.in_transit_at = row.in_transit_at || now;
    } else if (action === "mark_delivered") {
      if (!["owner", "cashier"].includes(role)) return { ok: false, error: "Role ini tidak dapat memperbarui pengiriman." };
      if (!["dikirim", "dalam_perjalanan"].includes(row.status)) return { ok: false, error: "Pesanan masih dalam pengiriman." };
      next = "sampai";
      stage = "sampai";
      patch.delivered_at = now;
      note = note || "Paket tiba di alamat tujuan; menunggu konfirmasi pelanggan.";
    } else if (action === "confirm_receipt") {
      const allowedCustomer = isCustomer && owns && row.status === "sampai";
      const allowedStaff = ["owner", "cashier"].includes(role) && row.status === "sampai";
      if (!allowedCustomer && !allowedStaff) {
        return { ok: false, error: "Konfirmasi hanya tersedia jika pesanan sudah sampai." };
      }
      next = "selesai";
      stage = "diterima";
      extraStages = ["selesai"];
      patch.confirmed_at = now;
      patch.confirmed_by = actor && actor.id ? actor.id : null;
      patch.confirmed_by_name = actor ? cleanText(actor.name, 100) : "Petugas";
      note = note || (isCustomer ? "Pelanggan mengonfirmasi pesanan diterima." : "Petugas mengonfirmasi penerimaan atas nama pelanggan.");
    } else if (action === "update_prep") {
      if (!["owner", "warehouse"].includes(role)) return { ok: false, error: "Hanya Gudang yang dapat memperbarui persiapan." };
      if (!["diproses", "disiapkan", "dikemas"].includes(row.status)) return { ok: false, error: "Persiapan sudah tidak dapat diubah." };
      await this.ensurePrepItems(id, safeJsonArray(row.items));
      for (const item of Array.isArray(payload.items) ? payload.items : []) {
        const productId = cleanText(item && item.productId, 80);
        if (!productId) continue;
        await this.r(
          `UPDATE order_prep_items
             SET picked_qty = ?, packed_qty = ?, note = ?, updated_at = ?
           WHERE order_id = ? AND product_id = ?`,
          Math.max(0, Number(item.pickedQty) || 0),
          Math.max(0, Number(item.packedQty) || 0),
          cleanText(item.note, 300),
          now,
          id,
          productId,
        );
      }
      patch.prep_note = cleanText(payload && payload.prepNote, 300);
      await this.r(
        "UPDATE shop_orders SET prep_note = ?, updated_at = ? WHERE id = ?",
        patch.prep_note,
        now,
        id,
      );
      await this.log(actor, "ORDER_PREP", `${row.code} diperbarui Gudang`);
      return { ok: true, order: this.orderFromRow(await this.getOrder(id)), notifications: [] };
    } else if (action === "update_shipping") {
      if (!["owner", "cashier"].includes(role)) return { ok: false, error: "Hanya Kasir yang dapat mengubah data pengiriman." };
      patch.courier_name = cleanText(payload && payload.courierName, 80);
      patch.tracking_number = cleanText(payload && payload.trackingNumber, 60);
      patch.shipping_etd = cleanText(payload && payload.etd, 80);
      await this.r(
        `UPDATE shop_orders SET courier_name = ?, tracking_number = ?, shipping_etd = ?, updated_at = ?
         WHERE id = ?`,
        patch.courier_name,
        patch.tracking_number,
        patch.shipping_etd,
        now,
        id,
      );
      await this.log(actor, "ORDER_SHIPPING_UPDATE", `${row.code} data pengiriman diperbarui`);
      return { ok: true, order: this.orderFromRow(await this.getOrder(id)), notifications: [] };
    } else {
      return { ok: false, error: "Aksi pesanan tidak dikenal." };
    }

    if (next === "batal" && row.status !== "batal") {
      const { products } = await this.getCatalog();
      safeJsonArray(row.items).forEach((line) => {
        const product = products.find((item) => item.id === line.id);
        if (product) product.stock += Math.max(0, Number(line.qty) || 0);
      });
      await this.setCatalog(products);
    }

    const history = safeJsonArray(row.history);
    history.push({
      status: next,
      action,
      at: new Date(now).toISOString(),
      by: actor ? actor.name : "Sistem",
      note: note || undefined,
    });
    const columns = ["status = ?", "history = ?", "updated_at = ?"];
    const values = [next, JSON.stringify(history), now];
    for (const [column, value] of Object.entries(patch)) {
      columns.push(`${column} = ?`);
      values.push(value);
    }
    values.push(id);
    await this.r(
      `UPDATE shop_orders SET ${columns.join(", ")} WHERE id = ?`,
      ...values,
    );

    await this.addTimeline(id, stage, actor, note, now, next);
    for (const extra of extraStages) await this.addTimeline(id, extra, actor, note, now, next);

    const notifications = [];
    const definition = TIMELINE_STAGES.find((item) => item.key === stage);
    if (definition && definition.notification) {
      const notification = await this.enqueueNotification(id, stage, actor);
      if (notification) notifications.push(notification);
    }
    if (next === "selesai") {
      await this.recordEvent(
        context,
        "purchase",
        { value: Math.max(0, Number(row.total) || 0), items_count: safeJsonArray(row.items).length },
        now,
        id,
      );
    }
    await this.log(actor, "ORDER_STATUS", `${row.code} -> ${next} (${action})`);
    return { ok: true, order: this.orderFromRow(await this.getOrder(id)), notifications };
  }

  /** Kompatibilitas dengan UI lama: status dipetakan ke aksi baru. */
  async updateOrderStatus(id, status, actor, context = {}) {
    const map = {
      diproses: "forward_to_warehouse",
      dikirim: "mark_shipped",
      selesai: "confirm_receipt",
      batal: "cancel_order",
    };
    if (!map[status]) {
      return { ok: false, error: "Status lama tidak lagi didukung. Gunakan endpoint /action." };
    }
    return this.advanceOrder(id, { action: map[status] }, actor, context);
  }

  /* ------------------------------------------------------------------ */
  /* Analitik internal & ongkir (database yang sama dengan toko)        */
  /* ------------------------------------------------------------------ */

  async registerVisitor(hash, now) {
    await this.r(
      "INSERT OR IGNORE INTO web_visitors (token_hash, created_at, last_seen) VALUES (?, ?, ?)",
      hash,
      now,
      now,
    );
    await this.r("UPDATE web_visitors SET last_seen = ? WHERE token_hash = ?", now, hash);
  }

  async ensureSession(visitorHash, sid, user, meta, isPageView, now) {
    const current = sid
      ? (await this.q("SELECT * FROM web_sessions WHERE id = ? LIMIT 1", sid))[0]
      : null;
    if (
      !current ||
      current.visitor_hash !== visitorHash ||
      now - current.last_seen > TRACK_SESSION_IDLE_MS
    ) {
      const id = "ws_" + bytesToBase64Url(crypto.getRandomValues(new Uint8Array(18)));
      await this.r(
        `INSERT INTO web_sessions
          (id, visitor_hash, user_id, started_at, last_seen, device, referrer, landing_path, pageviews)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        visitorHash,
        user ? user.id : null,
        now,
        now,
        cleanText(meta.device, 20) || "desktop",
        cleanText(meta.referrer, 200),
        cleanText(meta.path, 200),
        isPageView ? 1 : 0,
      );
      return { id, created: true };
    }
    await this.r(
      `UPDATE web_sessions
          SET last_seen = ?, user_id = COALESCE(?, user_id), pageviews = pageviews + ?
        WHERE id = ?`,
      now,
      user ? user.id : null,
      isPageView ? 1 : 0,
      sid,
    );
    return { id: sid, created: false };
  }

  async recordEvent(context, event, props, now = Date.now(), orderId = null) {
    const values = [
      cleanText(context.sessionId, 120),
      cleanText(context.visitorHash, 120),
      context.user && context.user.id ? context.user.id : null,
      event,
      cleanText(context.path, 200),
      JSON.stringify(props || {}),
      orderId,
      now,
    ];
    const columns = `(session_id, visitor_hash, user_id, event, path, props, order_id, created_at)`;
    // purchase hanya boleh tercatat sekali per pesanan yang dikonfirmasi backend.
    const verb = event === "purchase" ? "INSERT OR IGNORE" : "INSERT";
    await this.r(`${verb} INTO analytics_events ${columns} VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, ...values);
  }

  async getSetting(key) {
    const row = (await this.q("SELECT value FROM shipping_settings WHERE key = ? LIMIT 1", key))[0];
    return row ? row.value : null;
  }

  async setSetting(key, value) {
    await this.r(
      "INSERT OR REPLACE INTO shipping_settings (key, value, updated_at) VALUES (?, ?, ?)",
      key,
      String(value),
      Date.now(),
    );
  }

  async shippingChecksToday(identityKey, day) {
    const row = (await this.q(
        "SELECT COUNT(*) AS n FROM shipping_checks WHERE identity_key = ? AND day = ?",
        identityKey,
        day,
      ))[0];
    return Number(row && row.n) || 0;
  }

  /** Klaim kuota atomik: hitung pemakaian kedua identitas lalu reservasi sebelum fetch. */
  async claimShippingCheck(identityKeys, day, limit, check) {
    return this._locked(async () => {
      const keys = (identityKeys || []).filter(Boolean);
      if (!keys.length) return false;
      const counts = await Promise.all(keys.map((key) => this.shippingChecksToday(key, day)));
      if (Math.max(0, ...counts) >= limit) return false;
      await this.r(
        `INSERT INTO shipping_checks
          (id, identity_key, day, courier, destination, weight_grams, rate_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
        check.id,
        check.identityKey,
        check.day,
        check.courier,
        check.destination,
        check.weightGrams,
        check.createdAt,
      );
      return true;
    });
  }

  async releaseShippingCheck(id) {
    await this.r("DELETE FROM shipping_checks WHERE id = ?", id);
  }

  async saveShippingCheck(check) {
    const originId = cleanText(check && check.originId, 40);
    const originLabel = cleanText(check && check.originLabel, 220);
    const destinationId = cleanText(check && check.destinationId, 40);
    const destinationLabel = cleanText(check && check.destinationLabel, 220);
    const courier = cleanText(check && check.courier, 20).toLowerCase();
    const courierName = cleanText(check && check.courierName, 100);
    const quotes = Array.isArray(check && check.quotes) ? check.quotes : [];
    if (!originId || !originLabel || !destinationId || !destinationLabel || !courier || !courierName || !quotes.length) {
      throw new Error("Data kutipan ongkir tidak lengkap.");
    }
    await this.r(
      `INSERT INTO shipping_checks
        (id, identity_key, day, courier, destination, weight_grams, rate_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET courier = excluded.courier,
         destination = excluded.destination, weight_grams = excluded.weight_grams,
         rate_count = excluded.rate_count`,
      check.id,
      check.identityKey,
      check.day,
      courier,
      destinationLabel,
      check.weightGrams,
      quotes.length,
      check.createdAt,
    );
    try {
      for (const quote of quotes) {
        const quoteId = cleanText(quote && quote.id, 120);
        const quoteCourier = cleanText((quote && quote.courier) || courier, 20).toLowerCase();
        const quoteCourierName = cleanText((quote && quote.courierName) || courierName, 100) || courierName;
        const service = cleanText(quote && quote.service, 80);
        const description = cleanText(quote && quote.description, 160);
        const etd = cleanText(quote && quote.etd, 60);
        const cost = Math.max(0, Math.floor(Number(quote && quote.cost) || 0));
        if (!quoteId || !service || cost <= 0) {
          throw new Error("Detail tarif pengiriman tidak valid.");
        }
        await this.r(
          `INSERT INTO shipping_quotes
            (id, check_id, identity_key, origin_id, origin_label, destination_id, destination_label,
             courier, courier_name, service, description, cost, etd, weight_grams,
             address_fingerprint, items_fingerprint, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          quoteId,
          check.id,
          check.identityKey,
          originId,
          originLabel,
          destinationId,
          destinationLabel,
          quoteCourier,
          quoteCourierName,
          service,
          description,
          cost,
          etd,
          check.weightGrams,
          check.addressFingerprint || "",
          check.itemsFingerprint || "",
          check.createdAt,
        );
      }
    } catch (error) {
      try {
        await this.r("DELETE FROM shipping_quotes WHERE check_id = ?", check.id);
      } catch { /* abaikan error pembersihan */ }
      throw error;
    }
  }

  async findShippingQuote(id, identityKey) {
    return (
      (await this.q(
          `SELECT * FROM shipping_quotes
            WHERE id = ? AND identity_key = ? AND created_at >= ?
              AND used_in_order IS NULL
            LIMIT 1`,
          id,
          identityKey,
          Date.now() - SHIPPING_QUOTE_TTL_MS,
        ))[0] || null
    );
  }

  async markShippingQuoteUsed(id, orderId) {
    await this.r(
      "UPDATE shipping_quotes SET used_in_order = ? WHERE id = ? AND used_in_order IS NULL",
      orderId,
      id,
    );
  }

  async analyticsSummary(from, to) {
    const events = await this.q(
        `SELECT session_id, visitor_hash, event, path, props, created_at
           FROM analytics_events WHERE created_at >= ? AND created_at < ?`,
        from,
        to,
      );
    const sessions = await this.q(
        `SELECT id, visitor_hash, device, referrer, pageviews, started_at
           FROM web_sessions WHERE last_seen >= ? AND started_at < ?`,
        from,
        to,
      );
    const orders = await this.q(
        `SELECT * FROM shop_orders
          WHERE channel = 'toko' AND created_at >= ? AND created_at < ?`,
        from,
        to,
      );
    const checks = await this.q(
        "SELECT courier, created_at FROM shipping_checks WHERE created_at >= ? AND created_at < ?",
        from,
        to,
      );
    const quotes = await this.q(
        `SELECT check_id, cost, courier, used_in_order FROM shipping_quotes
          WHERE created_at >= ? AND created_at < ?`,
        from,
        to,
      );

    const eventCount = (name) => events.reduce((n, e) => n + (e.event === name ? 1 : 0), 0);
    const visitorIds = new Set([
      ...events.map((e) => e.visitor_hash).filter(Boolean),
      ...sessions.map((s) => s.visitor_hash).filter(Boolean),
    ]);
    const uniqueVisitors = visitorIds.size;

    const pages = {};
    const devices = {};
    const sources = {};
    const categories = new Map();
    const viewed = new Map();
    const added = new Map();
    const bought = new Map();
    const couriers = {};
    const statusSummary = {};
    const paymentSummary = {};
    const ordersByDay = {};
    const revenueByDay = {};
    const visitorsByDay = new Map();

    for (const event of events) {
      const day = wibDay(event.created_at);
      if (event.visitor_hash) {
        if (!visitorsByDay.has(day)) visitorsByDay.set(day, new Set());
        visitorsByDay.get(day).add(event.visitor_hash);
      }
      const props = safeJsonObject(event.props);
      if (event.event === "page_view") increment(pages, event.path || "/", 1);
      if (event.event === "category_click") bumpMap(categories, cleanText(props.category, 120) || "Lainnya", 1);
      if (event.event === "view_item") {
        bumpMap(viewed, cleanText(props.product_id, 80) || "-", 1, {
          name: cleanText(props.product_name, 120),
          category: cleanText(props.category, 120),
        });
        if (props.category) bumpMap(categories, cleanText(props.category, 120), 0);
      }
      if (event.event === "add_to_cart") {
        bumpMap(added, cleanText(props.product_id, 80) || "-", 1, {
          name: cleanText(props.product_name, 120),
          category: cleanText(props.category, 120),
        });
      }
    }
    for (const session of sessions) {
      increment(devices, session.device || "desktop", 1);
      increment(sources, session.referrer || "Direct", 1);
    }
    for (const check of checks) increment(couriers, check.courier || "-", 1);

    const successful = orders.filter(
      (o) => o.status === "selesai" && o.payment_status !== "gagal",
    );
    const pending = orders.filter(
      (o) =>
        o.status !== "batal" &&
        o.status !== "selesai" &&
        ["belum_dibayar", "menunggu_verifikasi"].includes(o.payment_status),
    );
    const cancelled = orders.filter((o) => o.status === "batal");
    const revenue = successful.reduce((sum, o) => sum + (Number(o.total) || 0), 0);
    for (const order of orders) {
      increment(statusSummary, order.status || "-", 1);
      increment(paymentSummary, order.payment || "-", 1);
      const day = wibDay(order.created_at);
      increment(ordersByDay, day, 1);
      if (order.status === "selesai" && order.payment_status !== "gagal") {
        increment(revenueByDay, day, Number(order.total) || 0);
      }
      if (order.status === "selesai" && order.payment_status !== "gagal") {
        for (const line of safeJsonArray(order.items)) {
          bumpMap(bought, cleanText(line.id, 80) || "-", Number(line.qty) || 0, {
            name: cleanText(line.name, 120),
            category: cleanText(line.category, 120),
          });
        }
      }
    }

    const cheapestPerCheck = new Map();
    for (const quote of quotes) {
      const cost = Math.max(0, Number(quote.cost) || 0);
      const previous = cheapestPerCheck.get(quote.check_id);
      if (previous === undefined || cost < previous) cheapestPerCheck.set(quote.check_id, cost);
    }
    const recordedCosts = [...cheapestPerCheck.values()];
    const averageShippingCost = recordedCosts.length
      ? Math.round(recordedCosts.reduce((a, b) => a + b, 0) / recordedCosts.length)
      : 0;
    const checkoutSessions = new Set(
      events.filter((e) => e.event === "begin_checkout" && e.session_id).map((e) => e.session_id),
    );
    for (const event of events) {
      if (event.event === "order_created" && event.session_id) checkoutSessions.delete(event.session_id);
    }
    const pageviews = eventCount("page_view");
    const trend = [];
    for (let t = from; t < to && trend.length < 92; t += 24 * 60 * 60 * 1000) {
      const day = wibDay(t);
      trend.push({
        day,
        visitors: (visitorsByDay.get(day) || new Set()).size,
        pageviews: 0,
        orders: Number(ordersByDay[day]) || 0,
        revenue: Number(revenueByDay[day]) || 0,
      });
    }
    const pageviewByDay = {};
    for (const event of events) {
      if (event.event === "page_view") increment(pageviewByDay, wibDay(event.created_at), 1);
    }
    for (const row of trend) row.pageviews = Number(pageviewByDay[row.day]) || 0;

    return {
      range: { from: wibDay(from), to: wibDay(to - 1) },
      traffic: {
        totalVisitors: events.length,
        uniqueVisitors,
        sessions: sessions.length,
        pageviews,
        topPages: topEntries(pages, 8),
        devices: topEntries(devices, 6),
        sources: topEntries(sources, 6),
        trend,
      },
      products: {
        views: eventCount("view_item"),
        topViewed: topEntries(viewed, 8),
        topAdded: topEntries(added, 8),
        topPurchased: topEntries(bought, 8),
        topCategories: topEntries(categories, 8),
      },
      engagement: {
        whatsappClicks: eventCount("whatsapp_click"),
        searches: eventCount("search"),
        categoryClicks: eventCount("category_click"),
        addToCart: eventCount("add_to_cart"),
        beginCheckout: eventCount("begin_checkout"),
        abandonedCarts: checkoutSessions.size,
      },
      sales: {
        onlineOrders: orders.length,
        successful: successful.length,
        pendingPayment: pending.length,
        cancelled: cancelled.length,
        revenue,
        averageOrderValue: successful.length ? Math.round(revenue / successful.length) : 0,
        conversionRate: uniqueVisitors
          ? Math.round((successful.length / uniqueVisitors) * 10000) / 100
          : 0,
        statusSummary: topEntries(statusSummary, 8),
        paymentSummary: topEntries(paymentSummary, 8),
      },
      shipping: {
        checks: checks.length,
        popularCourier: topEntries(couriers, 1)[0] || null,
        averageCost: averageShippingCost,
        checkoutsWithShipping: orders.filter((o) => (Number(o.shipping_cost) || 0) > 0).length,
        courierBreakdown: topEntries(couriers, 8),
      },
    };
  }
}

function increment(target, key, amount = 1) {
  target[key] = (Number(target[key]) || 0) + (Number(amount) || 0);
}

function bumpMap(target, key, amount = 1, extra = {}) {
  const existing = target.get(key) || { key, count: 0, ...extra };
  existing.count += Number(amount) || 0;
  if (extra.name) existing.name = extra.name;
  if (extra.category) existing.category = extra.category;
  target.set(key, existing);
}

function topEntries(source, limit = 8) {
  const pairs = source instanceof Map ? [...source.entries()] : Object.entries(source);
  return pairs
    .map(([key, value]) =>
      value && typeof value === "object" && "count" in value
        ? { key, ...value }
        : { key, count: Number(value) || 0 },
    )
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}

function safeJsonObject(value) {
  try {
    const parsed = JSON.parse(value || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function safeJsonArray(value) {
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ */
/* Worker                                                              */
/* ------------------------------------------------------------------ */

function authStub(env) {
  return new D1Store(env);
}

function effectiveStaffUser(user) {
  if (!user || user.role === "customer") return user;
  // Pertahankan role asli agar akun Kasir tidak berubah menjadi Gudang
  // pada pemeriksaan sesi, redirect login, dan pemeriksaan hak akses.
  if (user.role === "cashier") return { ...user, role_label: "Kasir" };
  if (user.role === "warehouse") return { ...user, role_label: "Gudang" };
  if (user.role === "owner") return { ...user, role_label: "Pemilik" };
  return user;
}

async function currentUser(request, env, sessionType = "staff") {
  const cookieName = sessionType === "customer" ? CUSTOMER_COOKIE_NAME : STAFF_COOKIE_NAME;
  const token = readCookie(request.headers.get("Cookie"), cookieName);
  if (!token) return null;
  const user = await authStub(env).getSession(token);
  if (!user) return null;
  if (sessionType === "customer" && user.role !== "customer") return null;
  if (sessionType === "staff" && user.role === "customer") return null;
  return sessionType === "staff" ? effectiveStaffUser(user) : user;
}

async function requireRole(request, env, roles) {
  let user = null;
  if (roles.length === 1 && roles[0] === "customer") {
    user = await currentUser(request, env, "customer");
  } else {
    user = await currentUser(request, env, "staff");
    if ((!user || !roles.includes(user.role)) && roles.includes("customer")) {
      const customer = await currentUser(request, env, "customer");
      if (customer && roles.includes(customer.role)) user = customer;
    }
  }
  if (!user) return { user: null, response: json({ error: "Silakan login terlebih dahulu." }, 401) };
  const roleAllowed = roles.includes(user.role);
  if (!roleAllowed) {
    return { user, response: json({ error: "Akses ditolak untuk peran ini." }, 403) };
  }
  return { user, response: null };
}

function canReadOrder(user, order) {
  if (!user || !order) return false;
  if (user.role !== "customer") return true;
  const orderCustomerId = order.customerId || order.customer_id || "";
  return Boolean(orderCustomerId && orderCustomerId === user.id);
}

/** Satu-satunya tempat API key RajaOngkir dipakai: di server, tidak di browser. */
async function rajaongkirRequest(env, path, options = {}) {
  const key = cleanText(env.RAJAONGKIR_API_KEY, 200);
  if (!key) {
    return {
      configured: false,
      ok: false,
      status: 0,
      errorType: "not_configured",
      metaStatus: "",
      metaMessage: "",
      data: null,
    };
  }
  const redactKey = (text) => {
    const cleaned = cleanText(text, 200);
    return key.length >= 6 ? cleaned.split(key).join("[REDACTED]") : cleaned;
  };
  const target = new URL(`${RAJAONGKIR_BASE}/${path}`);
  for (const [name, value] of Object.entries(options.query || {})) {
    if (value !== undefined && value !== null && value !== "") {
      target.searchParams.set(name, String(value));
    }
  }
  const controller = new AbortController();
  const timeoutMs = clampInt(options.timeoutMs, 1000, 30000, 10000);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const init = {
    method: options.method || "GET",
    headers: { key, Accept: "application/json" },
    signal: controller.signal,
  };
  if (options.body) {
    init.headers["Content-Type"] = "application/x-www-form-urlencoded";
    init.body = new URLSearchParams(options.body).toString();
  }
  try {
    const response = await fetch(target.toString(), init);
    const rawText = await response.text();
    let data = null;
    let parseError = false;
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        parseError = true;
      }
    } else {
      parseError = true;
    }
    const meta = data && typeof data === "object" && data.meta && typeof data.meta === "object" ? data.meta : null;
    const metaStatus = redactKey(meta && meta.status);
    const metaMessage = redactKey(meta && meta.message);
    const ok = Boolean(response.ok && !parseError);
    const errorType = ok ? "" : parseError ? "invalid_json" : "http_error";
    if (!ok) {
      console.error(
        "rajaongkir_request_failed",
        JSON.stringify({
          path: cleanText(path, 80),
          method: init.method,
          status: response.status,
          errorType,
          metaStatus: metaStatus || null,
          metaMessage: metaMessage || null,
        }),
      );
    }
    return {
      configured: true,
      ok,
      status: response.status,
      errorType,
      metaStatus,
      metaMessage,
      data,
    };
  } catch (error) {
    const errorType = error && error.name === "AbortError" ? "timeout" : "network_error";
    console.error(
      "rajaongkir_request_failed",
      JSON.stringify({
        path: cleanText(path, 80),
        method: init.method,
        status: 0,
        errorType,
        metaStatus: null,
        metaMessage: null,
      }),
    );
    return {
      configured: true,
      ok: false,
      status: 0,
      errorType,
      metaStatus: "",
      metaMessage: "",
      data: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

function whatsappProviderConfig(env) {
  const token = cleanText(env.WHATSAPP_API_TOKEN, 300);
  const phoneId = cleanText(env.WHATSAPP_PHONE_NUMBER_ID, 80);
  const base = cleanText(env.WHATSAPP_API_URL, 200) || "https://graph.facebook.com/v21.0";
  if (!token || !phoneId) return null;
  return { token, phoneId, base: base.replace(/\/$/, "") };
}

/**
 * Broadcast otomatis hanya memakai WhatsApp Business API / provider resmi.
 * Status "terkirim" baru disimpan bila provider mengembalikan message id.
 */
async function sendWhatsAppMessage(env, notification) {
  const config = whatsappProviderConfig(env);
  if (!config) {
    return { ok: false, configured: false, provider: "manual", error: "WhatsApp Business API belum dikonfigurasi." };
  }
  const phone = normalizePhone(notification.phone);
  if (!phone || !notification.message) {
    return { ok: false, configured: true, provider: "whatsapp-business-api", error: "Nomor atau pesan tidak tersedia." };
  }
  try {
    const response = await fetch(`${config.base}/${encodeURIComponent(config.phoneId)}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: phone,
        type: "text",
        text: { body: notification.message },
      }),
    });
    const data = await response.json().catch(() => null);
    const messageId = data && Array.isArray(data.messages) && data.messages[0] && data.messages[0].id
      ? String(data.messages[0].id).trim()
      : "";
    if (!response.ok || !messageId) {
      const error =
        (data && data.error && data.error.message) ||
        `Penyedia WhatsApp menolak pesan (${response.status}).`;
      return { ok: false, configured: true, provider: "whatsapp-business-api", error: cleanText(error, 300) };
    }
    return { ok: true, configured: true, provider: "whatsapp-business-api", messageId };
  } catch (error) {
    return {
      ok: false,
      configured: true,
      provider: "whatsapp-business-api",
      error: cleanText(error && error.message, 300) || "Gagal menghubungi penyedia WhatsApp.",
    };
  }
}

async function dispatchOrderNotifications(store, env, notifications, force = false) {
  const results = [];
  for (const notification of (notifications || []).filter(Boolean)) {
    if (!force && notification.status !== "menunggu") {
      results.push(notification);
      continue;
    }
    const result = await sendWhatsAppMessage(env, notification);
    const updated = await store.setNotificationResult(notification.id, result);
    results.push(updated || notification);
  }
  return results;
}

function shippingIdentity(user, visitorHash) {
  if (user && user.id) return `user:${user.id}`;
  return visitorHash ? `visitor:${visitorHash}` : "";
}

/** Saat login, kuota anonim dan kuota akun keduanya ikut dihitung. */
function shippingIdentityKeys(user, visitorHash) {
  return [...new Set([shippingIdentity(user, visitorHash), visitorHash ? `visitor:${visitorHash}` : ""].filter(Boolean))];
}

async function shippingUsedToday(store, user, visitorHash, day) {
  const counts = await Promise.all(
    shippingIdentityKeys(user, visitorHash).map((key) => store.shippingChecksToday(key, day)),
  );
  return counts.length ? Math.max(...counts) : 0;
}

/**
 * Pengunjung dipetakan ke ID acak berbasis cookie HttpOnly. Pelanggan login
 * memakai ID akunnya, sehingga kuota tidak bisa direset dengan menghapus cache.
 */
async function trackingContext(request, env, store, url, options = {}) {
  const cookieHeader = request.headers.get("Cookie");
  const user = await currentUser(request, env);
  const cookies = [];
  const now = Date.now();
  let visitorHash = null;
  const rawVisitor = readCookie(cookieHeader, VISITOR_COOKIE);
  if (rawVisitor) visitorHash = await sha256Hex(rawVisitor);
  if (!visitorHash && options.create !== false) {
    const token = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    visitorHash = await sha256Hex(token);
    cookies.push(visitorCookie(VISITOR_COOKIE, token, url, Math.floor(VISITOR_TTL_MS / 1000)));
  }
  if (visitorHash) await store.registerVisitor(visitorHash, now);

  let sessionId = null;
  if (visitorHash) {
    const session = await store.ensureSession(
      visitorHash,
      readCookie(cookieHeader, TRACK_SESSION_COOKIE),
      user,
      {
        device: deviceFromUserAgent(request.headers.get("User-Agent")),
        referrer: cleanText(options.referrer, 200),
        path: cleanText(options.path, 200),
      },
      Boolean(options.pageView),
      now,
    );
    sessionId = session.id;
    if (session.created) {
      cookies.push(
        visitorCookie(TRACK_SESSION_COOKIE, session.id, url, Math.floor(VISITOR_TTL_MS / 1000)),
      );
    }
  }

  return {
    user,
    visitorHash: visitorHash || "",
    sessionId: sessionId || "",
    identityKey: shippingIdentity(user, visitorHash),
    path: cleanText(options.path, 200),
    cookies,
  };
}

async function resolveShippingOrigin(store, env) {
  const override = Number(env.SHIPPING_ORIGIN_ID);
  if (Number.isInteger(override) && override > 0) {
    return { id: String(override), label: SHIPPING_ORIGIN_LABEL };
  }
  const cached = await store.getSetting("shipping_origin_id");
  if (cached) return { id: cached, label: SHIPPING_ORIGIN_LABEL };

  const result = await rajaongkirRequest(env, "destination/domestic-destination", {
    query: { search: SHIPPING_ORIGIN_SEARCH, limit: 20, offset: 0 },
  });
  if (!result.ok) {
    return { error: "Layanan pencarian lokasi asal sedang tidak tersedia." };
  }
  const rows = Array.isArray(result.data && result.data.data) ? result.data.data : [];
  const target =
    rows.find(
      (row) =>
        String(row.zip_code) === SHIPPING_ORIGIN_SEARCH && /wonosobo/i.test(row.city_name || ""),
    ) ||
    rows.find((row) => String(row.zip_code) === SHIPPING_ORIGIN_SEARCH) ||
    rows[0];
  if (!target || !target.id) {
    return { error: "Lokasi asal Toko Mertani belum dapat ditemukan oleh layanan ongkir." };
  }
  const id = String(target.id);
  await store.setSetting("shipping_origin_id", id);
  return { id, label: target.label || SHIPPING_ORIGIN_LABEL };
}

function analyticsRange(url) {
  const period = cleanText(url.searchParams.get("period"), 20) || "30d";
  const now = Date.now();
  const today = wibDay(now);
  const end = wibDayStart(today) + 24 * 60 * 60 * 1000; // awal hari besok (WIB), eksklusif
  let from;
  if (period === "today") from = wibDayStart(today);
  else if (period === "7d") from = end - 7 * 24 * 60 * 60 * 1000;
  else if (period === "30d") from = end - 30 * 24 * 60 * 60 * 1000;
  else if (period === "month") from = wibDayStart(`${today.slice(0, 8)}01`);
  else if (period === "custom") {
    const startText = cleanText(url.searchParams.get("start"), 10);
    const endText = cleanText(url.searchParams.get("end"), 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startText) || !/^\d{4}-\d{2}-\d{2}$/.test(endText)) {
      return { error: "Rentang tanggal tidak valid." };
    }
    from = wibDayStart(startText);
    const customEnd = wibDayStart(endText) + 24 * 60 * 60 * 1000;
    if (from >= customEnd || customEnd - from > 92 * 24 * 60 * 60 * 1000) {
      return { error: "Rentang tanggal tidak valid atau lebih dari 92 hari." };
    }
    return { period, from, to: customEnd };
  } else return { error: "Periode tidak dikenal." };
  return { period, from, to: end };
}

async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : {};
  } catch {
    return {};
  }
}

function originIsAllowed(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return true; // request same-origin tanpa header Origin
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

async function handleApi(request, env, url) {
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (method !== "GET" && method !== "HEAD" && !originIsAllowed(request)) {
    return json({ error: "Origin tidak diizinkan." }, 403);
  }

  const store = authStub(env);

  if (path === "/api/auth/login" && method === "POST") {
    const { email, password, accountType } = await readJson(request);
    if (!email || !password) {
      return json({ error: "Email dan password wajib diisi." }, 400);
    }
    if (accountType && !["owner", "employee", "any-staff"].includes(accountType)) {
      return json({ error: "Jenis akun tidak valid." }, 400);
    }
    const result = await store.authenticate(email, password);
    if (!result.ok) return json({ error: result.error }, 401);
    if (accountType === "owner" && result.user.role !== "owner") {
      return json({ error: "Akun ini bukan akun Pemilik." }, 403);
    }
    if (accountType === "employee" && result.user.role === "owner") {
      return json({ error: "Akun ini bukan akun Karyawan." }, 403);
    }
    const user = effectiveStaffUser(result.user);
    const token = await store.createSession(result.user.id);
    await store.log(result.user, "LOGIN", `Login sebagai ${user.role_label}`);
    return json(
      { user, redirect: ROLE_LANDING[user.role] },
      200,
      { "Set-Cookie": sessionCookie(token, url, 15 * 60, STAFF_COOKIE_NAME) },
    );
  }

  if (path === "/api/auth/logout" && method === "POST") {
    const token = readCookie(request.headers.get("Cookie"), STAFF_COOKIE_NAME);
    // Cookie tetap dihapus walaupun penyimpanan sesi sedang tidak tersedia.
    // Ini mencegah pengguna terkunci di halaman Kasir saat proses logout.
    try {
      await store.destroySession(token);
    } catch (error) {
      console.error("Gagal menghapus sesi staf saat logout:", error);
    }
    return json(
      { ok: true },
      200,
      { "Set-Cookie": clearCookie(url, STAFF_COOKIE_NAME) },
    );
  }

  if (path === "/api/auth/me" && method === "GET") {
    const user = await currentUser(request, env);
    if (!user) return json({ error: "Belum login." }, 401);
    return json({ user });
  }

  /* ---------------- Customer (Toko) ---------------- */

  if (path === "/api/customer/check-availability" && method === "POST") {
    const requestId = crypto.randomUUID().slice(0, 8);
    logStage("customer_availability", "REQUEST_START", requestId);
    try {
      const result = await store.checkCustomerAvailability(await readJson(request), requestId);
      logStage("customer_availability", "CHECK_COMPLETE", requestId);
      return json({ success: true, ...result, requestId }, 200);
    } catch (error) {
      logApiError("customer_availability", "check_availability", error, requestId);
      return json({
        success: false,
        error: "Terjadi kesalahan pada server. Silakan coba kembali.",
        message: "Terjadi kesalahan pada server. Silakan coba kembali.",
        requestId,
      }, 500);
    }
  }

  if (path === "/api/customer/register" && method === "POST") {
    const requestId = crypto.randomUUID().slice(0, 8);
    logStage("customer_register", "REGISTER_START", requestId);
    let result;
    try {
      const body = await readJson(request);
      result = await store.registerCustomer(body, requestId);
    } catch (error) {
      logApiError("customer_register", "create_account", error, requestId);
      return json({
        success: false,
        error: "Terjadi kesalahan pada server. Silakan coba kembali.",
        message: "Terjadi kesalahan pada server. Silakan coba kembali.",
        requestId,
      }, 500);
    }
    if (!result.ok) {
      const conflict = /sudah terdaftar|dipakai akun staf/i.test(result.error || "");
      const message = result.error || "Pendaftaran gagal.";
      return json({ success: false, error: message, message, requestId }, conflict ? 409 : 400);
    }
    try {
      const token = await store.createSession(result.customer.id, requestId);
      await store.log(
        result.customer,
        "CUSTOMER_REGISTER",
        "Pendaftaran akun pelanggan berhasil.",
        requestId,
      );
      // Daftar Akun tidak memakai OTP/email/WhatsApp; notifikasi pesanan tidak terlibat.
      logStage("customer_register", "NOTIFICATION_SKIPPED", requestId, { reason: "not_used" });
      logStage("customer_register", "REGISTER_SUCCESS", requestId);
      return json(
        { success: true, user: result.customer, redirect: CUSTOMER_LANDING, message: "Pendaftaran berhasil.", requestId },
        201,
        { "Set-Cookie": sessionCookie(token, url, SESSION_TTL_MS / 1000, CUSTOMER_COOKIE_NAME) },
      );
    } catch (error) {
      logApiError("customer_register", "create_session_or_log", error, requestId);
      return json({
        success: false,
        error: "Terjadi kesalahan pada server. Silakan coba kembali.",
        message: "Terjadi kesalahan pada server. Silakan coba kembali.",
        requestId,
      }, 500);
    }
  }

  if (path === "/api/customer/login" && method === "POST") {
    const { email, password } = await readJson(request);
    if (!email || !password) {
      return json({ error: "Email dan password wajib diisi." }, 400);
    }
    const result = await store.authenticateCustomer(email, password);
    if (!result.ok) return json({ error: result.error }, 401);
    const token = await store.createSession(result.customer.id);
    await store.log(result.customer, "CUSTOMER_LOGIN", result.customer.email);
    return json(
      { user: result.customer, redirect: CUSTOMER_LANDING },
      200,
      { "Set-Cookie": sessionCookie(token, url, SESSION_TTL_MS / 1000, CUSTOMER_COOKIE_NAME) },
    );
  }

  if (path === "/api/customer/logout" && method === "POST") {
    const token = readCookie(request.headers.get("Cookie"), CUSTOMER_COOKIE_NAME);
    await store.destroySession(token);
    return json({ ok: true }, 200, { "Set-Cookie": clearCookie(url, CUSTOMER_COOKIE_NAME) });
  }

  if (path === "/api/customer/me" && method === "GET") {
    const user = await currentUser(request, env, "customer");
    if (!user) return json({ user: null });
    return json({ user });
  }

  if (path === "/api/customer/profile" && method === "PATCH") {
    const { user, response } = await requireRole(request, env, ["customer"]);
    if (response) return response;
    const result = await store.updateCustomerProfile(user.id, await readJson(request));
    if (!result.ok) return json({ error: result.error }, 400);
    return json({ user: result.customer }, 200, { "Cache-Control": "no-store" });
  }

  if (path === "/api/customer/password" && method === "POST") {
    const { user, response } = await requireRole(request, env, ["customer"]);
    if (response) return response;
    const body = await readJson(request);
    const result = await store.changeCustomerPassword(user.id, body.oldPassword, body.newPassword);
    if (!result.ok) return json({ error: result.error }, 400);
    return json({ ok: true }, 200, { "Cache-Control": "no-store" });
  }

  if (path === "/api/customer/tickets" && method === "GET") {
    const { user, response } = await requireRole(request, env, ["customer"]);
    if (response) return response;
    return json({ tickets: await store.listSupportTickets(user.id, false) }, 200, { "Cache-Control": "no-store" });
  }

  if (path === "/api/customer/tickets" && method === "POST") {
    const { user, response } = await requireRole(request, env, ["customer"]);
    if (response) return response;
    const result = await store.createSupportTicket(user, await readJson(request));
    if (!result.ok) return json({ error: result.error }, 400);
    return json({ ticket: result.ticket }, 201, { "Cache-Control": "no-store" });
  }

  const customerTicketAttachmentMatch = path.match(/^\/api\/customer\/tickets\/([^/]+)\/attachment$/);
  if (customerTicketAttachmentMatch && method === "GET") {
    const { user, response } = await requireRole(request, env, ["customer"]);
    if (response) return response;
    const attachment = await store.getSupportAttachment(decodeURIComponent(customerTicketAttachmentMatch[1]), user.id, false);
    if (!attachment) return json({ error: "Lampiran tidak ditemukan." }, 404);
    return new Response(base64ToBytes(attachment.dataBase64), {
      status: 200,
      headers: { "Content-Type": attachment.mimeType, "Content-Disposition": "inline; filename*=UTF-8''" + encodeURIComponent(attachment.name), "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
  }

  const customerTicketMatch = path.match(/^\/api\/customer\/tickets\/([^/]+)$/);
  if (customerTicketMatch && method === "GET") {
    const { user, response } = await requireRole(request, env, ["customer"]);
    if (response) return response;
    const ticket = await store.getSupportTicket(decodeURIComponent(customerTicketMatch[1]), user.id, false);
    if (!ticket) return json({ error: "Laporan tidak ditemukan." }, 404);
    return json({ ticket }, 200, { "Cache-Control": "no-store" });
  }

  const customerTicketMessageMatch = path.match(/^\/api\/customer\/tickets\/([^/]+)\/messages$/);
  if (customerTicketMessageMatch && method === "POST") {
    const { user, response } = await requireRole(request, env, ["customer"]);
    if (response) return response;
    const result = await store.addSupportMessage(decodeURIComponent(customerTicketMessageMatch[1]), user, (await readJson(request)).message);
    if (!result.ok) return json({ error: result.error }, 400);
    return json({ ticket: result.ticket }, 201, { "Cache-Control": "no-store" });
  }

  if (path === "/api/support/tickets" && method === "GET") {
    const { user, response } = await requireRole(request, env, ["owner", "cashier"]);
    if (response) return response;
    return json({ tickets: await store.listSupportTickets("", true) }, 200, { "Cache-Control": "no-store" });
  }

  const staffTicketAttachmentMatch = path.match(/^\/api\/support\/tickets\/([^/]+)\/attachment$/);
  if (staffTicketAttachmentMatch && method === "GET") {
    const { response } = await requireRole(request, env, ["owner", "cashier"]);
    if (response) return response;
    const attachment = await store.getSupportAttachment(decodeURIComponent(staffTicketAttachmentMatch[1]), "", true);
    if (!attachment) return json({ error: "Lampiran tidak ditemukan." }, 404);
    return new Response(base64ToBytes(attachment.dataBase64), {
      status: 200,
      headers: { "Content-Type": attachment.mimeType, "Content-Disposition": "inline; filename*=UTF-8''" + encodeURIComponent(attachment.name), "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
  }

  const staffTicketMatch = path.match(/^\/api\/support\/tickets\/([^/]+)$/);
  if (staffTicketMatch && method === "GET") {
    const { response } = await requireRole(request, env, ["owner", "cashier"]);
    if (response) return response;
    const ticket = await store.getSupportTicket(decodeURIComponent(staffTicketMatch[1]), "", true);
    if (!ticket) return json({ error: "Laporan tidak ditemukan." }, 404);
    return json({ ticket }, 200, { "Cache-Control": "no-store" });
  }

  if (staffTicketMatch && method === "PATCH") {
    const { user, response } = await requireRole(request, env, ["owner", "cashier"]);
    if (response) return response;
    const body = await readJson(request);
    const result = await store.updateSupportTicketStatus(decodeURIComponent(staffTicketMatch[1]), user, body.status, body.reason);
    if (!result.ok) return json({ error: result.error }, 400);
    return json({ ticket: result.ticket }, 200, { "Cache-Control": "no-store" });
  }

  const staffTicketMessageMatch = path.match(/^\/api\/support\/tickets\/([^/]+)\/messages$/);
  if (staffTicketMessageMatch && method === "POST") {
    const { user, response } = await requireRole(request, env, ["owner", "cashier"]);
    if (response) return response;
    const result = await store.addSupportMessage(decodeURIComponent(staffTicketMessageMatch[1]), user, (await readJson(request)).message);
    if (!result.ok) return json({ error: result.error }, 400);
    return json({ ticket: result.ticket }, 201, { "Cache-Control": "no-store" });
  }

  /* ---------------- Katalog bersama ---------------- */

  if (path === "/api/catalog/rack-settings" && method === "GET") {
    const { response } = await requireRole(request, env, ["owner"]);
    if (response) return response;
    const catalog = await store.getCatalog();
    return json({
      updatedAt: catalog.updatedAt,
      products: catalog.products.map((product) => ({
        id: product.id,
        sku: product.sku || "",
        name: product.name,
        stock: Math.max(0, Number(product.stock) || 0),
        rackCategory: product.rackCategory || "",
        rackMinStock: Math.max(0, Number(product.rackMinStock) || 0),
      })),
    });
  }

  if (path === "/api/catalog/rack-settings" && method === "PUT") {
    const { user, response } = await requireRole(request, env, ["owner"]);
    if (response) return response;
    const body = await readJson(request);
    if (!Array.isArray(body.assignments) || body.assignments.length > 1000) {
      return json({ error: "Daftar kategori rak tidak valid." }, 400);
    }
    const catalog = await store.getCatalog();
    const currentIds = new Set(catalog.products.map((product) => String(product.id)));
    const seenIds = new Set();
    const assignments = [];
    for (const item of body.assignments) {
      const id = String(item?.productId || "");
      const rackCategory = cleanText(item?.rackCategory, 100);
      const rackMinStock = Number(item?.rackMinStock);
      if (!id || !currentIds.has(id)) return json({ error: "Produk kategori rak tidak ditemukan." }, 400);
      if (seenIds.has(id)) return json({ error: "Produk tercantum lebih dari satu kali." }, 400);
      if (!Number.isSafeInteger(rackMinStock) || rackMinStock < 0 || rackMinStock > 1000000) {
        return json({ error: "Minimum stok harus berupa bilangan bulat 0–1.000.000." }, 400);
      }
      if (!rackCategory && rackMinStock > 0) return json({ error: "Produk dengan minimum stok harus memiliki kategori rak." }, 400);
      seenIds.add(id);
      assignments.push({ id, rackCategory, rackMinStock });
    }
    const changes = new Map(assignments.map((item) => [item.id, item]));
    const result = await store.setCatalog(catalog.products.map((product) => {
      const assignment = changes.get(String(product.id));
      return assignment ? { ...product, rackCategory: assignment.rackCategory, rackMinStock: assignment.rackMinStock } : product;
    }));
    if (!result.ok) return json({ error: result.error }, 400);
    await store.log(user, "RACK_SETTINGS_UPDATE", `${assignments.length} produk diperbarui`);
    return json({ ok: true, products: result.products.map((product) => ({
      id: product.id,
      rackCategory: product.rackCategory || "",
      rackMinStock: Number(product.rackMinStock) || 0,
    })) });
  }

  // Public storefront banner feed; updates are restricted to owner and warehouse roles.
  if (path === "/api/storefront/banners" && method === "GET") {
    return json({ banners: await store.getStorefrontBanners() });
  }

  if (path === "/api/storefront/banners" && method === "PUT") {
    const { user, response } = await requireRole(request, env, ["owner", "warehouse", "cashier"]);
    if (response) return response;
    const body = await readJson(request);
    if (!Array.isArray(body.banners) || body.banners.length > 8) return json({ error: "Maksimal 8 poster." }, 400);
    const banners = [];
    for (const item of body.banners) {
      const image = typeof item?.image === "string" ? item.image : "";
      const isUploadedImage = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(image) && image.length <= 2600000;
      const isExistingAsset = /^\/toko\/assets\/[A-Za-z0-9._/-]+$/.test(image) && !image.includes("..");
      if (!isUploadedImage && !isExistingAsset) {
        return json({ error: "Gambar harus PNG, JPG, WEBP, atau GIF maksimal 1,8 MB." }, 400);
      }
      const title = cleanText(item.title, 100);
      const link = cleanText(item.link, 500);
      if (link && !(link.startsWith("/") || /^https:\/\//i.test(link))) return json({ error: "Tautan harus berupa URL https atau path internal." }, 400);
      banners.push({
        id: cleanText(item.id, 80) || crypto.randomUUID(),
        title,
        alt: cleanText(item.alt || title, 180),
        link,
        image,
        active: item.active !== false,
      });
    }
    await store.setStorefrontBanners(banners);
    await store.log(user, "STOREFRONT_BANNERS_UPDATE", banners.length + " poster diperbarui");
    return json({ ok: true, banners });
  }

  if (path === "/api/demo/seed" && method === "POST") {
    const { user, response } = await requireRole(request, env, ["owner"]);
    if (response) return response;
    const result = await store.seedDemoData();
    if (!result.ok) return json({ error: result.error || "Gagal menyiapkan data demo." }, 500);
    await store.log(user, "DEMO_DATA_SEED", JSON.stringify(result));
    return json(result);
  }

  if (path === "/api/catalog" && method === "GET") {
    // Keep storefront demo images current without requiring an owner login.
    // The refresh is limited to products explicitly marked isDemo.
    const catalog = await store.refreshDemoProductImages();
    return json({
      products: catalog.products.map((product) => publicProduct(product, catalog.updatedAt)),
      updatedAt: catalog.updatedAt,
    }, 200, { "Cache-Control": "no-store" });
  }

  // Public BMKG forecast proxy for the ERP dashboard. Cache 20 minutes and retain stale data on upstream failures.
  if (path === "/api/weather/bmkg" && method === "GET") {
    const adm4 = cleanText(url.searchParams.get("adm4") || "33.07.09.1020", 20);
    if (adm4 !== "33.07.09.1020") return json({ error: "Kode wilayah BMKG tidak diizinkan." }, 400);
    const cacheUrl = new URL("https://weather-cache.toko-mertani.local/api/weather/bmkg?adm4=33.07.09.1020");
    const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });
    const cache = caches.default;
    const cached = await cache.match(cacheKey);
    if (cached) {
      const cachedAt = Number(cached.headers.get("X-Weather-Cached-At") || 0);
      if (Date.now() - cachedAt < 20 * 60 * 1000) {
        const headers = new Headers(cached.headers);
        headers.set("X-Weather-Cache", "HIT");
        return new Response(cached.body, { status: 200, headers });
      }
    }
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      let upstream;
      try {
        upstream = await fetch("https://api.bmkg.go.id/publik/prakiraan-cuaca?adm4=33.07.09.1020", {
          signal: controller.signal,
          headers: { "Accept": "application/json", "User-Agent": "Toko-Mertani-ERP/1.0" },
        });
      } finally { clearTimeout(timeout); }
      if (!upstream.ok) throw new Error("BMKG HTTP " + upstream.status);
      const data = await upstream.json();
      if (!data || !data.lokasi || !Array.isArray(data.data)) throw new Error("Format data BMKG tidak valid");
      const response = json({ source: "BMKG", location: data.lokasi, data: data.data, fetchedAt: new Date().toISOString(), stale: false }, 200, {
        "Cache-Control": "public, max-age=1200",
        "X-Weather-Cached-At": String(Date.now()),
      });
      if (response.ok) await cache.put(cacheKey, response.clone());
      return response;
    } catch (error) {
      if (cached) {
        const headers = new Headers(cached.headers);
        headers.set("X-Weather-Cache", "STALE");
        headers.set("Cache-Control", "no-store");
        return new Response(cached.body, { status: 200, headers });
      }
      return json({ error: "Cuaca tidak tersedia", source: "BMKG", stale: false }, 503, { "Cache-Control": "no-store" });
    }
  }

  if (path === "/api/weather/status" && method === "GET") {
    const { response } = await requireRole(request, env, ["owner", "warehouse", "cashier"]);
    if (response) return response;
    const locationKey = await store.weatherLocationKey();
    const latest = await store.latestWeatherSnapshot(locationKey);
    const stale = !latest || Date.now() - latest.fetched_at >= weatherCacheTtlMs(env);
    return json({
      mode: weatherMode(env),
      provider: cleanText(env.WEATHER_PROVIDER || "bmkg", 30).toLowerCase() || "bmkg",
      locationKey,
      weather: latest,
      stale,
      adjustments: await store.listSafetyAdjustments("", 10),
    });
  }

  if (path === "/api/weather/adjustments" && method === "GET") {
    const { response } = await requireRole(request, env, ["owner", "warehouse", "cashier"]);
    if (response) return response;
    const productId = cleanText(url.searchParams.get("productId") || url.searchParams.get("product_id") || "", 120);
    return json({ adjustments: await store.listSafetyAdjustments(productId, Number(url.searchParams.get("limit")) || 50) });
  }

  if (path === "/api/weather/refresh" && method === "POST") {
    const { user, response } = await requireRole(request, env, ["owner"]);
    if (response) return response;
    const body = await readJson(request).catch(() => ({}));
    const result = await store.syncWeatherSafetyStock({ force: body?.force !== false });
    await store.log(user, "WEATHER_REFRESH", `mode=${result.mode} disesuaikan=${result.adjusted.length} stale=${result.stale ? "1" : "0"}`);
    return json({
      ok: true,
      mode: result.mode,
      weather: result.weather,
      stale: result.stale,
      fetched: result.fetched,
      error: result.error || null,
      adjusted: result.adjusted,
    });
  }

  const purchaseDetailMatch = path.match(/^\/api\/purchases\/([^/]+)$/);
  const purchaseAttachmentMatch = path.match(/^\/api\/purchases\/([^/]+)\/attachments(?:\/([^/]+))?$/);
  const purchaseActionMatch = path.match(/^\/api\/purchases\/([^/]+)\/(verify|reject)$/);

  if (path === "/api/purchases" && method === "GET") {
    const { response } = await requireRole(request, env, ["owner", "warehouse", "cashier"]);
    if (response) return response;
    const result = await store.listPurchases({
      q: url.searchParams.get("q") || "",
      from: cleanText(url.searchParams.get("from") || "", 20),
      to: cleanText(url.searchParams.get("to") || "", 20),
      paymentMethod: cleanText(url.searchParams.get("paymentMethod") || url.searchParams.get("payment_method") || "", 20),
      status: cleanText(url.searchParams.get("status") || "", 30),
      page: Number(url.searchParams.get("page")) || 1,
      limit: Number(url.searchParams.get("limit")) || 25,
    });
    return json(result);
  }

  if (path === "/api/purchases" && method === "POST") {
    const { user, response } = await requireRole(request, env, ["owner", "warehouse", "cashier"]);
    if (response) return response;
    const body = await readJson(request);
    const idempotencyKey = cleanText(request.headers.get("Idempotency-Key") || request.headers.get("idempotency-key") || "", 200);
    const result = await store.createPurchase(user, body || {}, idempotencyKey);
    if (!result.ok) return json({ error: result.error }, 400);
    await store.log(user, result.duplicate ? "PURCHASE_CREATE_DUPLICATE" : "PURCHASE_CREATE", `${result.purchase.receiptNumber} ${result.purchase.status}`);
    return json({ ok: true, purchase: result.purchase, duplicate: Boolean(result.duplicate) }, result.duplicate ? 200 : 201);
  }

  if (purchaseDetailMatch && method === "GET") {
    const { response } = await requireRole(request, env, ["owner", "warehouse", "cashier"]);
    if (response) return response;
    const purchase = await store.getPurchase(decodeURIComponent(purchaseDetailMatch[1]));
    if (!purchase) return json({ error: "Bukti pembelian tidak ditemukan." }, 404);
    return json({ purchase });
  }

  if (purchaseAttachmentMatch && method === "GET" && purchaseAttachmentMatch[2]) {
    const { response } = await requireRole(request, env, ["owner", "warehouse", "cashier"]);
    if (response) return response;
    const row = await store.getPurchaseAttachment(decodeURIComponent(purchaseAttachmentMatch[1]), decodeURIComponent(purchaseAttachmentMatch[2]));
    if (!row) return json({ error: "Lampiran tidak ditemukan." }, 404);
    const rawData = row.file_data;
    const data = rawData instanceof Uint8Array ? rawData : rawData instanceof ArrayBuffer ? new Uint8Array(rawData) : Uint8Array.from(rawData || []);
    const download = url.searchParams.get("download") === "1";
    return new Response(data, {
      headers: {
        "Content-Type": row.mime_type || "application/octet-stream",
        "Content-Length": String(data.length),
        ...(download ? { "Content-Disposition": `attachment; filename="${String(row.file_name || "bukti").replace(/"/g, "")}"` } : {}),
        "Cache-Control": "private, max-age=60",
      },
    });
  }

  if (purchaseAttachmentMatch && method === "POST" && !purchaseAttachmentMatch[2]) {
    const { user, response } = await requireRole(request, env, ["owner", "warehouse", "cashier"]);
    if (response) return response;
    const body = await readJson(request);
    const result = await store.addPurchaseAttachment(user, decodeURIComponent(purchaseAttachmentMatch[1]), body || {});
    if (!result.ok) return json({ error: result.error }, result.statusCode || 400);
    await store.log(user, "PURCHASE_ATTACHMENT", `${result.purchase.receiptNumber}`);
    return json({ ok: true, purchase: result.purchase }, 201);
  }

  if (purchaseActionMatch && method === "POST") {
    const { user, response } = await requireRole(request, env, ["owner"]);
    if (response) return response;
    const body = await readJson(request).catch(() => ({}));
    const result = await store.verifyPurchase(user, decodeURIComponent(purchaseActionMatch[1]), {
      reject: purchaseActionMatch[2] === "reject",
      reason: body?.reason || body?.rejection_reason || body?.rejectionReason || "",
    });
    if (!result.ok) return json({ error: result.error }, result.statusCode || 400);
    await store.log(user, purchaseActionMatch[2] === "reject" ? "PURCHASE_REJECT" : "PURCHASE_VERIFY", `${result.purchase.receiptNumber}`);
    return json({ ok: true, purchase: result.purchase });
  }

  if (path === "/api/payment-methods" && method === "GET") {
    return json({ methods: STORE_PAYMENT_METHODS });
  }

  /* ---------------- Konfigurasi publik & tracking pengunjung ---------------- */

  if (path === "/api/config" && method === "GET") {
    const user = await currentUser(request, env);
    const rawVisitor = readCookie(request.headers.get("Cookie"), VISITOR_COOKIE);
    const visitorHash = rawVisitor ? await sha256Hex(rawVisitor) : "";
    const limit = clampInt(env.SHIPPING_DAILY_LIMIT, 3, 5, 5);
    const used = await shippingUsedToday(store, user, visitorHash, wibDay());
    return json({
      ga4MeasurementId: cleanText(env.GA4_MEASUREMENT_ID, 80),
      whatsapp: {
        configured: Boolean(whatsappProviderConfig(env)),
        manualOnly: !whatsappProviderConfig(env),
      },
      shipping: {
        configured: Boolean(cleanText(env.RAJAONGKIR_API_KEY, 200)),
        dailyLimit: limit,
        remaining: Math.max(0, limit - used),
        originLabel: SHIPPING_ORIGIN_LABEL,
        couriers: SHIPPING_COURIERS,
      },
    });
  }

  if (path === "/api/track" && method === "POST") {
    const body = await readJson(request);
    const event = cleanText(body.event, 40);
    if (!TRACK_EVENTS.has(event)) return json({ error: "Event tidak dikenal." }, 400);
    const context = await trackingContext(request, env, store, url, {
      create: true,
      pageView: event === "page_view",
      path: body.path,
      referrer: body.referrer,
    });
    await store.recordEvent(context, event, publicEventProps(event, body.props));
    return appendCookies(json({ ok: true }), context.cookies);
  }

  /* ---------------- Ongkir dari RajaOngkir (API key hanya di server) ---------------- */

  if (path === "/api/shipping/destinations" && method === "GET") {
    if (!cleanText(env.RAJAONGKIR_API_KEY, 200)) {
      return json(
        {
          configured: false,
          error: "Kunci API RajaOngkir belum dikonfigurasi pada server.",
          destinations: [],
        },
        503,
      );
    }
    const search = cleanText(url.searchParams.get("search"), 60);
    if (search.length < 2) return json({ configured: true, destinations: [] });
    const result = await rajaongkirRequest(env, "destination/domestic-destination", {
      query: { search, limit: 10, offset: 0 },
    });
    if (!result.ok) {
      let error = "Pencarian wilayah sedang tidak tersedia.";
      if (result.errorType === "timeout") {
        error = "Pencarian wilayah timeout. Silakan coba lagi.";
      } else if (result.errorType === "network_error") {
        error = "Gagal menghubungi layanan pencarian wilayah.";
      } else if (result.errorType === "invalid_json") {
        error = "Respons layanan pencarian wilayah tidak valid.";
      } else if (result.status === 401 || result.status === 403) {
        error = result.metaMessage
          ? `Autentikasi layanan ongkir ditolak (${result.status}): ${result.metaMessage}`
          : `Autentikasi layanan ongkir ditolak (${result.status}).`;
      } else if (result.status === 429) {
        error = "Batas permintaan layanan pencarian wilayah tercapai. Silakan coba lagi nanti.";
      } else if (result.metaMessage) {
        error = `Pencarian wilayah gagal (${result.status || 502}): ${result.metaMessage}`;
      }
      return json(
        {
          configured: true,
          error,
          upstreamStatus: result.status || 0,
          errorType: result.errorType || "http_error",
          metaStatus: result.metaStatus || "",
          metaMessage: result.metaMessage || "",
          destinations: [],
        },
        502,
      );
    }
    const rows = Array.isArray(result.data && result.data.data) ? result.data.data : [];
    const destinations = rows.slice(0, 10).map((row) => ({
      id: String(row.id),
      label: cleanText(row.label, 180),
      province: cleanText(row.province_name, 100),
      city: cleanText(row.city_name, 100),
      district: cleanText(row.district_name, 100),
      subdistrict: cleanText(row.subdistrict_name, 100),
      zipCode: cleanText(row.zip_code, 10),
    }));
    return json({ configured: true, destinations });
  }

  if (path === "/api/shipping/check" && method === "POST") {
    const body = await readJson(request);
    const context = await trackingContext(request, env, store, url, {
      create: true,
      path: "/toko/checkout/",
    });
    const limit = clampInt(env.SHIPPING_DAILY_LIMIT, 3, 5, 5);
    const day = wibDay();
    const used = await shippingUsedToday(store, context.user, context.visitorHash, day);

    if (used >= limit) {
      return appendCookies(
        json(
          {
            configured: Boolean(cleanText(env.RAJAONGKIR_API_KEY, 200)),
            error:
              "Anda telah mencapai batas pengecekan ongkir hari ini. Silakan coba kembali besok.",
            remaining: 0,
            limit,
          },
          429,
        ),
        context.cookies,
      );
    }
    if (!cleanText(env.RAJAONGKIR_API_KEY, 200)) {
      return appendCookies(
        json(
          {
            configured: false,
            error:
              "Cek ongkir belum tersedia: kunci API RajaOngkir belum dikonfigurasi pada server.",
            remaining: limit - used,
            limit,
          },
          503,
        ),
        context.cookies,
      );
    }

    const destinationId = cleanText(body.destinationId, 40);
    const destinationLabel = cleanText(body.destinationLabel, 180);
    const courier = cleanText(body.courier, 20).toLowerCase();
    const customerFields = addressFields(body.customer);
    const requested = new Map();
    for (const item of Array.isArray(body.items) ? body.items : []) {
      const id = cleanText(item && item.id, 80);
      const qty = Math.max(0, Math.floor(Number(item && item.qty) || 0));
      if (id && qty > 0) requested.set(id, (requested.get(id) || 0) + qty);
    }
    if (!/^\d+$/.test(destinationId) || !destinationLabel) {
      return appendCookies(
        json({ configured: true, error: "Silakan pilih wilayah tujuan dari hasil pencarian." }, 400),
        context.cookies,
      );
    }
    if (
      !customerFields.name ||
      normalizePhone(customerFields.phone).length < 8 ||
      !customerFields.address ||
      !customerFields.district ||
      !customerFields.city ||
      !customerFields.province ||
      !customerFields.zipCode
    ) {
      return appendCookies(
        json(
          {
            configured: true,
            error: "Lengkapi seluruh data penerima sebelum cek ongkir.",
          },
          400,
        ),
        context.cookies,
      );
    }
    if (!SHIPPING_COURIERS.some((item) => item.code === courier)) {
      return appendCookies(
        json({ configured: true, error: "Ekspedisi tersebut tidak didukung layanan ongkir." }, 400),
        context.cookies,
      );
    }
    if (!requested.size) {
      return appendCookies(
        json({ configured: true, error: "Keranjang kosong. Tambahkan produk terlebih dahulu." }, 400),
        context.cookies,
      );
    }

    // Berat dan sidik jari keranjang dihitung dari katalog backend, bukan dari browser.
    const { products } = await store.getCatalog();
    const quoteLines = [];
    for (const [id, qty] of requested) {
      const product = products.find((item) => item.id === id);
      if (!product || product.active === false) {
        return appendCookies(
          json({ configured: true, error: "Sebagian produk tidak tersedia." }, 400),
          context.cookies,
        );
      }
      quoteLines.push({
        id: product.id,
        qty,
        weightGrams: Math.max(100, Math.floor(Number(product.weightGrams) || 1000)),
      });
    }
    const weight = quoteLines.reduce((sum, line) => sum + line.qty * line.weightGrams, 0);
    if (!Number.isFinite(weight) || weight < 1 || weight > 30000) {
      return appendCookies(
        json({ configured: true, error: "Berat paket harus antara 1 dan 30000 gram." }, 400),
        context.cookies,
      );
    }

    const origin = await resolveShippingOrigin(store, env);
    if (origin.error) {
      return appendCookies(json({ configured: true, error: origin.error }, 502), context.cookies);
    }

    // Kuota dipakai sejak permintaan tarif dikirim, bukan setelah tarif masuk.
    const checkId = "shp_" + crypto.randomUUID();
    const claimed = await store.claimShippingCheck(
      shippingIdentityKeys(context.user, context.visitorHash),
      day,
      limit,
      {
        id: checkId,
        identityKey: context.identityKey,
        day,
        courier,
        destination: destinationLabel,
        weightGrams: weight,
        createdAt: Date.now(),
      },
    );
    if (!claimed) {
      return appendCookies(
        json(
          {
            configured: true,
            error:
              "Anda telah mencapai batas pengecekan ongkir hari ini. Silakan coba kembali besok.",
            remaining: 0,
            limit,
          },
          429,
        ),
        context.cookies,
      );
    }
    const result = await rajaongkirRequest(env, "calculate/domestic-cost", {
      method: "POST",
      body: { origin: origin.id, destination: destinationId, weight, courier },
    });
    const meta = result.data && result.data.meta ? result.data.meta : null;
    if (!result.ok || !meta || meta.status !== "success" || !Array.isArray(result.data.data)) {
      const message =
        cleanText(meta && meta.message, 200) ||
        "Layanan ongkir sedang tidak tersedia. Silakan coba lagi nanti.";
      await store.releaseShippingCheck(checkId);
      return appendCookies(
        json({ configured: true, error: message, remaining: limit - used, limit }, 502),
        context.cookies,
      );
    }

    const courierInfo = SHIPPING_COURIERS.find((item) => item.code === courier);
    const now = Date.now();
    const rates = result.data.data
      .filter((row) => Number(row.cost) > 0)
      .map((row) => ({
        id: "qot_" + crypto.randomUUID(),
        courier,
        courierName: cleanText(row.name, 100) || courierInfo.label,
        service: cleanText(row.service, 80),
        description: cleanText(row.description, 160),
        cost: Math.max(0, Math.floor(Number(row.cost) || 0)),
        etd: cleanText(row.etd, 60),
      }));

    if (!rates.length) {
      await store.releaseShippingCheck(checkId);
      return appendCookies(
        json(
          {
            configured: true,
            error: "Tidak ada layanan pengiriman yang tersedia untuk rute ini.",
            rates: [],
            remaining: limit - used,
            limit,
          },
          200,
        ),
        context.cookies,
      );
    }

    try {
      await store.saveShippingCheck({
        id: checkId,
        identityKey: context.identityKey,
        day,
        originId: String(origin.id),
        originLabel: String(origin.label || SHIPPING_ORIGIN_LABEL),
        destinationId: String(destinationId),
        destinationLabel: String(destinationLabel),
        courier,
        courierName: courierInfo.label,
        destination: destinationLabel,
        weightGrams: weight,
        addressFingerprint: addressFingerprint(customerFields),
        itemsFingerprint: itemsFingerprint(quoteLines),
        createdAt: now,
        quotes: rates,
      });
    } catch {
      await store.releaseShippingCheck(checkId);
      return appendCookies(
        json(
          {
            configured: true,
            error: "Gagal menyimpan tarif pengiriman. Kuota cek ongkir Anda tidak dikurangi. Silakan coba lagi.",
            remaining: Math.max(0, limit - used),
            limit,
          },
          500,
        ),
        context.cookies,
      );
    }
    await store.recordEvent(
      context,
      "shipping_check",
      {
        courier,
        cost: Math.min(...rates.map((rate) => rate.cost)),
        weight_grams: weight,
      },
      now,
    );
    return appendCookies(
      json({
        configured: true,
        checkId,
        origin: { id: origin.id, label: origin.label },
        destination: { id: destinationId, label: destinationLabel },
        courier,
        courierName: courierInfo.label,
        weightGrams: weight,
        rates,
        remaining: Math.max(0, limit - used - 1),
        limit,
      }),
      context.cookies,
    );
  }

  if (path === "/api/catalog" && method === "PUT") {
    const { user, response } = await requireRole(request, env, ["owner", "warehouse", "cashier"]);
    if (response) return response;
    const body = await readJson(request);
    let products = body.products;
    if (user.role !== "owner" && Array.isArray(products)) {
      const current = new Map((await store.getCatalog()).products.map((product) => [String(product.id), product]));
      products = products.map((product) => {
        const old = current.get(String(product?.id));
        return { ...product, rackCategory: old?.rackCategory || "", rackMinStock: Number(old?.rackMinStock) || 0 };
      });
    }
    const result = await store.setCatalog(products);
    if (!result.ok) return json({ error: result.error }, 400);
    await store.log(user, "CATALOG_UPDATE", `${result.products.length} produk`);
    return json({ ok: true, products: result.products.map((product) => publicProduct(product)) });
  }

  /* ---------------- Penjualan Kasir (satu database dengan katalog) ---------------- */

  if (path === "/api/pos/sales" && method === "POST") {
    const { user, response } = await requireRole(request, env, ["owner", "cashier", "warehouse"]);
    if (response) return response;
    const result = await store.recordPosSale(user, await readJson(request));
    if (!result.ok) return json({ error: result.error }, 400);
    await store.log(user, "POS_SALE", `${result.sale.invoice || result.sale.id} (${result.sale.total})`);
    return json({ sale: result.sale, duplicate: Boolean(result.duplicate) }, result.duplicate ? 200 : 201);
  }

  if (path === "/api/transactions" && method === "GET") {
    const { response } = await requireRole(request, env, ["owner", "cashier", "warehouse"]);
    if (response) return response;
    // URLSearchParams tidak bisa dikirim lewat RPC Durable Object; kirim objek biasa.
    return json(await store.listTransactions(Object.fromEntries(url.searchParams.entries())));
  }

  if (path === "/api/customers" && method === "GET") {
    const { response } = await requireRole(request, env, ["owner", "cashier", "warehouse"]);
    if (response) return response;
    return json({ customers: await store.listPosCustomers() });
  }

  if (path === "/api/customers" && method === "POST") {
    const { user, response } = await requireRole(request, env, ["owner", "cashier", "warehouse"]);
    if (response) return response;
    const result = await store.createPosCustomer(await readJson(request));
    if (!result.ok) return json({ error: result.error }, 400);
    await store.log(user, "CUSTOMER_OFFLINE_CREATE", result.customer.name);
    return json({ customer: result.customer }, 201);
  }

  /* ---------------- Pesanan Toko ---------------- */

  if (path === "/api/orders" && method === "POST") {
    const { user, response } = await requireRole(request, env, ["customer"]);
    if (response) return response;
    const context = await trackingContext(request, env, store, url, {
      create: true,
      path: "/toko/checkout/",
    });
    const result = await store.createOrder(user, await readJson(request), context);
    if (!result.ok) return appendCookies(json({ error: result.error }, 400), context.cookies);
    await store.log(user, "ORDER_CREATE", `${result.order.code} (${result.order.total})`);
    if (!result.duplicate) await dispatchOrderNotifications(store, env, [result.notification]);
    return appendCookies(
      json({ order: result.order, duplicate: Boolean(result.duplicate) }, 201),
      context.cookies,
    );
  }

  if (path === "/api/orders" && method === "GET") {
    const { user, response } = await requireRole(request, env, ["owner", "cashier", "warehouse"]);
    if (response) return response;
    const all = user.role === "owner" || user.role === "cashier";
    return json({ orders: await store.listOrders(user, all) });
  }


  /* ---------------- API riwayat khusus pelanggan ---------------- */
  if (path === "/api/customer/orders" && method === "GET") {
    const { user, response } = await requireRole(request, env, ["customer"]);
    if (response) return response;
    return json({ orders: await store.listOrders(user, false) }, 200, { "Cache-Control": "no-store" });
  }

  const customerOrderMatch = path.match(/^\/api\/customer\/orders\/([^/]+)$/);
  if (customerOrderMatch && method === "GET") {
    const { user, response } = await requireRole(request, env, ["customer"]);
    if (response) return response;
    const detail = await store.getOrderDetail(decodeURIComponent(customerOrderMatch[1]));
    if (!detail || !canReadOrder(user, detail.order)) {
      return json({ error: "Pesanan tidak ditemukan." }, 404, { "Cache-Control": "no-store" });
    }
    return json(detail, 200, { "Cache-Control": "no-store" });
  }

  const customerProofMatch = path.match(/^\/api\/customer\/orders\/([^/]+)\/payment-proof$/);
  if (customerProofMatch && (method === "GET" || method === "POST")) {
    const { user, response } = await requireRole(request, env, ["customer"]);
    if (response) return response;
    const orderId = decodeURIComponent(customerProofMatch[1]);
    const detail = await store.getOrderDetail(orderId);
    if (!detail || !canReadOrder(user, detail.order)) {
      return json({ error: "Bukti pembayaran tidak ditemukan." }, 404);
    }
    if (method === "GET") {
      const proof = await store.getPaymentProof(orderId);
      if (!proof || !proof.dataBase64) return json({ error: "Bukti pembayaran belum diunggah." }, 404);
      try {
        return new Response(base64ToBytes(proof.dataBase64), {
          status: 200,
          headers: { "Content-Type": proof.mimeType || "image/jpeg", "Cache-Control": "no-store" },
        });
      } catch {
        return json({ error: "Data bukti pembayaran tidak valid." }, 500);
      }
    }
    let form;
    try { form = await request.formData(); }
    catch { return json({ error: "Format unggahan harus multipart/form-data." }, 400); }
    const uploadedFile = form.get("file");
    if (!uploadedFile || typeof uploadedFile.arrayBuffer !== "function") {
      return json({ error: "File bukti pembayaran wajib dipilih." }, 400);
    }
    if (uploadedFile.size <= 0 || uploadedFile.size > 2 * 1024 * 1024) {
      return json({ error: "Ukuran file bukti pembayaran maksimal 2 MB." }, 400);
    }
    const bytes = new Uint8Array(await uploadedFile.arrayBuffer());
    let detectedMime = "";
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) detectedMime = "image/jpeg";
    else if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) detectedMime = "image/png";
    else if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) detectedMime = "image/webp";
    if (!detectedMime) return json({ error: "Format file tidak valid. Gunakan gambar JPG, JPEG, PNG, atau WEBP." }, 400);
    const result = await store.uploadPaymentProof(orderId, user, {
      dataBase64: bytesToBase64(bytes),
      mimeType: detectedMime,
      fileName: uploadedFile.name || "bukti-qris.jpg",
    });
    if (!result.ok) return json({ error: result.error }, result.statusCode || 400);
    return json({ order: result.order });
  }

  const customerActionMatch = path.match(/^\/api\/customer\/orders\/([^/]+)\/action$/);
  if (customerActionMatch && method === "PATCH") {
    const { user, response } = await requireRole(request, env, ["customer"]);
    if (response) return response;
    const body = await readJson(request);
    const context = await trackingContext(request, env, store, url, { create: false });
    const result = await store.advanceOrder(decodeURIComponent(customerActionMatch[1]), body, user, context);
    if (!result.ok) return json({ error: result.error }, 400);
    await dispatchOrderNotifications(store, env, result.notifications);
    return json({ order: result.order });
  }

  const customerReviewMatch = path.match(/^\/api\/customer\/orders\/([^/]+)\/reviews$/);
  if (customerReviewMatch && method === "POST") {
    const { user, response } = await requireRole(request, env, ["customer"]);
    if (response) return response;
    const result = await store.createReview(
      decodeURIComponent(customerReviewMatch[1]),
      user,
      await readJson(request),
    );
    if (!result.ok) return json({ error: result.error }, 400);
    return json({ review: result.review }, 201);
  }

  const orderDetailMatch = path.match(/^\/api\/orders\/([^/]+)$/);
  if (orderDetailMatch && method === "GET") {
    const { user, response } = await requireRole(request, env, ["owner", "cashier", "warehouse"]);
    if (response) return response;
    const detail = await store.getOrderDetail(decodeURIComponent(orderDetailMatch[1]));
    if (!detail || !canReadOrder(user, detail.order)) {
      return json({ error: "Pesanan tidak ditemukan." }, 404);
    }
    return json(detail);
  }

  const proofMatch = path.match(/^\/api\/orders\/([^/]+)\/payment-proof$/);
  if (proofMatch && method === "GET") {
    const { user, response } = await requireRole(request, env, ["owner", "cashier", "warehouse"]);
    if (response) return response;
    const orderId = decodeURIComponent(proofMatch[1]);
    const detail = await store.getOrderDetail(orderId);
    if (!detail || !canReadOrder(user, detail.order)) {
      return json({ error: "Bukti pembayaran tidak ditemukan." }, 404);
    }
    const proof = await store.getPaymentProof(orderId);
    if (!proof || !proof.dataBase64) {
      return json({ error: "Bukti pembayaran belum diunggah." }, 404);
    }
    try {
      const bytes = base64ToBytes(proof.dataBase64);
      return new Response(bytes, {
        status: 200,
        headers: {
          "Content-Type": proof.mimeType || "image/jpeg",
          "Cache-Control": "no-store",
        },
      });
    } catch {
      return json({ error: "Data bukti pembayaran tidak valid." }, 500);
    }
  }

  if (proofMatch && method === "POST") {
    const { user, response } = await requireRole(request, env, ["customer"]);
    if (response) return response;
    const orderId = decodeURIComponent(proofMatch[1]);
    let form;
    try {
      form = await request.formData();
    } catch {
      return json({ error: "Format unggahan harus multipart/form-data." }, 400);
    }
    const file = form.get("file");
    if (!file || typeof file.arrayBuffer !== "function") {
      return json({ error: "File bukti pembayaran wajib dipilih." }, 400);
    }
    if (file.size <= 0 || file.size > 2 * 1024 * 1024) {
      return json({ error: "Ukuran file bukti pembayaran maksimal 2 MB." }, 400);
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    let detectedMime = "";
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      detectedMime = "image/jpeg";
    } else if (
      bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    ) {
      detectedMime = "image/png";
    } else if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
      detectedMime = "image/webp";
    }
    if (!detectedMime) {
      return json({ error: "Format file tidak valid. Gunakan gambar JPG, JPEG, PNG, atau WEBP." }, 400);
    }
    const result = await store.uploadPaymentProof(orderId, user, {
      dataBase64: bytesToBase64(bytes),
      mimeType: detectedMime,
      fileName: file.name || "bukti-qris.jpg",
    });
    if (!result.ok) return json({ error: result.error }, result.statusCode || 400);
    return json({ order: result.order });
  }

  const paymentMatch = path.match(/^\/api\/orders\/([^/]+)\/payment$/);
  if (paymentMatch && method === "PATCH") {
    const { user, response } = await requireRole(request, env, ["owner", "cashier"]);
    if (response) return response;
    const body = await readJson(request);
    const context = await trackingContext(request, env, store, url, { create: false });
    const result = await store.setPaymentStatus(
      decodeURIComponent(paymentMatch[1]),
      body.status,
      context,
      user,
      body.note,
    );
    if (!result.ok) return json({ error: result.error }, 400);
    await dispatchOrderNotifications(store, env, result.notifications);
    return json({ order: result.order });
  }

  const actionMatch = path.match(/^\/api\/orders\/([^/]+)\/action$/);
  if (actionMatch && method === "PATCH") {
    const { user, response } = await requireRole(request, env, ["owner", "cashier", "warehouse"]);
    if (response) return response;
    const body = await readJson(request);
    const context = await trackingContext(request, env, store, url, { create: false });
    const result = await store.advanceOrder(decodeURIComponent(actionMatch[1]), body, user, context);
    if (!result.ok) return json({ error: result.error }, 400);
    await dispatchOrderNotifications(store, env, result.notifications);
    return json({ order: result.order });
  }

  const reviewMatch = path.match(/^\/api\/orders\/([^/]+)\/reviews$/);
  if (reviewMatch && method === "POST") {
    const { user, response } = await requireRole(request, env, ["customer"]);
    if (response) return response;
    const result = await store.createReview(
      decodeURIComponent(reviewMatch[1]),
      user,
      await readJson(request),
    );
    if (!result.ok) return json({ error: result.error }, 400);
    return json({ review: result.review }, 201);
  }

  const retryMatch = path.match(/^\/api\/orders\/([^/]+)\/notifications\/([^/]+)\/retry$/);
  if (retryMatch && method === "POST") {
    const { user, response } = await requireRole(request, env, ["owner", "cashier", "warehouse"]);
    if (response) return response;
    const notification = await store.getNotification(decodeURIComponent(retryMatch[2]));
    if (!notification || notification.order_id !== decodeURIComponent(retryMatch[1])) {
      return json({ error: "Notifikasi tidak ditemukan." }, 404);
    }
    await dispatchOrderNotifications(store, env, [notification], true);
    await store.log(user, "ORDER_NOTIFICATION_RETRY", `${notification.template} · ${notification.id}`);
    return json({ notification: await store.getNotification(notification.id) });
  }

  const legacyOrderMatch = path.match(/^\/api\/orders\/([^/]+)$/);
  if (legacyOrderMatch && method === "PATCH") {
    const { user, response } = await requireRole(request, env, ["owner", "cashier"]);
    if (response) return response;
    const body = await readJson(request);
    const context = await trackingContext(request, env, store, url, { create: false });
    const result = await store.updateOrderStatus(
      decodeURIComponent(legacyOrderMatch[1]),
      body.status,
      user,
      context,
    );
    if (!result.ok) return json({ error: result.error }, 400);
    await dispatchOrderNotifications(store, env, result.notifications);
    return json({ order: result.order });
  }

  if (path === "/api/employees" && method === "GET") {
    const { response } = await requireRole(request, env, ["owner"]);
    if (response) return response;
    return json({ employees: await store.listEmployees() });
  }

  if (path === "/api/employees" && method === "POST") {
    const { user, response } = await requireRole(request, env, ["owner"]);
    if (response) return response;
    const result = await store.createEmployee(await readJson(request));
    if (!result.ok) return json({ error: result.error }, 400);
    await store.log(user, "EMPLOYEE_CREATE", `${result.user.name} (${result.user.role})`);
    return json({ employee: result.user }, 201);
  }

  const employeeMatch = path.match(/^\/api\/employees\/([^/]+)$/);
  if (employeeMatch) {
    const id = decodeURIComponent(employeeMatch[1]);
    const allowed = ["owner"];

    if (method === "PATCH") {
      const { user, response } = await requireRole(request, env, allowed);
      if (response) return response;
      const result = await store.updateEmployee(id, await readJson(request));
      if (!result.ok) return json({ error: result.error }, 400);
      await store.log(user, "EMPLOYEE_UPDATE", `${result.user.name} (${result.user.role})`);
      return json({ employee: result.user });
    }

    if (method === "DELETE") {
      const { user, response } = await requireRole(request, env, allowed);
      if (response) return response;
      const result = await store.deleteEmployee(id);
      if (!result.ok) return json({ error: result.error }, 400);
      await store.log(user, "EMPLOYEE_DELETE", id);
      return json({ ok: true });
    }
  }

  if (path === "/api/activity" && method === "GET") {
    const { response } = await requireRole(request, env, ["owner"]);
    if (response) return response;
    return json({ activity: await store.listActivity() });
  }

  /* ---------------- Analitik E-Commerce (owner/admin SahabatAI saja) ---------------- */

  if (path === "/api/analytics/summary" && method === "GET") {
    const { response } = await requireRole(request, env, ["owner"]);
    if (response) return response;
    const range = analyticsRange(url);
    if (range.error) return json({ error: range.error }, 400);
    const analytics = await store.analyticsSummary(range.from, range.to);
    analytics.period = range.period;
    return json({ analytics });
  }

  return json({ error: "Endpoint tidak ditemukan." }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Logout berbasis navigasi server: tidak bergantung pada fetch JavaScript
    // yang dapat gagal/terputus sebelum cookie sesi dihapus.
    if (url.pathname === "/logout" && request.method === "GET") {
      const store = authStub(env);
      const token = readCookie(request.headers.get("Cookie"), STAFF_COOKIE_NAME);
      try {
        await store.destroySession(token);
      } catch (error) {
        console.error("Gagal menghapus sesi staf melalui /logout:", error);
      }
      return new Response(null, {
        status: 303,
        headers: {
          Location: "/login/?logged_out=1",
          "Cache-Control": "no-store",
          "Set-Cookie": clearCookie(url, STAFF_COOKIE_NAME),
        },
      });
    }

    if (url.pathname.startsWith("/api/")) {
      return handleApi(request, env, url);
    }

    const internalPath = resolveInternalPath(url.pathname);

    // Modul Toko (customer) kini punya pintu masuk sendiri.
    if (
      url.pathname === "/page/customer" ||
      url.pathname.startsWith("/page/customer/") ||
      url.pathname === "/customer" ||
      url.pathname.startsWith("/customer/")
    ) {
      return redirect("/toko/");
    }

    const roles = allowedRolesFor(internalPath);
    if (roles) {
      const sessionType = internalPath.startsWith("/toko") ? "customer" : "staff";
      const user = await currentUser(request, env, sessionType);
      if (!user) {
        const loginPath = internalPath.startsWith("/toko") ? "/toko/login/" : "/login/";
        const next = encodeURIComponent(url.pathname + url.search);
        return redirect(`${loginPath}?next=${next}`);
      }
      if (!roles.includes(user.role)) {
        return redirect(`${sessionType === "customer" ? "/toko/" : (ROLE_LANDING[user.role] || "/login/")}?error=forbidden`);
      }
    }

    // Alias persis tetap dialihkan seperti _redirects (301 aslinya).
    if (EXACT_ALIASES[url.pathname]) return redirect(EXACT_ALIASES[url.pathname]);

    // Alias dengan trailing slash / subpath: ambil asset dari path page/ yang ditunjuk.
    let assetRequest = request;
    if (internalPath !== url.pathname) {
      const assetUrl = new URL(url.toString());
      assetUrl.pathname = internalPath;
      assetRequest = new Request(assetUrl, request);
    }
    const assetResponse = await env.ASSETS.fetch(assetRequest);
    // Keep ERP/staff/customer-private pages out of search indexes, including
    // short aliases after they have been resolved to their canonical asset path.
    const noIndexBases = [
      "/page/erp", "/page/kasir", "/page/gudang", "/page/admin",
      "/page/analytics", "/page/login", "/login", "/admin",
      "/toko/checkout", "/toko/akun", "/toko/pesanan",
      "/toko/pesanan-saya", "/toko/login",
    ];
    const shouldNoIndex = noIndexBases.some((base) =>
      internalPath === base || internalPath.startsWith(`${base}/`)
    );
    if (!shouldNoIndex) return assetResponse;
    const headers = new Headers(assetResponse.headers);
    headers.set("X-Robots-Tag", "noindex, nofollow");
    if (internalPath === "/toko/akun" || internalPath.startsWith("/toko/akun/")) {
      headers.set("Cache-Control", "no-store, private, max-age=0");
      headers.set("Pragma", "no-cache");
    }
    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers,
    });
  },

  async scheduled(controller, env, ctx) {
    const store = authStub(env);
    const run = async () => {
      try {
        await store.syncWeatherSafetyStock({ force: true });
      } catch (e) {
        console.warn("Sinkronisasi cuaca terjadwal gagal:", e?.message || e);
      }
    };
    if (ctx?.waitUntil) ctx.waitUntil(run());
    else await run();
  },
};

