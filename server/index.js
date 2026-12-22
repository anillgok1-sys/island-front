// HTTP + WebSocket sunucusu. Çoklu oda (Auto-Sharding), RAM/Gzip statik önbellek ve çökme koruması içerir.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Game } from './game.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const SHARED = path.join(ROOT, 'shared');
const PORT = Number(process.env.PORT) || 3000;
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 40; // 40 oda x 24 oyuncu = 960 eşzamanlı oyuncu

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.glb': 'model/gltf-binary',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ktx2': 'image/ktx2',
  '.wasm': 'application/wasm',
};

const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg']);
const staticCache = new Map();
// Disk istatistiği (mtime/size) yol başına en fazla 500 ms'de bir yenilenir.
const STAT_CHECK_TTL_MS = 500;

const PERMISSIONS_POLICY = 'geolocation=(), microphone=(), camera=(), payment=(), usb=()';
// public/index.html satır içi script/style içermez; harici modüller ve ws bağlantısı serbesttir.
const CSP = [
  "default-src 'self'",
  // shortcut: Three.js basis_transcoder.js (Emscripten embind) calls newFunc(Function, args) inside a blob: worker; remove 'unsafe-eval' when upgrading to a -sDYNAMIC_EXECUTION=0 build or dedicated same-origin worker CSP
  "script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
].join('; ');

function loadStaticFile(filePath) {
  let cached = staticCache.get(filePath);
  const now = Date.now();
  if (cached && now - cached.checkedAt < STAT_CHECK_TTL_MS) return cached;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      staticCache.delete(filePath);
      return null;
    }
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      cached.checkedAt = now;
      return cached;
    }
    const raw = fs.readFileSync(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const gzip = COMPRESSIBLE.has(ext) ? zlib.gzipSync(raw, { level: 6 }) : null;
    const etag = '"' + crypto.createHash('md5').update(raw).digest('hex').slice(0, 16) + '"';
    cached = { raw, gzip, type, etag, mtimeMs: stat.mtimeMs, size: stat.size, checkedAt: now };
    staticCache.set(filePath, cached);
    return cached;
  } catch {
    staticCache.delete(filePath);
    return null;
  }
}

// Accept-Encoding q değerlerini dikkate alır: gzip;q=0 gzip kabul edilmez.
function acceptsGzip(header) {
  if (!header) return false;
  let gzipQ = null;
  for (const part of String(header).split(',')) {
    const segments = part.trim().toLowerCase().split(';');
    const coding = (segments[0] || '').trim();
    if (coding !== 'gzip' && coding !== 'x-gzip') continue;
    let q = 1;
    for (const seg of segments.slice(1)) {
      const m = seg.trim().match(/^q\s*=\s*([0-9]*\.?[0-9]+)$/);
      if (m) q = parseFloat(m[1]);
    }
    if (Number.isFinite(q) && (gzipQ === null || q > gzipQ)) gzipQ = q;
  }
  return gzipQ !== null && gzipQ > 0;
}

// --- Çoklu Oda (Auto-Sharding) Yöneticisi ---------------------------------
const rooms = [new Game('ADA-01')];
let nextRoomSeq = 2;

function pickRoom(requestedRoomId = null) {
  if (requestedRoomId) {
    const match = rooms.find((r) => r.roomId.toLowerCase() === requestedRoomId.toLowerCase());
    if (match && !match.isFullOfHumans()) return match;
  }
  for (const room of rooms) {
    if (!room.isFullOfHumans()) return room;
  }
  if (rooms.length < MAX_ROOMS) {
    const roomId = `ADA-${String(nextRoomSeq++).padStart(2, '0')}`;
    const newRoom = new Game(roomId);
    rooms.push(newRoom);
    console.log(`[lobby] Yoğun trafik nedeniyle yeni ada odası açıldı: ${roomId} (Toplam oda: ${rooms.length})`);
    return newRoom;
  }
  // Tüm odalar doluysa en az insan olan odayı döndür
  return rooms.slice().sort((a, b) => a.humanCount() - b.humanCount())[0];
}

