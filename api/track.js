'use strict';

require('dotenv').config();

const path = require('path');
const express = require('express');

const app = express();

const PORT = Number(process.env.PORT) || 3000;
const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TELEGRAM_CHAT_ID = (process.env.TELEGRAM_CHAT_ID || '').trim();
const IP_LOOKUP_TIMEOUT_MS = Number(process.env.IP_LOOKUP_TIMEOUT_MS) || 2500;
const TELEGRAM_TIMEOUT_MS = Number(process.env.TELEGRAM_TIMEOUT_MS) || 3000;

// Aktifkan trust proxy agar IP asli terbaca saat berada di balik Nginx/Cloudflare/PaaS
app.set('trust proxy', true);
app.disable('x-powered-by');

app.use(express.json({ limit: '64kb' }));
app.use(express.static(__dirname));

/**
 * Mengubah nilai kosong/tidak valid menjadi teks fallback aman.
 */
function safeText(value, fallback = 'N/A', maxLength = 250) {
  if (value === null || value === undefined) return fallback;
  const str = String(value).trim();
  if (!str) return fallback;
  return str.length > maxLength ? `${str.slice(0, maxLength)}...` : str;
}

/**
 * Escape karakter HTML untuk Telegram parse_mode: 'HTML'.
 * Jauh lebih aman dibanding legacy Markdown yang rentan error oleh karakter '_', '*', '[', '`'.
 */
function escapeHtml(value, fallback = 'N/A') {
  const str = safeText(value, fallback);
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Ekstraksi IP klien dari header proxy atau socket secara aman.
 */
function extractClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  const xff = req.headers['x-forwarded-for'];
  const realIp = req.headers['x-real-ip'];

  let candidate = '';

  if (typeof cfIp === 'string' && cfIp.trim()) {
    candidate = cfIp.trim();
  } else if (typeof xff === 'string' && xff.trim()) {
    candidate = xff.split(',')[0].trim();
  } else if (typeof realIp === 'string' && realIp.trim()) {
    candidate = realIp.trim();
  } else {
    candidate = req.ip || req.socket?.remoteAddress || '';
  }

  // Normalisasi IPv4-mapped IPv6 (contoh: ::ffff:103.10.20.30 -> 103.10.20.30)
  if (candidate.startsWith('::ffff:')) {
    candidate = candidate.slice(7);
  }

  return candidate || 'unknown';
}

/**
 * Deteksi IP lokal/privat agar tidak membuang waktu lookup ke ip-api.com.
 */
function isPrivateOrLocalIp(ip) {
  if (!ip || ip === 'unknown' || ip === '::1' || ip === 'localhost') return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true;
  if (/^(fc|fd|fe80:)/i.test(ip)) return true;
  return false;
}

/**
 * Klasifikasi perangkat, OS, dan browser dari User-Agent tanpa dependensi eksternal.
 */
