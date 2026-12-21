// Prosedürel PBR doku setlerini (public/js/texturegen.js) önceden KTX2'ye pişirir.
// Kullanım: node tools/bake-textures.mjs [isimFiltresi]
// basisu ikilisi: BASISU_PATH ortam değişkeni, PATH'teki `basisu` ya da
// node_modules/basisu/bin/<platform> altında aranır (geliştirme bağımlılığı,
// çalışma zamanı için gerekmez — çıktılar public/textures/ktx2 altında saklanır).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateMaterialData, generateUtilityData, MATERIAL_DEFS } from '../public/js/texturegen.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'public', 'textures', 'ktx2');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'if-bake-'));
const FILTER = process.argv[2] || '';

function findBasisu() {
  const exe = process.platform === 'win32' ? 'basisu.exe' : 'basisu';
  const candidates = [];
  if (process.env.BASISU_PATH) candidates.push(process.env.BASISU_PATH);
  const plat = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'darwin' : 'linux';
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  candidates.push(path.join(ROOT, 'node_modules', 'basisu', 'bin', plat, arch, exe));
  candidates.push(path.join(ROOT, 'node_modules', '.bin', exe));
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return exe;
}

function crc32(buf) {
  let c;
  const table = crc32.table || (crc32.table = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })());
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}

// RGBA tamponundan 8 bit RGB PNG (alpha kanalları kullanılmıyor).
function encodePng(rgba, size) {
  const stride = size * 3 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      const src = (y * size + x) * 4;
      const dst = row + 1 + x * 3;
      raw[dst] = rgba[src];
      raw[dst + 1] = rgba[src + 1];
      raw[dst + 2] = rgba[src + 2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function run(basisu, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(basisu, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`basisu çıkışı ${code}: ${args.join(' ')}\n${out.slice(-1200)}`));
    });
  });
}

const jobs = [];
function addJob(kind, mapName, data, size, mode) {
  if (FILTER && !`${kind}_${mapName}`.includes(FILTER) && !kind.includes(FILTER)) return;
  jobs.push({ kind, mapName, data, size, mode });
}

for (const kind of Object.keys(MATERIAL_DEFS)) {
  const d = generateMaterialData(kind);
  addJob(kind, 'albedo', d.albedo, d.size, 'srgb');
  addJob(kind, 'normal', d.normal, d.size, 'normal');
  addJob(kind, 'orm', d.orm, d.size, 'linear');
}
const util = generateUtilityData();
addJob('util', 'macro', util.macro, util.macroSize, 'linear');
addJob('util', 'detail', util.detail, util.detailSize, 'linear');

fs.mkdirSync(OUT, { recursive: true });
const basisu = findBasisu();
console.log(`basisu: ${basisu}`);
console.log(`pişirilecek doku: ${jobs.length}`);

let done = 0;
let failed = 0;

async function processJob(job) {
  const base = `${job.kind}_${job.mapName}`;
  const pngPath = path.join(TMP, `${base}.png`);
  fs.writeFileSync(pngPath, encodePng(job.data, job.size));
  const args = [pngPath, '-ktx2', '-uastc', '-uastc_level', '2', '-mipmap', '-output_path', TMP];
  if (job.mode === 'srgb') args.push('-mip_srgb');
  else if (job.mode === 'normal') args.push('-normal_map', '-mip_renorm');
  else args.push('-linear', '-mip_linear');
  await run(basisu, args);
  const src = path.join(TMP, `${base}.ktx2`);
  const dst = path.join(OUT, `${base}.ktx2`);
  fs.renameSync(src, dst);
  fs.rmSync(pngPath, { force: true });
  done++;
  const kb = Math.round(fs.statSync(dst).size / 1024);
  if (done % 5 === 0 || jobs.length <= 6) console.log(`[${done}/${jobs.length}] ${base}.ktx2 (${kb} KB)`);
}

const queue = jobs.slice();
async function worker() {
  while (queue.length) {
    const job = queue.shift();
    try {
      await processJob(job);
    } catch (err) {
      failed++;
      console.error(`HATA ${job.kind}_${job.mapName}: ${err.message}`);
    }
  }
}
const t0 = Date.now();
await Promise.all(Array.from({ length: Math.min(4, queue.length) }, () => worker()));
fs.rmSync(TMP, { recursive: true, force: true });
let total = 0;
for (const f of fs.readdirSync(OUT)) {
  if (f.endsWith('.ktx2')) total += fs.statSync(path.join(OUT, f)).size;
}
console.log(`bitti: ${done} doku, ${failed} hata, ${(total / 1048576).toFixed(2)} MB, ${((Date.now() - t0) / 1000).toFixed(1)} sn`);
if (failed) process.exitCode = 1;