// Boşalan ek odaları (ADA-02+) temizle, ADA-01 daima açık kalsın
const roomCleanupTimer = setInterval(() => {
  for (let i = rooms.length - 1; i >= 1; i--) {
    const r = rooms[i];
    if (r.clients.size === 0 && r.humanCount() === 0) {
      console.log(`[lobby] Boş oda kapatılıyor: ${r.roomId}`);
      r.destroy();
      rooms.splice(i, 1);
    }
  }
}, 45000);

function aggregateStatus() {
  let primary = null;
  let totalOnline = 0;
  let totalBots = 0;
  let totalPlayers = 0;
  let redTotal = 0;
  let blueTotal = 0;
  for (let i = 0; i < rooms.length; i++) {
    const st = i === 0 ? (primary = rooms[0].status()) : rooms[i].status();
    totalOnline += st.online;
    totalBots += st.bots;
    totalPlayers += st.total;
    redTotal += st.teams.red;
    blueTotal += st.teams.blue;
  }
  if (!primary) primary = rooms[0].status();
  return {
    ...primary,
    online: totalOnline,
    bots: totalBots,
    total: totalPlayers,
    rooms: rooms.length,
    roomId: peekRoom().roomId,
    teams: { red: redTotal, blue: blueTotal },
  };
}

// Yalnızca okuma amaçlı oda seçimi: durum uç noktaları yan etkiyle yeni oda açmaz.
function peekRoom(requestedRoomId = null) {
  if (requestedRoomId) {
    const match = rooms.find((r) => r.roomId.toLowerCase() === requestedRoomId.toLowerCase());
    if (match) return match;
  }
  for (const room of rooms) {
    if (!room.isFullOfHumans()) return room;
  }
  return rooms[0];
}

function safeJoin(base, requestPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(String(requestPath || '').split('?')[0]);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const normalized = path.posix.normalize(decoded.replace(/\\/g, '/'));
  const resolved = path.resolve(base, '.' + normalized);
  const rel = path.relative(base, resolved);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  return resolved;
}

// IP başına HTTP istek oranı: tek istemci statik/404 seliyle olay döngüsünü
// ve 20 Hz oyun döngüsünü boğamaz. İlk yükleme onlarca doku isteği yaptığı
// için pencere cömerttir (saniyede 240 istek, 400 patlama).
const httpWindow = new Map();
const httpHealthWindow = new Map();
function httpAllowed(ip, limit = 240, store = httpWindow) {
  const now = Date.now();
  let rec = store.get(ip);
  if (!rec || now - rec.start > 1000) {
    rec = { start: now, count: 0 };
    store.set(ip, rec);
  }
  return ++rec.count <= limit;
}
const httpWindowTimer = setInterval(() => {
  const now = Date.now();
  for (const store of [httpWindow, httpHealthWindow]) {
    for (const [ip, rec] of store) {
      if (now - rec.start > 5000) store.delete(ip);
    }
  }
}, 30000).unref();

function jsonHeaders(extra = {}) {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Permissions-Policy': PERMISSIONS_POLICY,
    ...extra,
  };
}

function isHttpsRequest(req) {
  const proto = req.headers['x-forwarded-proto'];
  return typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https';
}