function parseUserAgent(uaString) {
  const ua = typeof uaString === 'string' ? uaString : '';

  let deviceType = 'Desktop';
  if (/bot|crawl|spider|slurp|curl|wget|postman/i.test(ua)) {
    deviceType = 'Bot / CLI';
  } else if (/ipad|tablet|playbook|silk|(android(?!.*mobile))/i.test(ua)) {
    deviceType = 'Tablet';
  } else if (/mobile|iphone|ipod|android|blackberry|iemobile|opera mini/i.test(ua)) {
    deviceType = 'Mobile';
  }

  let os = 'Unknown OS';
  if (/windows nt/i.test(ua)) os = 'Windows';
  else if (/android/i.test(ua)) os = 'Android';
  else if (/iphone|ipad|ipod/i.test(ua)) os = 'iOS';
  else if (/mac os x|macintosh/i.test(ua)) os = 'macOS';
  else if (/cros/i.test(ua)) os = 'ChromeOS';
  else if (/linux/i.test(ua)) os = 'Linux';

  let browser = 'Unknown Browser';
  if (/edg\//i.test(ua)) browser = 'Microsoft Edge';
  else if (/opr\/|opera/i.test(ua)) browser = 'Opera';
  else if (/samsungbrowser/i.test(ua)) browser = 'Samsung Internet';
  else if (/firefox|fxios/i.test(ua)) browser = 'Firefox';
  else if (/chrome|crios/i.test(ua)) browser = 'Chrome';
  else if (/safari/i.test(ua)) browser = 'Safari';
  else if (/curl/i.test(ua)) browser = 'cURL';

  return { deviceType, os, browser, raw: safeText(ua, 'N/A', 300) };
}

/**
 * Validasi koordinat numerik dan bentuk URL Google Maps yang valid (anti null,null).
 */
function buildValidMapsLink(lat, lon) {
  if (lat === null || lat === undefined || lon === null || lon === undefined) return null;
  if (lat === '' || lon === '') return null;

  const numLat = Number(lat);
  const numLon = Number(lon);

  if (!Number.isFinite(numLat) || !Number.isFinite(numLon)) return null;
  if (Math.abs(numLat) > 90 || Math.abs(numLon) > 180) return null;

  return `https://www.google.com/maps?q=${numLat},${numLon}`;
}

/**
 * Helper fetch dengan AbortController timeout.
 */
async function fetchWithTimeout(url, options = {}, timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lookup estimasi lokasi & ISP berbasis IP via ip-api.com dengan penanganan error aman.
 */
async function lookupIpMetadata(ip) {
  if (isPrivateOrLocalIp(ip)) {
    return {
      available: false,
      reason: 'IP lokal/privat',
      city: null,
      regionName: null,
      country: null,
      isp: null,
      org: null,
      timezone: null,
      lat: null,
      lon: null
    };
  }

  const endpoint = `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,message,country,regionName,city,lat,lon,timezone,isp,org`;

  try {
    const response = await fetchWithTimeout(endpoint, { method: 'GET' }, IP_LOOKUP_TIMEOUT_MS);
    if (!response.ok) {
      return { available: false, reason: `HTTP ${response.status}` };
    }

    const data = await response.json();
    if (!data || data.status !== 'success') {
      return { available: false, reason: safeText(data?.message, 'Lookup ditolak') };
    }

    return {
      available: true,
      city: data.city ?? null,
      regionName: data.regionName ?? null,
      country: data.country ?? null,
      isp: data.isp ?? null,
      org: data.org ?? null,
      timezone: data.timezone ?? null,
      lat: data.lat ?? null,
      lon: data.lon ?? null
    };
  } catch (err) {
    const reason = err?.name === 'AbortError' ? 'Timeout lookup IP' : 'Gagal menghubungi layanan IP';
    return { available: false, reason };
  }
}

/**
 * Susun pesan Telegram berformat HTML yang bersih, aman, dan bebas error parsing.
 */
function buildTelegramReport({ ip, ipGeo, uaInfo, client, serverTime }) {
  const locationParts = [ipGeo.city, ipGeo.regionName, ipGeo.country].filter(Boolean);
  const locationLabel = locationParts.length > 0
    ? locationParts.join(', ')
    : `Tidak tersedia (${ipGeo.reason || 'N/A'})`;

  // Prioritaskan koordinat klien jika kebetulan ada, jika tidak gunakan estimasi IP
  const hasClientCoords = buildValidMapsLink(client.latitude, client.longitude);
  const ipMapsUrl = buildValidMapsLink(ipGeo.lat, ipGeo.lon);
  const mapsUrl = hasClientCoords || ipMapsUrl;
  const mapsLabel = hasClientCoords ? 'Koordinat Klien' : 'Estimasi Area IP';

  const mapsLine = mapsUrl
    ? `• <b>Peta (${mapsLabel}):</b> <a href="${escapeHtml(mapsUrl)}">Buka di Google Maps</a>`
    : `• <b>Peta:</b> Tidak tersedia`;

  const languagesText = Array.isArray(client.languages) && client.languages.length > 0
    ? client.languages.join(', ')
    : safeText(client.language);

  const lines = [
    '📍 <b>Laporan Interaksi One-Click</b>',
    '',
    '<b>Jaringan &amp; Estimasi IP</b>',
    `• <b>IP Publik:</b> <code>${escapeHtml(ip)}</code>`,
    `• <b>Lokasi IP:</b> ${escapeHtml(locationLabel)}`,
    `• <b>ISP / Org:</b> ${escapeHtml(ipGeo.isp || ipGeo.org)}`,
    `• <b>Timezone IP:</b> ${escapeHtml(ipGeo.timezone)}`,
    mapsLine,
    '',
    '<b>Perangkat &amp; Browser</b>',
    `• <b>Tipe / OS / Browser:</b> ${escapeHtml(`${uaInfo.deviceType} / ${uaInfo.os} / ${uaInfo.browser}`)}`,
    `• <b>Platform:</b> ${escapeHtml(client.platform)}`,
    `• <b>Layar / Viewport:</b> ${escapeHtml(client.screenResolution)} (${escapeHtml(client.viewport)})`,
    `• <b>CPU / RAM:</b> ${escapeHtml(client.hardwareConcurrency)} core / ${escapeHtml(client.deviceMemory)} GB`,
    `• <b>Bahasa:</b> ${escapeHtml(languagesText)}`,
    `• <b>Timezone Klien:</b> ${escapeHtml(client.timezone)}`,
    '',
    '<b>Konteks Waktu</b>',
    `• <b>Waktu Server:</b> <code>${escapeHtml(serverTime)}</code>`,
    `• <b>Waktu Klien:</b> <code>${escapeHtml(client.clientTimestamp)}</code>`,
    `• <b>Referrer:</b> ${escapeHtml(client.referrer)}`
  ];

  return lines.join('\n');
}

/**
 * Kirim laporan ke Telegram menggunakan sendMessage (tanpa foto).
 */
async function sendTelegramMessage(htmlText) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.warn('[API.js] TELEGRAM_BOT_TOKEN atau TELEGRAM_CHAT_ID belum dikonfigurasi. Pengiriman Telegram dilewati.');
    return { sent: false, reason: 'not_configured' };
  }

  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;

  try {
    const response = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: TELEGRAM_CHAT_ID,
          text: htmlText,
          parse_mode: 'HTML',
          disable_web_page_preview: true
        })
      },
      TELEGRAM_TIMEOUT_MS
    );

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      console.error(`[API.js] Telegram API gagal (${response.status}): ${errBody.slice(0, 200)}`);
      return { sent: false, reason: `telegram_http_${response.status}` };
    }

    return { sent: true };
  } catch (err) {
    const reason = err?.name === 'AbortError' ? 'telegram_timeout' : 'telegram_network_error';
    console.error(`[API.js] Error pengiriman Telegram: ${reason}`);
    return { sent: false, reason };
  }
}

