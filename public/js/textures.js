// three.js tarafı: prosedürel PBR doku setlerini GPU dokularına dönüştürür,
// gökyüzünden çevre haritası (IBL) ve çim kartı dokusu üretir.
import * as THREE from '/vendor/three.module.js';
import { generateMaterialData, generateUtilityData, MATERIAL_DEFS } from './texturegen.js';

// Alpha-testli yaprak kümesi kartı: taç çevresinde silueti kıran ince dal uçları.
// Tonlar nötr-açık tutulur; asıl renk InstancedMesh örnek rengiyle verilir.
export function createLeafCardTexture() {
  const S = 128;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const g = c.getContext('2d');
  let s = 91357;
  const rnd = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  g.clearRect(0, 0, S, S);
  // İnce dallar
  g.strokeStyle = 'rgba(120, 104, 76, 0.95)';
  g.lineCap = 'round';
  for (let i = 0; i < 5; i++) {
    const a = -0.9 + rnd() * 1.8 + (i % 2 ? Math.PI : 0);
    const len = 24 + rnd() * 20;
    g.lineWidth = 1.2 + rnd() * 0.8;
    g.beginPath();
    g.moveTo(64, 66);
    g.quadraticCurveTo(
      64 + Math.cos(a) * len * 0.5 + (rnd() - 0.5) * 8,
      66 + Math.sin(a) * len * 0.5 + (rnd() - 0.5) * 8,
      64 + Math.cos(a) * len,
      66 + Math.sin(a) * len,
    );
    g.stroke();
  }
  // Yapraklar: orta damarlı, hafif ışık-gölge geçişli elipsler
  for (let i = 0; i < 34; i++) {
    const rad = 8 + rnd() * 34;
    const a = rnd() * Math.PI * 2;
    const cx = 64 + Math.cos(a) * rad * 0.86;
    const cy = 64 + Math.sin(a) * rad * 0.78;
    const rot = rnd() * Math.PI * 2;
    const lw = 7.5 + rnd() * 6.5;
    const lh = 3.4 + rnd() * 2.8;
    const shade = 0.82 + rnd() * 0.3;
    g.save();
    g.translate(cx, cy);
    g.rotate(rot);
    const grad = g.createLinearGradient(-lw, -lh, lw, lh);
    grad.addColorStop(0, `rgb(${Math.round(168 * shade)},${Math.round(190 * shade)},${Math.round(142 * shade)})`);
    grad.addColorStop(1, `rgb(${Math.round(214 * shade)},${Math.round(228 * shade)},${Math.round(184 * shade)})`);
    g.fillStyle = grad;
    g.beginPath();
    g.moveTo(-lw, 0);
    g.quadraticCurveTo(-lw * 0.15, -lh * 1.55, lw, 0);
    g.quadraticCurveTo(-lw * 0.15, lh * 1.55, -lw, 0);
    g.closePath();
    g.fill();
    g.strokeStyle = 'rgba(96, 112, 78, 0.55)';
    g.lineWidth = 0.7;
    g.beginPath();
    g.moveTo(-lw * 0.82, 0);
    g.lineTo(lw * 0.86, 0);
    g.stroke();
    g.restore();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

function dataTexture(data, size, { srgb = false, aniso = 8 } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(size, size);
  img.data.set(data);
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.anisotropy = aniso;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

function createProceduralMaterialSet(kind, maxAniso = 8) {
  const d = generateMaterialData(kind);
  return {
    map: dataTexture(d.albedo, d.size, { srgb: true, aniso: maxAniso }),
    normalMap: dataTexture(d.normal, d.size, { aniso: maxAniso }),
    ormMap: dataTexture(d.orm, d.size, { aniso: maxAniso }),
    tile: d.tile,
    normalStrength: d.normalStrength,
  };
}

function createProceduralUtilityTextures(maxAniso = 8) {
  const util = generateUtilityData();
  return {
    macroMap: dataTexture(util.macro, util.macroSize, { aniso: 1 }),
    detailMap: dataTexture(util.detail, util.detailSize, { aniso: maxAniso }),
  };
}

// Dönen nesne: { sets: { kind: { map, normalMap, ormMap, tile, normalStrength } }, macroMap, detailMap }
// map albedo (sRGB), normalMap teğet uzayı (OpenGL +Y), ormMap R=AO G=roughness B=metalness.
export function createTextureLibrary(maxAniso = 8) {
  const sets = {};
  for (const kind of Object.keys(MATERIAL_DEFS)) {
    sets[kind] = createProceduralMaterialSet(kind, maxAniso);
  }
  const util = createProceduralUtilityTextures(maxAniso);
  return { sets, macroMap: util.macroMap, detailMap: util.detailMap, source: 'procedural' };
}

// Önceden pişirilmiş KTX2 doku setlerini (tools/bake-textures.mjs) GPU'ya uygun
// sıkıştırılmış biçimde yükler. Her malzeme seti bağımsız yüklenir; yalnızca
// başarısız olan set(ler) prosedürel üretilir, yarım kalan dokular atılır.
export async function loadTextureLibrary(renderer, maxAniso = 8, onProgress = null) {
  let loader = null;
  const kinds = Object.keys(MATERIAL_DEFS);
  const total = kinds.length * 3 + 2;
  let loadedCount = 0;
  try {
    const { KTX2Loader } = await import('/vendor/jsm/loaders/KTX2Loader.js');
    loader = new KTX2Loader()
      .setTranscoderPath('/vendor/jsm/libs/basis/')
      .setWorkerLimit(4)
      .detectSupport(renderer);
    const base = '/textures/ktx2/';
    const loadTex = async (file, srgb, aniso) => {
      try {
        const tex = await loader.loadAsync(base + file);
        tex.name = file;
        tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        tex.anisotropy = aniso;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.generateMipmaps = false;
        tex.needsUpdate = true;
        return tex;
      } finally {
        if (onProgress) onProgress(++loadedCount, total);
      }
    };
    const loadTextureSet = async (kind) => {
      const results = await Promise.allSettled([
        loadTex(`${kind}_albedo.ktx2`, true, maxAniso),
        loadTex(`${kind}_normal.ktx2`, false, maxAniso),
        loadTex(`${kind}_orm.ktx2`, false, maxAniso),
      ]);
      const rejected = results.find((r) => r.status === 'rejected');
      if (rejected) {
        for (const r of results) {
          if (r.status === 'fulfilled') {
            try { r.value.dispose(); } catch { /* yoksay */ }
          }
        }
        console.warn(`[textures] ${kind} KTX2 seti yüklenemedi, bu set prosedürel üretiliyor:`, rejected.reason);
        return { ok: false, set: createProceduralMaterialSet(kind, maxAniso) };
      }
      const [map, normalMap, ormMap] = results.map((r) => r.value);
      return {
        ok: true,
        set: {
          map,
          normalMap,
          ormMap,
          tile: MATERIAL_DEFS[kind].tile,
          normalStrength: MATERIAL_DEFS[kind].normalStrength,
        },
      };
    };
    const setJobs = kinds.map(async (kind) => [kind, await loadTextureSet(kind)]);
    const macroJob = loadTex('util_macro.ktx2', false, 1);
    const detailJob = loadTex('util_detail.ktx2', false, maxAniso);
    const entries = await Promise.all(setJobs);
    const utilResults = await Promise.allSettled([macroJob, detailJob]);
    let macroMap;
    let detailMap;
    let utilOk = true;
    if (utilResults[0].status === 'fulfilled' && utilResults[1].status === 'fulfilled') {
      macroMap = utilResults[0].value;
      detailMap = utilResults[1].value;
    } else {
      utilOk = false;
      for (const r of utilResults) {
        if (r.status === 'fulfilled') {
          try { r.value.dispose(); } catch { /* yoksay */ }
        }
      }
      const rejected = utilResults.find((r) => r.status === 'rejected');
      console.warn('[textures] Yardımcı KTX2 dokuları yüklenemedi, prosedürel üretiliyor:', rejected?.reason);
      const util = createProceduralUtilityTextures(maxAniso);
      macroMap = util.macroMap;
      detailMap = util.detailMap;
    }
    const sets = {};
    let allKtx2 = utilOk;
    for (const [kind, loaded] of entries) {
      sets[kind] = loaded.set;
      if (!loaded.ok) allKtx2 = false;
    }
    return { sets, macroMap, detailMap, source: allKtx2 ? 'ktx2' : 'hybrid' };
  } catch (err) {
    console.warn('[textures] KTX2 dokuları yüklenemedi, prosedürel üretime dönülüyor:', err);
    return createTextureLibrary(maxAniso);
  } finally {
    if (loader) {
      try { loader.dispose(); } catch { /* yoksay */ }
      loader = null;
    }
  }
}

// Gökyüzü paletinden eşdikdörtgen (equirect) çevre haritası üretip PMREM ile filtreler.
// MeshStandardMaterial yüzeylerinde gökyüzü yansıması ve dolaylı ışık sağlar.
export function createEnvironmentMap(renderer, sunDir) {
  if (!renderer) return null;
  const W = 256;
  const H = 128;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0.0, '#2c588a');
  grad.addColorStop(0.34, '#6b97c2');
  grad.addColorStop(0.47, '#c9cfc9');
  grad.addColorStop(0.5, '#e2d8c2');
  grad.addColorStop(0.53, '#a9a48f');
  grad.addColorStop(0.75, '#6c6954');
  grad.addColorStop(1.0, '#3c3a2e');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);

  const su = (Math.atan2(sunDir.z, sunDir.x) / (Math.PI * 2) + 0.5) * W;
  const sv = (1 - (Math.asin(sunDir.y) / Math.PI + 0.5)) * H;
  for (const ox of [-W, 0, W]) {
    const g = ctx.createRadialGradient(su + ox, sv, 0, su + ox, sv, 36);
    g.addColorStop(0, 'rgba(255,250,236,1)');
    g.addColorStop(0.1, 'rgba(255,242,210,0.95)');
    g.addColorStop(0.38, 'rgba(255,224,178,0.32)');
    g.addColorStop(1, 'rgba(255,224,178,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  const pmrem = new THREE.PMREMGenerator(renderer);
  const rt = pmrem.fromEquirectangular(tex);
  tex.dispose();
  pmrem.dispose();
  return rt.texture;
}

// Alpha-testli çim tutamı kartı: altta koyu, uçlarda saman sarısına çalan bıçaklar.
export function createGrassCardTexture() {
  const S = 128;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const g = c.getContext('2d');
  let s = 424242;
  const rnd = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  for (let i = 0; i < 34; i++) {
    const baseX = 64 + (rnd() - 0.5) * 40;
    const height = 46 + rnd() * 72;
    const lean = (rnd() - 0.5) * 92;
    const tipX = Math.max(6, Math.min(122, baseX + lean));
    const tipY = S - height;
    const w0 = 1.9 + rnd() * 1.7;
    const shade = 0.35 + rnd() * 0.6;
    const grad = g.createLinearGradient(0, S, 0, tipY);
    grad.addColorStop(0, `rgb(${Math.round(56 + 22 * shade)},${Math.round(60 + 24 * shade)},${Math.round(34 + 14 * shade)})`);
    grad.addColorStop(1, `rgb(${Math.round(148 + 52 * shade)},${Math.round(140 + 46 * shade)},${Math.round(84 + 32 * shade)})`);
    g.fillStyle = grad;
    g.beginPath();
    g.moveTo(baseX - w0, S);
    g.quadraticCurveTo(baseX + lean * 0.22 - w0 * 0.5, S - height * 0.58, tipX, tipY);
    g.quadraticCurveTo(baseX + lean * 0.26 + w0 * 0.6, S - height * 0.52, baseX + w0, S);
    g.closePath();
    g.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

// Kenarları kusursuz tekrarlayan değer gürültüsü (su dokuları için).
function periodicValue(ix, iy, period, seed) {
  const x = ((ix % period) + period) % period;
  const y = ((iy % period) + period) % period;
  let h = Math.imul(x + 1, 374761393) ^ Math.imul(y + 1, 668265263) ^ Math.imul(seed, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

function periodicFbm(u, v, period, octaves, seed) {
  let sum = 0;
  let amp = 0.5;
  let total = 0;
  let p = period;
  for (let o = 0; o < octaves; o++) {
    const x = u * p;
    const y = v * p;
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = x - ix;
    const fy = y - iy;
    const ux = fx * fx * (3 - 2 * fx);
    const uy = fy * fy * (3 - 2 * fy);
    const s = seed + o * 17;
    const a = periodicValue(ix, iy, p, s);
    const b = periodicValue(ix + 1, iy, p, s);
    const c = periodicValue(ix, iy + 1, p, s);
    const d = periodicValue(ix + 1, iy + 1, p, s);
    sum += (a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy) * amp;
    total += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / total;
}

// Su yüzeyi için teğet-uzayı dalgacık normali ve kıyı köpüğü dokusu.
// İkisi de 256² ve kenarları kusursuz tekrarlar.
export function createWaterTextures(maxAniso = 4) {
  const S = 256;
  const TAU = Math.PI * 2;
  const waves = [
    { kx: 2, ky: 1, amp: 0.42, ph: 0.3 },
    { kx: -1, ky: 3, amp: 0.3, ph: 1.9 },
    { kx: 4, ky: 2, amp: 0.16, ph: 4.1 },
    { kx: -3, ky: 5, amp: 0.1, ph: 2.6 },
    { kx: 6, ky: -2, amp: 0.08, ph: 5.3 },
  ];
  const height = new Float32Array(S * S);
  const normalData = new Uint8ClampedArray(S * S * 4);
  const foamData = new Uint8ClampedArray(S * S * 4);
  for (let y = 0; y < S; y++) {
    const v = (y + 0.5) / S;
    for (let x = 0; x < S; x++) {
      const u = (x + 0.5) / S;
      let h = 0;
      for (const w of waves) h += Math.sin(TAU * (w.kx * u + w.ky * v) + w.ph) * w.amp;
      h += (periodicFbm(u, v, 8, 3, 3107) - 0.5) * 0.85;
      height[y * S + x] = h;

      const streak = periodicFbm(u, v, 6, 4, 4201);
      const fine = periodicFbm(u, v, 24, 2, 4409);
      const foam = Math.min(1, Math.max(0, (streak * 0.72 + fine * 0.28 - 0.36) * 2.6));
      const j = (y * S + x) * 4;
      foamData[j] = foam * 255;
      foamData[j + 1] = foam * 255;
      foamData[j + 2] = foam * 255;
      foamData[j + 3] = 255;
    }
  }
  for (let y = 0; y < S; y++) {
    const ym = (y - 1 + S) % S;
    const yp = (y + 1) % S;
    for (let x = 0; x < S; x++) {
      const xm = (x - 1 + S) % S;
      const xp = (x + 1) % S;
      const dx = (height[ym * S + xp] + 2 * height[y * S + xp] + height[yp * S + xp])
        - (height[ym * S + xm] + 2 * height[y * S + xm] + height[yp * S + xm]);
      const dy = (height[yp * S + xm] + 2 * height[yp * S + x] + height[yp * S + xp])
        - (height[ym * S + xm] + 2 * height[ym * S + x] + height[ym * S + xp]);
      const strength = 1.9;
      let nx = -dx * strength;
      let ny = dy * strength;
      const inv = 1 / Math.sqrt(nx * nx + ny * ny + 1);
      nx *= inv;
      ny *= inv;
      const j = (y * S + x) * 4;
      normalData[j] = (nx * 0.5 + 0.5) * 255;
      normalData[j + 1] = (ny * 0.5 + 0.5) * 255;
      normalData[j + 2] = (inv * 0.5 + 0.5) * 255;
      normalData[j + 3] = 255;
    }
  }
  return {
    normalMap: dataTexture(normalData, S, { aniso: maxAniso }),
    foamMap: dataTexture(foamData, S, { aniso: maxAniso }),
  };
}