const server = http.createServer((req, res) => {
  const httpIp = getClientIp(req);
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    res.writeHead(400, jsonHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }));
    res.end('Geçersiz istek');
    return;
  }

  // Sağlık ucu normal istemci kotasından önce ve ayrı (yüksek) sel sınırıyla yanıtlanır.
  if (url.pathname === '/healthz') {
    if (!httpAllowed(httpIp, 300, httpHealthWindow)) {
      res.writeHead(429, jsonHeaders({
        'Content-Type': 'text/plain; charset=utf-8',
        'Retry-After': '1',
        'Vary': 'Accept-Encoding',
      }));
      res.end('Çok fazla istek');
      return;
    }
    res.writeHead(200, jsonHeaders({ 'Vary': 'Accept-Encoding' }));
    res.end(JSON.stringify(aggregateStatus()));
    return;
  }

  if (!httpAllowed(httpIp)) {
    res.writeHead(429, jsonHeaders({
      'Content-Type': 'text/plain; charset=utf-8',
      'Retry-After': '1',
      'Vary': 'Accept-Encoding',
    }));
    res.end('Çok fazla istek');
    return;
  }

  if (url.pathname === '/api/status') {
    res.writeHead(200, jsonHeaders({ 'Vary': 'Accept-Encoding' }));
    res.end(JSON.stringify(aggregateStatus()));
    return;
  }

  let filePath = null;
  if (url.pathname.startsWith('/shared/')) {
    filePath = safeJoin(SHARED, url.pathname.slice('/shared'.length));
  } else {
    filePath = safeJoin(PUBLIC, url.pathname === '/' ? '/index.html' : url.pathname);
  }
  if (!filePath) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Permissions-Policy': PERMISSIONS_POLICY });
    res.end('Yasak');
    return;
  }

  const asset = loadStaticFile(filePath);
  if (!asset) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Permissions-Policy': PERMISSIONS_POLICY });
    res.end('Bulunamadı');
    return;
  }

  if (req.headers['if-none-match'] === asset.etag) {
    res.writeHead(304, {
      ETag: asset.etag,
      'Cache-Control': 'public, max-age=30, must-revalidate',
      'Vary': 'Accept-Encoding',
      'Permissions-Policy': PERMISSIONS_POLICY,
    });
    res.end();
    return;
  }

  const acceptGzip = !!asset.gzip && acceptsGzip(req.headers['accept-encoding']);
  const headers = {
    'Content-Type': asset.type,
    'Cache-Control': 'public, max-age=30, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': PERMISSIONS_POLICY,
    'Content-Security-Policy': CSP,
    'Vary': 'Accept-Encoding',
    ETag: asset.etag,
  };
  if (isHttpsRequest(req)) {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }
  if (acceptGzip) {
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = asset.gzip.length;
    res.writeHead(200, headers);
    res.end(asset.gzip);
  } else {
    headers['Content-Length'] = asset.raw.length;
    res.writeHead(200, headers);
    res.end(asset.raw);
  }
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16384 });
const ipConnections = new Map();
const MAX_CONNS_PER_IP = 12;