// Route utama menyajikan halaman one-click
app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'publick kamera.html'));
});

// Health check sederhana
app.get('/api/health', (_req, res) => {
  res.status(200).json({ ok: true, status: 'healthy' });
});

// Endpoint utama pelacakan non-pop-up
app.post('/api/track', async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const serverTime = new Date().toISOString();
    const ip = extractClientIp(req);
    const uaInfo = parseUserAgent(req.headers['user-agent']);

    const client = {
      hardwareConcurrency: body.hardwareConcurrency ?? null,
      deviceMemory: body.deviceMemory ?? null,
      screenResolution: body.screenResolution ?? null,
      viewport: body.viewport ?? null,
      pixelRatio: body.pixelRatio ?? null,
      language: body.language ?? null,
      languages: Array.isArray(body.languages) ? body.languages.slice(0, 5) : [],
      platform: body.platform ?? null,
      timezone: body.timezone ?? null,
      referrer: body.referrer ?? null,
      clientTimestamp: body.clientTimestamp ?? null,
      // Opsional sepenuhnya — tidak diwajibkan pada alur one-click
      latitude: body.latitude ?? null,
      longitude: body.longitude ?? null
    };

    const ipGeo = await lookupIpMetadata(ip);
    const reportHtml = buildTelegramReport({ ip, ipGeo, uaInfo, client, serverTime });
    const telegramResult = await sendTelegramMessage(reportHtml);

    return res.status(200).json({
      ok: true,
      receivedAt: serverTime,
      ipGeoAvailable: Boolean(ipGeo.available),
      telegramSent: Boolean(telegramResult.sent)
    });
  } catch (err) {
    console.error('[API.js] Kesalahan internal pada /api/track:', err?.message || err);
    return res.status(500).json({
      ok: false,
      error: 'Internal server error'
    });
  }
});

// Penanganan payload JSON rusak agar server tidak crash atau membocorkan stack trace
app.use((err, _req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, error: 'Invalid JSON payload' });
  }
  return next(err);
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`[API.js] Server aktif di http://localhost:${PORT}`);
  });
}

module.exports = app;
