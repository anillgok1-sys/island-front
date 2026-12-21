// Prosedürel PBR doku verisi: albedo (sRGB), normal (tileable Sobel) ve
// ORM (R = AO, G = roughness, B = metalness). three.js kanal düzeniyle uyumlu.
// Bu modül DOM/three bağımsızdır; böylece tarayıcı dışında da test edilebilir.

const TAU = Math.PI * 2;
const INV_TAU = 1 / TAU;

function clamp01(x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
function mix(a, b, t) { return a + (b - a) * t; }
function fract(x) { return x - Math.floor(x); }

function hash2(ix, iy, seed) {
  let h = Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263) + Math.imul(seed | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

// Kafes noktaları px × py periyodunda sarıldığı için doku kenarları kusursuz eşleşir.
function noise2(x, y, px, py, seed) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const x0 = ((xi % px) + px) % px;
  const y0 = ((yi % py) + py) % py;
  const x1 = (x0 + 1) % px;
  const y1 = (y0 + 1) % py;
  const a = hash2(x0, y0, seed);
  const b = hash2(x1, y0, seed);
  const c = hash2(x0, y1, seed);
  const d = hash2(x1, y1, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

function fbm(u, v, fx, fy, octaves, seed, gain = 0.5) {
  let amp = 1;
  let sum = 0;
  let norm = 0;
  let x = fx;
  let y = fy;
  for (let o = 0; o < octaves; o++) {
    sum += amp * noise2(u * x, v * y, x, y, seed + o * 131);
    norm += amp;
    amp *= gain;
    x *= 2;
    y *= 2;
  }
  return sum / norm;
}

function smoothstep(e0, e1, x) {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

// Tileable Worley (F1) — yaprak, iğne ve taş kümeleri için.
const WORLEY = { d1: 0, d2: 0, id: 0, dx: 0, dy: 0 };
function worley(u, v, grid, seed) {
  const gx = Math.floor(u * grid);
  const gy = Math.floor(v * grid);
  let best = 1e9;
  let second = 1e9;
  let id = 0;
  let bx = 0;
  let by = 0;
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const nx = gx + ox;
      const ny = gy + oy;
      const cx = ((nx % grid) + grid) % grid;
      const cy = ((ny % grid) + grid) % grid;
      const px = (nx + 0.5 + (hash2(cx, cy, seed) - 0.5) * 0.86) / grid;
      const py = (ny + 0.5 + (hash2(cx, cy, seed + 71) - 0.5) * 0.86) / grid;
      let dx = u - px;
      let dy = v - py;
      if (dx > 0.5) dx -= 1; else if (dx < -0.5) dx += 1;
      if (dy > 0.5) dy -= 1; else if (dy < -0.5) dy += 1;
      const d2 = dx * dx + dy * dy;
      if (d2 < best) {
        second = best;
        best = d2;
        bx = dx;
        by = dy;
        id = hash2(cx, cy, seed + 13);
      } else if (d2 < second) {
        second = d2;
      }
    }
  }
  WORLEY.d1 = Math.sqrt(best);
  WORLEY.d2 = Math.sqrt(second);
  WORLEY.id = id;
  WORLEY.dx = bx;
  WORLEY.dy = by;
  return WORLEY;
}

// --- Metal panel çizikleri (doku düzleminde sabit segmentler) -----------------
const SCRATCHES = (() => {
  const list = [];
  let s = 9151;
  const rnd = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  for (let i = 0; i < 30; i++) {
    const x0 = rnd();
    const y0 = rnd();
    const ang = rnd() * TAU;
    const len = 0.04 + rnd() * 0.16;
    list.push({
      x0, y0, len,
      dx: Math.cos(ang), dy: Math.sin(ang),
      minX: Math.min(x0, x0 + Math.cos(ang) * len) - 0.01,
      maxX: Math.max(x0, x0 + Math.cos(ang) * len) + 0.01,
      minY: Math.min(y0, y0 + Math.sin(ang) * len) - 0.01,
      maxY: Math.max(y0, y0 + Math.sin(ang) * len) + 0.01,
    });
  }
  return list;
})();

// --- Malzeme tarifleri -------------------------------------------------------
// out: { r, g, b (sRGB 0..1), h (0..1), rough, metal, ao }
const SHADERS = {
  // 1.2 m karo: 4 yatay kalas, damar, budak, çivi, derz ve güneşte solma.
  wood(u, v, o) {
    const rows = 4;
    const row = Math.floor(v * rows);
    const fy = v * rows - row;
    const rnd = hash2(row, 7, 501);
    const edge = Math.min(fy, 1 - fy);
    const gap = 1 - smoothstep(0.0, 0.05, edge);

    const jx = 0.2 + hash2(row, 31, 540) * 0.6;
    let jd = Math.abs(u - jx);
    jd = Math.min(jd, 1 - jd);
    const joint = 1 - smoothstep(0.0, 0.007, jd);

    // Damar: u boyunca uzun, v boyunca ince dalgalanan lifler.
    const warp = fbm(u, v, 3, 4, 2, 510 + row) - 0.5;
    const grain = fbm(u + warp * 0.10, v, 4, 48, 3, 520 + row);
    const fine = fbm(u, v, 16, 96, 2, 530 + row);
    const broad = fbm(u, v, 2, 3, 2, 545 + row);

    // Budak: her kalasta bir adet, lifler etrafında hafifçe bükülür.
    const kx = 0.12 + hash2(row, 55, 560) * 0.76;
    const ky = 0.3 + hash2(row, 57, 561) * 0.4;
    let kdx = Math.abs(u - kx);
    kdx = Math.min(kdx, 1 - kdx) * 1.2;
    const kdy = (fy - ky) * 0.3;
    const kd = Math.sqrt(kdx * kdx + kdy * kdy);
    const knot = 1 - smoothstep(0.012, 0.04, kd);
    const knotHalo = Math.exp(-(kd * kd) / 0.01);

    // Çivi başları: uç derzinin iki yanında, kalasın üst ve altına yakın.
    let nail = 0;
    for (let n = 0; n < 4; n++) {
      const nx = jx + ((n & 1) ? 0.028 : -0.028);
      const ny = (n & 2) ? 0.78 : 0.22;
      const ndx = (u - nx) * 1.2;
      const ndy = (fy - ny) * 0.3;
      const nd = Math.sqrt(ndx * ndx + ndy * ndy);
      nail = Math.max(nail, 1 - smoothstep(0.008, 0.014, nd));
    }

    let val = 0.74 + (rnd - 0.5) * 0.13;
    val *= 0.88 + grain * 0.22;
    val += (fine - 0.5) * 0.06 + (broad - 0.5) * 0.08;
    val += (grain - 0.5) * 0.18 * knotHalo;
    val *= 1 - knot * 0.45;
    val *= 1 - gap * 0.62;
    val *= 1 - joint * 0.34;
    val *= 1 - nail * 0.25;

    const warm = (grain - 0.5) * 0.05;
    o.r = clamp01(val * (1.035 + warm));
    o.g = clamp01(val * (0.975 + warm * 0.4));
    o.b = clamp01(val * 0.885);

    o.h = clamp01(0.58 + (grain - 0.5) * 0.22 + (fine - 0.5) * 0.08 - gap * 0.5 - joint * 0.2 - knot * 0.08 + nail * 0.25 + knotHalo * 0.05);
    o.rough = clamp01(0.76 + (fine - 0.5) * 0.12 - grain * 0.07 + gap * 0.16 - nail * 0.45 + knot * 0.04);
    o.metal = nail * 0.85;
    o.ao = clamp01(1 - gap * 0.62 - joint * 0.35 - knot * 0.22);
  },

  // 2.0 m karo: mala izli sıva; ince çatlaklar, dökülmüş yama, dikey akıntı.
  plaster(u, v, o) {
    const wu = fbm(u, v, 3, 3, 2, 611) - 0.5;
    const wv = fbm(u, v, 3, 3, 2, 617) - 0.5;
    const U = u + wu * 0.09;
    const V = v + wv * 0.09;

    const broad = fbm(U, V, 3, 3, 3, 620);
    const mid = fbm(U, V, 12, 12, 3, 630);
    const fine = fbm(u, v, 96, 96, 2, 640);
    const trowel = fbm(U, V, 4, 20, 2, 650);

    const cn = fbm(U, V, 5, 5, 4, 660);
    const crack = 1 - smoothstep(0.0, 0.016, Math.abs(cn - 0.5));
    const cn2 = fbm(U, V, 9, 9, 3, 670);
    const hair = (1 - smoothstep(0.0, 0.008, Math.abs(cn2 - 0.47))) * 0.55 * smoothstep(0.38, 0.65, broad);

    const patchN = fbm(U, V, 3, 3, 2, 680);
    const patch = smoothstep(0.67, 0.71, patchN + (fine - 0.5) * 0.03);

    const streak = fbm(U, V, 26, 2, 3, 690);
    const stain = smoothstep(0.55, 0.76, streak) * (0.3 + 0.45 * broad) * (0.45 + 0.55 * V);

    let val = 0.885 + (broad - 0.5) * 0.10 + (mid - 0.5) * 0.05 + (fine - 0.5) * 0.035 + (trowel - 0.5) * 0.04;
    // Dökülmüş yama: alt sıva daha kaba ve koyu.
    const under = 0.76 + (fine - 0.5) * 0.14 + (mid - 0.5) * 0.1;
    val = mix(val, under, patch);
    val *= 1 - stain * 0.16;
    val *= 1 - crack * 0.24;
    val *= 1 - hair * 0.1;

    o.r = clamp01(val * (1.012 - stain * 0.03));
    o.g = clamp01(val * (0.995 - stain * 0.08));
    o.b = clamp01(val * (0.95 - stain * 0.15));

    o.h = clamp01(0.55 + (broad - 0.5) * 0.18 + (mid - 0.5) * 0.2 + (fine - 0.5) * 0.1 + (trowel - 0.5) * 0.08 - crack * 0.34 - hair * 0.12 - patch * 0.16);
    o.rough = clamp01(0.86 + (fine - 0.5) * 0.06 + stain * 0.07 + patch * 0.07 + crack * 0.06);
    o.metal = 0;
    o.ao = clamp01(1 - crack * 0.36 - hair * 0.14 - stain * 0.08 - patch * 0.12);
  },

  // 1.8 m karo: 4 sıra × 6 sütun yarım silindir Akdeniz kiremiti.
  roof(u, v, o) {
    const rows = 4;
    const cols = 6;
    const vv = v * rows;
    const row = Math.floor(vv);
    const fy = vv - row;
    const off = (row & 1) * 0.5;
    const uu = u * cols + off;
    const colRaw = Math.floor(uu);
    const fx = uu - colRaw;
    const col = ((colRaw % cols) + cols) % cols;
    const tileId = hash2(col, row, 711);
    const tileId2 = hash2(col, row, 719);

    const across = Math.sin(Math.PI * fx);
    const profile = Math.pow(Math.max(across, 0), 0.55);
    const overlap = smoothstep(0.0, 0.17, fy);
    const edgeDark = 1 - smoothstep(0.0, 0.13, Math.min(fx, 1 - fx));
    const bottomLip = smoothstep(0.9, 1.0, fy);

    const grain = fbm(u, v, 24, 24, 3, 720);
    const pit = fbm(u, v, 64, 64, 2, 730);
    const eff = fbm(u + 0.37, v + 0.11, 5, 5, 3, 740);
    const aged = smoothstep(0.58, 0.92, fbm(u, v, 4, 4, 2, 750));
    const mossAmt = smoothstep(0.56, 0.72, eff) * (0.3 + 0.7 * (1 - profile));

    let val = 0.80 + (tileId - 0.5) * 0.2;
    val *= 0.86 + 0.16 * profile;
    val += (grain - 0.5) * 0.1 + (pit - 0.5) * 0.05;
    val *= 1 - aged * 0.16;
    val *= 1 - edgeDark * 0.42;
    val *= 1 - (1 - overlap) * 0.3;
    val *= 1 - bottomLip * 0.2;

    let r = val * 1.03;
    let g = val * 0.96;
    let b = val * 0.875;
    // Yosun / kireç: sıcak kiremit tonundan soğuk yeşile.
    const mr = val * 0.76;
    const mg = val * 0.84;
    const mb = val * 0.58;
    const m = mossAmt * 0.6;
    r = mix(r, mr, m);
    g = mix(g, mg, m);
    b = mix(b, mb, m);
    o.r = clamp01(r);
    o.g = clamp01(g);
    o.b = clamp01(b);

    o.h = clamp01(0.14 + 0.74 * profile * (0.72 + 0.28 * overlap) + (grain - 0.5) * 0.08 - pit * 0.04 - bottomLip * 0.35 + mossAmt * 0.04);
    o.rough = clamp01(0.76 + (tileId2 - 0.5) * 0.12 + mossAmt * 0.14 + aged * 0.06 + edgeDark * 0.1);
    o.metal = 0;
    o.ao = clamp01(1 - edgeDark * 0.5 - (1 - overlap) * 0.25 - bottomLip * 0.22 - mossAmt * 0.05);
  },

  // 1.6 m karo: 2×2 boyalı çelik panel; perçin, dikiş, çizik ve pas.
  metal(u, v, o) {
    const pu = u * 2;
    const pv = v * 2;
    const fx = pu - Math.floor(pu);
    const fy = pv - Math.floor(pv);
    const edge = Math.min(Math.min(fx, 1 - fx), Math.min(fy, 1 - fy));
    const seam = 1 - smoothstep(0.0, 0.022, edge);
    const bevel = smoothstep(0.0, 0.08, edge);

    const brush = fbm(u, v, 6, 128, 2, 811);
    const brushV = fbm(v, u, 6, 128, 2, 813);
    const broad = fbm(u, v, 4, 4, 3, 820);
    const fine = fbm(u, v, 96, 96, 2, 830);

    // Perçinler (panel içi metre koordinatı; panel 0.8 m).
    const mx = fx * 0.8;
    const my = fy * 0.8;
    let minD = 1e9;
    for (let i = 0; i < 3; i++) {
      const y = 0.14 + i * 0.26;
      let d = Math.hypot(mx - 0.055, my - y);
      if (d < minD) minD = d;
      d = Math.hypot(mx - 0.745, my - y);
      if (d < minD) minD = d;
      const x = 0.22 + i * 0.18;
      d = Math.hypot(mx - x, my - 0.055);
      if (d < minD) minD = d;
      d = Math.hypot(mx - x, my - 0.745);
      if (d < minD) minD = d;
    }
    const rivet = 1 - smoothstep(0.016, 0.024, minD);
    const rivetHalo = (1 - smoothstep(0.018, 0.034, minD)) - rivet;

    // Çizikler: sadece sınırlayıcı kutu içindeyse hesaplanır.
    let scratch = 0;
    for (let i = 0; i < SCRATCHES.length; i++) {
      const s = SCRATCHES[i];
      if (u < s.minX || u > s.maxX || v < s.minY || v > s.maxY) continue;
      const px = u - s.x0;
      const py = v - s.y0;
      const t = px * s.dx + py * s.dy;
      if (t < 0 || t > s.len) continue;
      const perp = Math.abs(px * s.dy - py * s.dx);
      const d = 1 - smoothstep(0.0, 0.0026, perp);
      if (d > scratch) scratch = d;
    }

    const rustN = fbm(u + 0.13, v + 0.41, 5, 5, 3, 860);
    const rust = clamp01(smoothstep(0.63, 0.77, rustN + seam * 0.12 + rivetHalo * 0.2 + scratch * 0.25) * (1 - scratch * 0.7));

    let val = 0.85 + (broad - 0.5) * 0.08 + (brush - 0.5) * 0.05 + (fine - 0.5) * 0.03;
    val *= 1 - seam * 0.52;
    val *= 1 + rivet * 0.06 - rivetHalo * 0.12;
    val *= 1 + scratch * 0.10;

    let r = val * (0.99 + (brush - 0.5) * 0.03);
    let g = val * 1.0;
    let b = val * (1.01 - (brush - 0.5) * 0.03);
    // Pas: mat turuncu-kahve; yüzeyin geri kalanından belirgin ayrışır.
    const rr = 0.34 + (rustN - 0.5) * 0.22 + (fine - 0.5) * 0.08;
    const rg = 0.235 + (rustN - 0.5) * 0.14;
    const rb = 0.145 + (rustN - 0.5) * 0.08;
    r = mix(r, rr, rust);
    g = mix(g, rg, rust);
    b = mix(b, rb, rust);
    o.r = clamp01(r);
    o.g = clamp01(g);
    o.b = clamp01(b);

    o.h = clamp01(0.58 + (brush - 0.5) * 0.05 + (fine - 0.5) * 0.04 - seam * 0.32 - rivetHalo * 0.08 + rivet * 0.24 - scratch * 0.05 + rust * 0.04 * rustN);
    o.rough = clamp01(0.54 + (broad - 0.5) * 0.12 + (brush - 0.5) * 0.08 - scratch * 0.22 - rivet * 0.2 + rust * 0.4);
    o.metal = clamp01(0.34 * bevel + rivet * 0.6 + scratch * 0.6 - rust * 0.34);
    o.ao = clamp01(1 - seam * 0.5 - rivetHalo * 0.35 - rust * 0.05);
  },

  // 1.0 m karo: dokuma jeotekstil / kum torbası hasırı + kırışıklık ve leke.
  sand(u, v, o) {
    const N = 40;
    const tx = u * N;
    const ty = v * N;
    const ix = Math.floor(tx);
    const iy = Math.floor(ty);
    const fx = tx - ix;
    const fy = ty - iy;
    const warp = Math.pow(Math.sin(Math.PI * fx), 1.5);
    const weft = Math.pow(Math.sin(Math.PI * fy), 1.5);
    const over = ((ix + iy) & 1) === 0;
    const threadH = over ? Math.max(warp, weft * 0.32) : Math.max(weft, warp * 0.32);
    const hole = (1 - warp) * (1 - weft);

    const fold = fbm(u, v, 3, 3, 3, 910);
    const crease = fbm(u + fold * 0.06, v, 4, 12, 2, 915);
    const fine = fbm(u, v, 64, 64, 2, 920);
    const stain = smoothstep(0.55, 0.75, fbm(u, v, 3, 4, 2, 930)) * 0.14;

    let val = 0.86 + (fold - 0.5) * 0.12 + (fine - 0.5) * 0.08 + (threadH - 0.55) * 0.12 - hole * 0.14 - stain;
    val *= 1 + (crease - 0.5) * 0.08;
    o.r = clamp01(val * 1.012);
    o.g = clamp01(val * 0.99);
    o.b = clamp01(val * 0.935);

    o.h = clamp01(0.4 + threadH * 0.34 + (fold - 0.5) * 0.3 + (crease - 0.5) * 0.18 - hole * 0.12);
    o.rough = clamp01(0.92 + (fold - 0.5) * 0.07 - threadH * 0.04);
    o.metal = 0;
    o.ao = clamp01(1 - hole * 0.38 - (1 - threadH) * 0.1);
  },

  // 0.6 m karo: askeri ripstop kumaş; ince dokuma + 6 iplikte bir takviye.
  fabric(u, v, o) {
    const N = 48;
    const tx = u * N;
    const ty = v * N;
    const ix = Math.floor(tx);
    const iy = Math.floor(ty);
    const fx = tx - ix;
    const fy = ty - iy;
    const rip = ((ix % 6) === 0) || ((iy % 6) === 0);
    const warp = Math.pow(Math.sin(Math.PI * fx), 1.4);
    const weft = Math.pow(Math.sin(Math.PI * fy), 1.4);
    const over = ((ix + iy) & 1) === 0;
    let threadH = over ? Math.max(warp, weft * 0.35) : Math.max(weft, warp * 0.35);
    if (rip) threadH = Math.max(threadH, 0.78);
    const hole = (1 - warp) * (1 - weft) * (rip ? 0.4 : 1);

    const wr1 = fbm(u, v, 3, 4, 3, 1010);
    const wr2 = fbm(u + wr1 * 0.08, v, 5, 3, 2, 1015);
    const fine = fbm(u, v, 64, 64, 2, 1020);
    const stain = smoothstep(0.58, 0.78, fbm(u, v, 3, 3, 2, 1030)) * 0.1;

    let val = 0.89 + (wr1 - 0.5) * 0.13 + (wr2 - 0.5) * 0.06 + (threadH - 0.55) * 0.07 + (fine - 0.5) * 0.03 - hole * 0.1 - stain;
    o.r = clamp01(val * 0.995);
    o.g = clamp01(val * 1.0);
    o.b = clamp01(val * 0.965);

    o.h = clamp01(0.42 + threadH * 0.14 + (wr1 - 0.5) * 0.52 + (wr2 - 0.5) * 0.2);
    o.rough = clamp01(0.9 + (wr1 - 0.5) * 0.07 - threadH * 0.03);
    o.metal = 0;
    o.ao = clamp01(1 - hole * 0.3 - (1 - threadH) * 0.06);
  },

  // 2.4 m karo: granit/bazalt; tabakalanma, blok kırıkları, çatlak, mineral, liken.
  rock(u, v, o) {
    const wu = fbm(u, v, 3, 3, 2, 1101) - 0.5;
    const wv = fbm(u, v, 3, 3, 2, 1103) - 0.5;
    const U = u + wu * 0.13;
    const V = v + wv * 0.13;

    const broad = fbm(U, V, 3, 3, 4, 1110);
    const block = fbm(U, V, 4, 4, 3, 1130);
    const fine = fbm(u, v, 96, 96, 2, 1140);
    const wave = fbm(U, V, 3, 2, 2, 1115);

    const band = 0.5 + 0.5 * Math.sin((V * 9 + U * 2 + wave * 2.6) * TAU);
    const band2 = 0.5 + 0.5 * Math.sin((V * 23 - U * 3 + wave * 4.0) * TAU);

    const c1 = fbm(U, V, 4, 4, 4, 1150);
    const crack1 = 1 - smoothstep(0.0, 0.017, Math.abs(c1 - 0.5));
    const c2 = fbm(U, V, 8, 8, 3, 1160);
    const crack2 = (1 - smoothstep(0.0, 0.009, Math.abs(c2 - 0.52))) * smoothstep(0.44, 0.62, block);

    const sp = noise2(u * 192, v * 192, 192, 192, 1170);
    const lightSpeck = smoothstep(0.86, 0.95, sp);
    const darkSpeck = smoothstep(0.13, 0.04, sp);

    const lichN = fbm(U, V, 4, 4, 3, 1180);
    const lich = smoothstep(0.57, 0.71, lichN) * (1 - crack1);

    let val = 0.73 + (broad - 0.5) * 0.22 + (band - 0.5) * 0.08 + (band2 - 0.5) * 0.04 + (block - 0.5) * 0.12 + (fine - 0.5) * 0.06;
    val *= 1 - crack1 * 0.42 - crack2 * 0.22;
    val += lightSpeck * 0.09 - darkSpeck * 0.1;

    let r = val * 1.02;
    let g = val * 1.0;
    let b = val * 0.945;
    const m = lich * 0.55;
    r = mix(r, val * 0.84, m);
    g = mix(g, val * 0.88, m);
    b = mix(b, val * 0.7, m);
    o.r = clamp01(r);
    o.g = clamp01(g);
    o.b = clamp01(b);

    o.h = clamp01(0.5 + (broad - 0.5) * 0.34 + (block - 0.5) * 0.24 + (band - 0.5) * 0.12 + (fine - 0.5) * 0.08 - crack1 * 0.42 - crack2 * 0.2 + lich * 0.03);
    o.rough = clamp01(0.8 + (fine - 0.5) * 0.08 + (block - 0.5) * 0.1 - (band - 0.5) * 0.05 + lich * 0.12 - lightSpeck * 0.08);
    o.metal = 0;
    o.ao = clamp01(1 - crack1 * 0.55 - crack2 * 0.25 - (1 - block) * 0.12);
  },

  // 0.9 m karo: dikey kabuk plakaları, lifli oluklar, yosun.
  bark(u, v, o) {
    const wu = fbm(u, v, 3, 2, 2, 1201) - 0.5;
    const U = u + wu * 0.1;
    const plateN = fbm(U, v, 9, 2, 3, 1210);
    const kink = (fbm(U, v, 4, 8, 2, 1215) - 0.5) * 0.15;
    const plate = smoothstep(0.37, 0.52, plateN + kink);
    const fiber = fbm(U, v, 32, 4, 2, 1220);
    const fine = fbm(u, v, 96, 32, 2, 1230);
    const broad = fbm(u, v, 3, 3, 2, 1240);
    const moss = smoothstep(0.57, 0.72, fbm(u, v, 4, 3, 2, 1250)) * 0.55;

    let val = 0.56 + plate * 0.24 + (fiber - 0.5) * 0.14 + (fine - 0.5) * 0.07 + (broad - 0.5) * 0.1;
    const m = moss * 0.6;
    o.r = clamp01(mix(val * 1.03, val * 0.82, m));
    o.g = clamp01(mix(val * 0.975, val * 0.9, m));
    o.b = clamp01(mix(val * 0.875, val * 0.65, m));

    o.h = clamp01(0.16 + plate * 0.62 + (fiber - 0.5) * 0.16 + (fine - 0.5) * 0.06 + (broad - 0.5) * 0.08);
    o.rough = clamp01(0.9 + (fiber - 0.5) * 0.06 + moss * 0.06);
    o.metal = 0;
    o.ao = clamp01(0.5 + plate * 0.5 - moss * 0.04);
  },

  // 0.8 m karo: palmiye gövdesi; 10 yaprak izi halkası, lifli yüzey.
  palmBark(u, v, o) {
    const rings = 10;
    const rv = v * rings;
    const ri = Math.floor(rv);
    const fy = rv - ri;
    const bulb = Math.sin(Math.PI * Math.pow(fy, 0.72));
    const groove = 1 - smoothstep(0.0, 0.1, Math.min(fy, 1 - fy));
    const ringId = hash2(ri, 3, 1301);
    const fiber = fbm(u, v, 40, 4, 2, 1310);
    const fine = fbm(u, v, 96, 96, 2, 1320);
    const stain = fbm(u, v, 3, 3, 2, 1330) - 0.5;

    let val = 0.72 + (ringId - 0.5) * 0.13 + bulb * 0.09 + (fiber - 0.5) * 0.1 + (fine - 0.5) * 0.05 + stain * 0.08 - groove * 0.3;
    o.r = clamp01(val * 1.03);
    o.g = clamp01(val * 0.985);
    o.b = clamp01(val * 0.9);

    o.h = clamp01(0.3 + bulb * 0.5 + (fiber - 0.5) * 0.12 + (fine - 0.5) * 0.04 - groove * 0.32);
    o.rough = clamp01(0.9 + (fiber - 0.5) * 0.05);
    o.metal = 0;
    o.ao = clamp01(1 - groove * 0.48 - (1 - bulb) * 0.1);
  },

  // 1.2 m karo: geniş yapraklı ağaç tacı; Worley yaprak kümeleri, damar, koyu boşluklar.
  foliage(u, v, o) {
    const w = worley(u, v, 8, 1401);
    const d = w.d1 * 8;
    const id = w.id;
    const edge = smoothstep(0.68, 0.28, d);
    const dome = 1 - smoothstep(0.0, 0.64, d);
    const fine = fbm(u, v, 64, 64, 2, 1415);

    const wx = w.dx * 8;
    const wy = w.dy * 8;
    const len = Math.sqrt(wx * wx + wy * wy);
    const ang = hash2(Math.floor(id * 997), 5, 1410) * TAU;
    const perp = Math.abs(-wx * Math.sin(ang) + wy * Math.cos(ang));
    const vein = (1 - smoothstep(0.0, 0.055, perp)) * smoothstep(0.04, 0.18, len) * edge;

    let val = 0.5 + edge * 0.26 + dome * 0.09 + (id - 0.5) * 0.16 + (fine - 0.5) * 0.06 + vein * 0.07;
    o.r = clamp01(val * (1.0 + (id - 0.5) * 0.07));
    o.g = clamp01(val * 1.015);
    o.b = clamp01(val * 0.87);

    o.h = clamp01(0.16 + edge * (0.32 + dome * 0.4) + (fine - 0.5) * 0.08 - vein * 0.06);
    o.rough = clamp01(0.66 + (1 - edge) * 0.2 + (fine - 0.5) * 0.06 - vein * 0.06);
    o.metal = 0;
    o.ao = clamp01(0.5 + edge * 0.5);
  },

  // 1.2 m karo: çam ibresi; her hücrede merkezden dışa yayılan iğne tutamı.
  pine(u, v, o) {
    const w = worley(u, v, 6, 1501);
    const wx = w.dx * 6;
    const wy = w.dy * 6;
    const len = Math.sqrt(wx * wx + wy * wy);
    const ang = Math.atan2(wy, wx);
    const rnd = w.id;
    const lanes = 16 + Math.floor(rnd * 12);
    const needles = 0.5 + 0.5 * Math.sin(ang * lanes + rnd * 40 + len * 3.2);
    const needleMask = smoothstep(0.34, 0.64, needles);
    const clump = 1 - smoothstep(0.22, 0.64, len);
    const tuft = needleMask * smoothstep(0.0, 0.13, len) * (0.35 + 0.65 * clump);
    const fine = fbm(u, v, 64, 64, 2, 1510);

    let val = 0.4 + tuft * 0.36 + clump * 0.12 + (fine - 0.5) * 0.06;
    o.r = clamp01(val * 0.98);
    o.g = clamp01(val * 1.02);
    o.b = clamp01(val * 0.88);

    o.h = clamp01(0.18 + tuft * 0.44 + clump * 0.24 + (fine - 0.5) * 0.05);
    o.rough = clamp01(0.84 + (fine - 0.5) * 0.06);
    o.metal = 0;
    o.ao = clamp01(0.42 + tuft * 0.45 + clump * 0.13);
  },

  // 1.2 m karo: palmiye yaprağı; orta damar ve yan yaprakçıklar.
  palm(u, v, o) {
    const ux = u - 0.5;
    const au = Math.abs(ux);
    const rib = 1 - smoothstep(0.012, 0.05, au);
    const leaflet = 0.5 + 0.5 * Math.sin((v * 14 + au * 9 + 0.15) * TAU);
    const leafMask = smoothstep(0.3, 0.62, leaflet) * smoothstep(0.03, 0.12, au);
    const gap = (1 - leafMask) * (1 - rib);
    const fine = fbm(u, v, 48, 48, 2, 1610);
    const broad = fbm(u, v, 6, 14, 2, 1620) - 0.5;

    let val = 0.6 + rib * 0.2 + leafMask * 0.17 + broad * 0.12 + (fine - 0.5) * 0.05 - gap * 0.22;
    o.r = clamp01(val * 1.0);
    o.g = clamp01(val * 1.015);
    o.b = clamp01(val * 0.855);

    o.h = clamp01(0.26 + rib * 0.36 + leafMask * 0.36 + (fine - 0.5) * 0.06 - gap * 0.18);
    o.rough = clamp01(0.72 + gap * 0.16 + (fine - 0.5) * 0.05);
    o.metal = 0;
    o.ao = clamp01(1 - gap * 0.42 - rib * 0.04);
  },

  // 10 m karo: arazi detay dokusu (vertex renkleriyle çarpılır, nötr-açık).
  terrain(u, v, o) {
    const macro = fbm(u, v, 4, 4, 3, 1701);
    const clump = fbm(u, v, 24, 24, 2, 1710);
    const blade = fbm(u, v, 64, 128, 2, 1720);
    const soil = fbm(u, v, 16, 16, 3, 1730);
    const grit = noise2(u * 192, v * 192, 192, 192, 1740);
    const pebble = smoothstep(0.88, 0.97, grit);
    const darkGrit = smoothstep(0.13, 0.04, grit);

    let val = 0.87 + (macro - 0.5) * 0.17 + (clump - 0.5) * 0.14 + (blade - 0.5) * 0.1 + (soil - 0.5) * 0.04 + pebble * 0.08 - darkGrit * 0.08;
    o.r = clamp01(val * (1.0 + (clump - 0.5) * 0.06));
    o.g = clamp01(val);
    o.b = clamp01(val * (0.965 + (macro - 0.5) * 0.05));

    o.h = clamp01(0.4 + (clump - 0.5) * 0.38 + (blade - 0.5) * 0.3 + (macro - 0.5) * 0.16 + pebble * 0.22 - darkGrit * 0.1);
    o.rough = clamp01(0.9 + (clump - 0.5) * 0.1);
    o.metal = 0;
    o.ao = clamp01(0.86 + clump * 0.14 - darkGrit * 0.08);
  },
};

const MATERIAL_DEFS = {
  wood: { size: 512, normalStrength: 6.0, tile: 1.2 },
  plaster: { size: 512, normalStrength: 5.5, tile: 2.0 },
  roof: { size: 512, normalStrength: 9.0, tile: 1.8 },
  metal: { size: 512, normalStrength: 5.0, tile: 1.6 },
  sand: { size: 512, normalStrength: 6.0, tile: 1.0 },
  fabric: { size: 512, normalStrength: 4.0, tile: 0.6 },
  rock: { size: 512, normalStrength: 9.0, tile: 2.4 },
  bark: { size: 512, normalStrength: 8.0, tile: 0.9 },
  palmBark: { size: 512, normalStrength: 7.0, tile: 0.8 },
  foliage: { size: 512, normalStrength: 7.0, tile: 1.2 },
  pine: { size: 512, normalStrength: 6.0, tile: 1.2 },
  palm: { size: 512, normalStrength: 6.0, tile: 1.2 },
  terrain: { size: 512, normalStrength: 3.2, tile: 10.0 },
};

const OUT = { r: 0.5, g: 0.5, b: 0.5, h: 0.5, rough: 0.8, metal: 0, ao: 1 };

// Albedo kalibrasyonu: shader'lar aydınlık ve düşük kontrastlı ham değerler üretir;
// güneş altında pastel görünmemeleri için sırayla parlaklık (gain), kontrast ve
// doygunluk (sat) uygulanır. Dönüşüm sRGB uzayında yapılır.
const GRADE = {
  wood: { gain: 0.68, contrast: 1.3, sat: 1.7 },
  plaster: { gain: 0.72, contrast: 1.35, sat: 1.3 },
  roof: { gain: 0.7, contrast: 1.25, sat: 1.7 },
  metal: { gain: 0.74, contrast: 1.2, sat: 1.2 },
  sand: { gain: 0.76, contrast: 1.25, sat: 1.25 },
  fabric: { gain: 0.74, contrast: 1.3, sat: 1.2 },
  rock: { gain: 0.74, contrast: 1.25, sat: 1.25 },
  bark: { gain: 0.78, contrast: 1.2, sat: 1.3 },
  palmBark: { gain: 0.72, contrast: 1.25, sat: 1.4 },
  foliage: { gain: 0.74, contrast: 1.2, sat: 1.6 },
  pine: { gain: 0.78, contrast: 1.25, sat: 1.5 },
  palm: { gain: 0.72, contrast: 1.25, sat: 1.5 },
  terrain: { gain: 0.82, contrast: 1.18, sat: 1.0 },
};
const GRADED = [0, 0, 0];

function gradeAlbedo(grade, r, g, b, out) {
  r *= grade.gain;
  g *= grade.gain;
  b *= grade.gain;
  r = 0.5 + (r - 0.5) * grade.contrast;
  g = 0.5 + (g - 0.5) * grade.contrast;
  b = 0.5 + (b - 0.5) * grade.contrast;
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  out[0] = clamp01(lum + (r - lum) * grade.sat);
  out[1] = clamp01(lum + (g - lum) * grade.sat);
  out[2] = clamp01(lum + (b - lum) * grade.sat);
}

// Bir malzemenin albedo / normal / ORM bayt dizilerini üretir.
export function generateMaterialData(kind, sizeOverride) {
  const def = MATERIAL_DEFS[kind];
  if (!def) throw new Error(`Bilinmeyen doku türü: ${kind}`);
  const shade = SHADERS[kind];
  const grade = GRADE[kind] || { gain: 1, contrast: 1, sat: 1 };
  const size = sizeOverride || def.size;
  const n = size * size;

  const albedo = new Uint8ClampedArray(n * 4);
  const height = new Float32Array(n);
  const rough = new Float32Array(n);
  const metal = new Float32Array(n);
  const ao = new Float32Array(n);

  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      shade(u, v, OUT);
      gradeAlbedo(grade, OUT.r, OUT.g, OUT.b, GRADED);
      const i = y * size + x;
      const j = i * 4;
      albedo[j] = GRADED[0] * 255;
      albedo[j + 1] = GRADED[1] * 255;
      albedo[j + 2] = GRADED[2] * 255;
      albedo[j + 3] = 255;
      height[i] = OUT.h;
      rough[i] = OUT.rough;
      metal[i] = OUT.metal;
      ao[i] = OUT.ao;
    }
  }

  // Sobel ile yükseklikten teğet uzayı normal haritası (OpenGL +Y).
  // Canvas satır 0 üsttür; flipY nedeniyle v yukarı doğru artar.
  const normal = new Uint8ClampedArray(n * 4);
  const orm = new Uint8ClampedArray(n * 4);
  const strength = def.normalStrength;
  const mask = size - 1;
  for (let y = 0; y < size; y++) {
    const ym = (y - 1) & mask;
    const yp = (y + 1) & mask;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1) & mask;
      const xp = (x + 1) & mask;
      const i = y * size + x;
      const j = i * 4;

      const tl = height[ym * size + xm];
      const tc = height[ym * size + x];
      const tr = height[ym * size + xp];
      const ml = height[y * size + xm];
      const mr = height[y * size + xp];
      const bl = height[yp * size + xm];
      const bc = height[yp * size + x];
      const br = height[yp * size + xp];

      const dx = (tr + 2 * mr + br) - (tl + 2 * ml + bl);
      const dy = (bl + 2 * bc + br) - (tl + 2 * tc + tr);
      // Normal = (-dh/du, -dh/dv, 1). dy, aşağı doğru (azalan v) farkıdır.
      let nx = -dx * strength;
      let ny = dy * strength;
      const inv = 1 / Math.sqrt(nx * nx + ny * ny + 1);
      nx *= inv;
      ny *= inv;
      const nz = inv;
      normal[j] = (nx * 0.5 + 0.5) * 255;
      normal[j + 1] = (ny * 0.5 + 0.5) * 255;
      normal[j + 2] = (nz * 0.5 + 0.5) * 255;
      normal[j + 3] = 255;

      // Gözenek AO'su: komşu ortalama yüksekliğe göre çukur kısımlar.
      const avgH = (tl + tc + tr + ml + mr + bl + bc + br) * 0.125;
      const cavity = clamp01((avgH - height[i]) * 4.0);
      const aoVal = clamp01(ao[i] * (1 - cavity * 0.45));
      orm[j] = aoVal * 255;
      orm[j + 1] = rough[i] * 255;
      orm[j + 2] = metal[i] * 255;
      orm[j + 3] = 255;
    }
  }

  return {
    albedo,
    normal,
    orm,
    size,
    tile: def.tile,
    normalStrength: def.normalStrength,
  };
}