const TRUST_PROXY = /^(1|true|yes)$/i.test(process.env.TRUST_PROXY || '');
// WebSocket Origin doğrulaması (CSWSH): aynı köken, ALLOWED_ORIGINS listesi veya
// Origin başlığı olmayan (tarayıcı dışı) istemciler kabul edilir.
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/\/+$/, ''))
    .filter(Boolean),
);
function isAllowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const lower = String(origin).toLowerCase().replace(/\/+$/, '');
  if (ALLOWED_ORIGINS.has(lower)) return true;
  const host = req.headers.host;
  if (typeof host === 'string') {
    try {
      const u = new URL(lower);
      if (u.host.toLowerCase() === host.toLowerCase()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function isLoopbackIp(ip) {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
function normalizeIp(ip) {
  let s = String(ip || '').trim();
  if (s.startsWith('::ffff:')) s = s.slice(7);
  const m = s.match(IPV4_RE);
  if (m) {
    if (m.slice(1).some((x) => Number(x) > 255)) return null;
    return s;
  }
  if (s.includes(':')) return s.split('%')[0].toLowerCase();
  return null;
}

// XFF'ye yalnızca ham soket adresi güvenilir bir ara katmansa (loopback/özel ağ) güvenilir.
function isTrustedProxyPeer(ip) {
  const s = normalizeIp(ip);
  if (!s) return false;
  if (s === '::1') return true;
  if (IPV4_RE.test(s)) {
    const [a, b] = s.split('.').map(Number);
    if (a === 127 || a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  if (s.includes(':')) {
    if (s.startsWith('::')) return false;
    const first = parseInt(s.split(':')[0], 16);
    if (!Number.isFinite(first)) return false;
    return (first & 0xfe00) === 0xfc00; // fc00::/7
  }
  return false;
}
function ipBucket(ip) {
  if (ip.includes(':') && !ip.includes('.')) {
    // IPv6: /64 öneki baz alınarak sayılır (tek istemcinin blok içi adres
    // değiştirerek kotayı aşmasını engeller).
    const parts = ip.split('::');
    const head = parts[0] ? parts[0].split(':') : [];
    const tail = parts[1] !== undefined && parts[1] ? parts[1].split(':') : [];
    const expanded = [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
    return expanded.slice(0, 4).join(':');
  }
  return ip;
}
function rawClientIp(req) {
  return req.socket?.remoteAddress || 'unknown';
}
function getClientIp(req) {
  const remote = rawClientIp(req);
  if (TRUST_PROXY && isTrustedProxyPeer(remote)) {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.length > 0) {
      // Güvenilir proxy zinciri sağdan okunur: uç istemcinin uydurabildiği
      // ilk değer değil, proxy'nin eklediği en sağdaki geçerli adres alınır.
      const hops = fwd.split(',').map((x) => normalizeIp(x)).filter(Boolean);
      if (hops.length) return hops[hops.length - 1];
    }
  }
  return remote;
}

wss.on('connection', (ws, req) => {
  if (!isAllowedOrigin(req)) {
    try {
      ws.close(1008, 'Origin izin verilmiyor.');
    } catch {
      // yoksay
    }
    return;
  }
  const ip = getClientIp(req);
  const normalized = normalizeIp(ip) || 'unknown';
  // TRUST_PROXY açıkken loopback muafiyeti uygulanmaz: proxy arkasında tüm
  // istemciler loopback görünür ve kota tamamen devre dışı kalırdı.
  const exemptLoopback = !TRUST_PROXY && isLoopbackIp(normalized);
  if (!exemptLoopback) {
    const bucket = ipBucket(normalized);
    const active = ipConnections.get(bucket) || 0;
    if (active >= MAX_CONNS_PER_IP) {
      try {
        ws.close(1008, 'Aynı IP üzerinden maksimum bağlantı sınırına ulaşıldı.');
      } catch {
        // yoksay
      }
      return;
    }
    ipConnections.set(bucket, active + 1);
    ws.on('close', () => {
      const cur = ipConnections.get(bucket) || 1;
      if (cur <= 1) ipConnections.delete(bucket);
      else ipConnections.set(bucket, cur - 1);
    });
  }

  let reqRoom = null;
  try {
    const u = new URL(req.url, 'http://localhost');
    reqRoom = u.searchParams.get('room');
  } catch {
    // yoksay
  }
  const room = pickRoom(reqRoom);
  room.addClient(ws);
});

const pingTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {
      // yoksay
    }
  }
}, 30000);

let shuttingDown = false;
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(roomCleanupTimer);
  clearInterval(httpWindowTimer);
  clearInterval(pingTimer);
  for (const r of rooms) {
    try {
      r.destroy();
    } catch {
      // yoksay
    }
  }
  try {
    wss.close();
  } catch {
    // yoksay
  }
  const force = setTimeout(() => process.exit(code), 1500);
  force.unref?.();
  try {
    server.close(() => {
      clearTimeout(force);
      process.exit(code);
    });
    if (!server.listening) {
      clearTimeout(force);
      process.exit(code);
    }
  } catch {
    clearTimeout(force);
    process.exit(code);
  }
}

server.on('error', (err) => {
  const code = err?.code || '';
  if (code === 'EADDRINUSE') {
    console.error(`[server] Port ${PORT} zaten kullanımda (EADDRINUSE). Başka bir sunucu süreci çalışıyor olabilir.`);
  } else {
    console.error(`[server] HTTP sunucu hatası${code ? ` (${code})` : ''}:`, err?.message || err);
  }
  shutdown(1);
});

process.on('uncaughtException', (err) => {
  console.error('[server] Beklenmeyen hata yakalandı, sunucu kapatılıyor:', err?.stack || err?.message || err);
  shutdown(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('[server] İşlenmeyen Promise reddi yakalandı:', reason);
});

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out;
}

server.listen(PORT, '0.0.0.0', () => {
  console.log('');
  console.log('  ╔══════════════════════════════════════════════╗');
  console.log('  ║              ISLAND FRONT                    ║');
  console.log('  ╚══════════════════════════════════════════════╝');
  console.log(`  Yerel:   http://localhost:${PORT}`);
  for (const ip of lanAddresses()) console.log(`  Ağ:      http://${ip}:${PORT}`);
  console.log('  Durdurmak için Ctrl+C');
  console.log('');
});

process.on('SIGINT', () => {
  console.log('\nSunucu kapatılıyor...');
  shutdown(0);
});
process.on('SIGTERM', () => {
  console.log('\nSunucu kapatılıyor (SIGTERM)...');
  shutdown(0);
});