export function generateMaterialSet(sizeOverride) {
  const sets = {};
  for (const kind of Object.keys(MATERIAL_DEFS)) {
    sets[kind] = generateMaterialData(kind, sizeOverride);
  }
  return sets;
}

// Arazi gölgelendiricisinde büyük ölçekli tekrar kırma ve mikro detay için yardımcı dokular.
export function generateUtilityData() {
  const macroSize = 128;
  const macro = new Uint8ClampedArray(macroSize * macroSize * 4);
  for (let y = 0; y < macroSize; y++) {
    const v = (y + 0.5) / macroSize;
    for (let x = 0; x < macroSize; x++) {
      const u = (x + 0.5) / macroSize;
      const j = (y * macroSize + x) * 4;
      macro[j] = clamp01(fbm(u, v, 3, 3, 4, 2101) * 1.25 - 0.125) * 255;
      macro[j + 1] = clamp01(fbm(u, v, 5, 5, 4, 2113) * 1.25 - 0.125) * 255;
      macro[j + 2] = clamp01(fbm(u, v, 8, 8, 3, 2127) * 1.25 - 0.125) * 255;
      macro[j + 3] = 255;
    }
  }

  const detailSize = 256;
  const detail = new Uint8ClampedArray(detailSize * detailSize * 4);
  for (let y = 0; y < detailSize; y++) {
    const v = (y + 0.5) / detailSize;
    for (let x = 0; x < detailSize; x++) {
      const u = (x + 0.5) / detailSize;
      const j = (y * detailSize + x) * 4;
      const tuft = fbm(u, v, 16, 16, 2, 2201);
      const bl = fbm(u, v, 48, 96, 2, 2211);
      const g = noise2(u * 96, v * 96, 96, 96, 2221);
      const val = clamp01(0.5 + (tuft - 0.5) * 0.22 + (bl - 0.5) * 0.2 + (g - 0.5) * 0.14);
      detail[j] = val * 255;
      detail[j + 1] = val * 255;
      detail[j + 2] = val * 255;
      detail[j + 3] = 255;
    }
  }

  return { macro, macroSize, detail, detailSize };
}

export { MATERIAL_DEFS };
