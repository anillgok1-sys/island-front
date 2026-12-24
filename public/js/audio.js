// WebAudio ile önceden sentezlenmiş PCM ses motoru: silah, foley, savaş ortamı, araç ve arayüz.
// Dış CDN yok; tüm örnekler init() sırasında bellekte bir kez üretilir ve onended ile temizlenir.

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createSVF(sr) {
  let ic1 = 0;
  let ic2 = 0;
  let lastFreq = -1;
  let lastQ = -1;
  let k = 0;
  let a1 = 0;
  let a2 = 0;
  let a3 = 0;
  return (x, freq, q, mode) => {
    const f = freq < 30 ? 30 : (freq > sr * 0.42 ? sr * 0.42 : freq);
    const qc = q < 0.35 ? 0.35 : q;
    if (f !== lastFreq || qc !== lastQ) {
      lastFreq = f;
      lastQ = qc;
      const g = Math.tan((Math.PI * f) / sr);
      k = 1 / qc;
      a1 = 1 / (1 + g * (g + k));
      a2 = g * a1;
      a3 = g * a2;
    }
    const v3 = x - ic2;
    const v1 = a1 * ic1 + a2 * v3;
    const v2 = ic2 + a2 * ic1 + a3 * v3;
    ic1 = 2 * v1 - ic1;
    ic2 = 2 * v2 - ic2;
    if (mode === 1) return v1; // bandpass
    if (mode === 2) return x - k * v1 - v2; // highpass
    return v2; // lowpass
  };
}

function addSlapback(buf, sr, taps) {
  const src = new Float32Array(buf);
  const len = buf.length;
  for (let tIdx = 0; tIdx < taps.length; tIdx++) {
    const [delaySec, gain, lpHz] = taps[tIdx];
    const delay = Math.floor(delaySec * sr);
    if (delay <= 0 || delay >= len) continue;
    const svf = createSVF(sr);
    for (let i = delay; i < len; i++) {
      buf[i] += svf(src[i - delay], lpHz, 0.72, 0) * gain;
    }
  }
}

function saturateAndNormalize(buf, drive = 2.0, targetPeak = 0.92) {
  let peak = 0;
  for (let i = 0; i < buf.length; i++) {
    const a = Math.abs(buf[i]);
    if (a > peak) peak = a;
  }
  if (peak < 1e-6) return buf;
  const invPeak = 1 / peak;
  const normDrive = 1 / Math.tanh(drive);
  let outPeak = 0;
  for (let i = 0; i < buf.length; i++) {
    const y = Math.tanh(buf[i] * invPeak * drive) * normDrive;
    buf[i] = y;
    const a = Math.abs(y);
    if (a > outPeak) outPeak = a;
  }
  const scale = outPeak > 1e-6 ? targetPeak / outPeak : 1;
  for (let i = 0; i < buf.length; i++) buf[i] *= scale;
  return buf;
}

function fadeEdges(buf, sr, attackMs = 0.8, releaseMs = 12) {
  const atk = Math.min(buf.length, Math.max(1, Math.floor((attackMs * 0.001) * sr)));
  const rel = Math.min(buf.length, Math.max(1, Math.floor((releaseMs * 0.001) * sr)));
  for (let i = 0; i < atk; i++) buf[i] *= i / atk;
  for (let i = 0; i < rel; i++) buf[buf.length - 1 - i] *= i / rel;
  return buf;
}

function addImpulseClick(buf, sr, startSec, durSec, freq, q, gain, rng) {
  const start = Math.floor(startSec * sr);
  const count = Math.floor(durSec * sr);
  const svf = createSVF(sr);
  for (let j = 0; j < count && start + j < buf.length; j++) {
    const t = j / sr;
    const env = Math.min(1, t / 0.0012) * Math.exp(-t / (durSec * 0.28));
    const n = rng() * 2 - 1;
    const tone = Math.sin(2 * Math.PI * freq * t);
    buf[start + j] += (svf(n, freq, q, 1) * 0.82 + tone * 0.28) * env * gain;
  }
}

function synthPistol(sr) {
  const len = Math.floor(0.46 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0x19a311);
  const crackF = createSVF(sr);
  const barkF = createSVF(sr);
  let phase = 0;
  let phase2 = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const n = rng() * 2 - 1;
    // Keskin 9mm süpersonik çatlama + kısa barut havlaması + alt gövde darbesi.
    const crackEnv = Math.min(1, t / 0.0005) * Math.exp(-t / 0.011);
    const crack = crackF(n, 2900 - 1700 * Math.min(1, t / 0.018), 0.75, 1) * crackEnv * 1.45;
    const barkEnv = Math.exp(-t / 0.036);
    const bark = barkF(n, 640 * Math.exp(-t * 14) + 180, 0.85, 0) * barkEnv * 1.05;
    const f = 195 * Math.exp(-t * 28) + 56;
    phase += (2 * Math.PI * f) / sr;
    phase2 += (2 * Math.PI * f * 1.97) / sr;
    const body = (Math.sin(phase) * 0.78 + Math.sin(phase2) * 0.22) * Math.exp(-t / 0.038) * 0.88;
    buf[i] = crack + bark + body;
  }
  // Metal sürgü sesi (slide snap).
  addImpulseClick(buf, sr, 0.028, 0.032, 3100, 3.2, 0.26, rng);
  addImpulseClick(buf, sr, 0.056, 0.028, 4200, 3.8, 0.20, rng);
  // Açık arazi sekme/yansıma kuyruğu.
  addSlapback(buf, sr, [
    [0.058, 0.19, 1450],
    [0.138, 0.12, 920],
    [0.245, 0.065, 560],
  ]);
  return fadeEdges(saturateAndNormalize(buf, 2.2, 0.92), sr, 0.4, 22);
}

function synthShotgun(sr) {
  const len = Math.floor(0.95 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0x12ba55);
  const crackF = createSVF(sr);
  const blastF = createSVF(sr);
  const tailF = createSVF(sr);
  let subP = 0;
  let midP = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const n = rng() * 2 - 1;
    // Geniş namlu süpersonik patlama + göğüs sarsan sub-bass + kaba barut gümbürtüsü.
    const crackEnv = Math.min(1, t / 0.0007) * Math.exp(-t / 0.022);
    const crack = crackF(n, 2200 * Math.exp(-t * 20) + 420, 0.65, 2) * crackEnv * 1.35;
    const blastEnv = Math.min(1, t / 0.0018) * Math.exp(-t / 0.105);
    const blast = blastF(n, 1550 * Math.exp(-t * 8.5) + 210, 0.72, 0) * blastEnv * 1.65;
    const tailEnv = Math.exp(-t / 0.23);
    const tail = tailF(n, 480 * Math.exp(-t * 3.2) + 120, 0.75, 0) * tailEnv * 0.42;

    const subF = 110 * Math.exp(-t * 14) + 31;
    subP += (2 * Math.PI * subF) / sr;
    const midF = 230 * Math.exp(-t * 22) + 54;
    midP += (2 * Math.PI * midF) / sr;
    const thump = Math.sin(subP) * Math.exp(-t / 0.13) * 1.35 + Math.sin(midP) * Math.exp(-t / 0.068) * 0.72;
    buf[i] = crack + blast + tail + thump;
  }
  // Kanyon ve ada vadisi yankısı.
  addSlapback(buf, sr, [
    [0.092, 0.28, 1080],
    [0.215, 0.19, 700],
    [0.375, 0.11, 470],
    [0.565, 0.06, 330],
  ]);
  return fadeEdges(saturateAndNormalize(buf, 2.65, 0.94), sr, 0.5, 45);
}

function synthShotgunPump(sr) {
  const len = Math.floor(0.36 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0x501190);
  // 1. darbe: geri çekme (chk-)
  addImpulseClick(buf, sr, 0.004, 0.055, 1950, 2.6, 0.58, rng);
  addImpulseClick(buf, sr, 0.018, 0.062, 1180, 2.0, 0.42, rng);
  addImpulseClick(buf, sr, 0.052, 0.025, 3400, 4.2, 0.24, rng);
  // 2. darbe: ileri kilitleme (-chk!)
  addImpulseClick(buf, sr, 0.155, 0.048, 2650, 3.0, 0.68, rng);
  addImpulseClick(buf, sr, 0.172, 0.052, 960, 2.1, 0.55, rng);
  addImpulseClick(buf, sr, 0.196, 0.036, 4400, 5.2, 0.22, rng);
  return fadeEdges(saturateAndNormalize(buf, 1.55, 0.72), sr, 1.0, 18);
}

function synthSniper(sr) {
  const len = Math.floor(1.48 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0x705419);
  const crackF = createSVF(sr);
  const roarF = createSVF(sr);
  const subFlt = createSVF(sr);
  let subP = 0;
  let bodyP = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const n = rng() * 2 - 1;
    // Kamçı gibi yüksek kalibre süpersonik şok çatlağı + dağ yankılı gürleme.
    const crackEnv = Math.min(1, t / 0.0004) * Math.exp(-t / 0.016);
    const crack = crackF(n, 4200 * Math.exp(-t * 36) + 760, 0.72, 2) * crackEnv * 1.95;
    const roarEnv = Math.min(1, t / 0.0014) * Math.exp(-t / 0.092);
    const roar = roarF(n, 1600 * Math.exp(-t * 7.2) + 210, 0.7, 0) * roarEnv * 1.55;
    const rollEnv = Math.exp(-t / 0.36);
    const roll = subFlt(n, 380 * Math.exp(-t * 2.1) + 95, 0.8, 0) * rollEnv * 0.44;

    const sf = 158 * Math.exp(-t * 15) + 33;
    subP += (2 * Math.PI * sf) / sr;
    const bf = 290 * Math.exp(-t * 24) + 64;
    bodyP += (2 * Math.PI * bf) / sr;
    const body = Math.sin(subP) * Math.exp(-t / 0.145) * 1.28 + Math.sin(bodyP) * Math.exp(-t / 0.065) * 0.75;
    buf[i] = crack + roar + roll + body;
  }
  // Dağ kanyonu yuvarlanan eko kuyruğu.
  addSlapback(buf, sr, [
    [0.115, 0.32, 1280],
    [0.255, 0.25, 860],
    [0.435, 0.18, 600],
    [0.645, 0.125, 420],
    [0.915, 0.08, 290],
  ]);
  return fadeEdges(saturateAndNormalize(buf, 2.75, 0.95), sr, 0.35, 85);
}

function synthSniperBolt(sr) {
  const len = Math.floor(0.52 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0xb01712);
  // 1) Kilit açma
  addImpulseClick(buf, sr, 0.005, 0.028, 3400, 4.0, 0.46, rng);
  // 2) Sürgü geri çekme + pirinç kovan tınısı
  addImpulseClick(buf, sr, 0.082, 0.068, 2300, 2.9, 0.56, rng);
  addImpulseClick(buf, sr, 0.118, 0.045, 5100, 8.5, 0.20, rng);
  // 3) Sürgü ileri sürme
  addImpulseClick(buf, sr, 0.255, 0.064, 2100, 2.7, 0.50, rng);
  // 4) Ağır kilit oturma sesi
  addImpulseClick(buf, sr, 0.365, 0.042, 1650, 3.3, 0.72, rng);
  addImpulseClick(buf, sr, 0.372, 0.026, 3900, 4.5, 0.35, rng);
  return fadeEdges(saturateAndNormalize(buf, 1.5, 0.68), sr, 0.8, 20);
}

function synthLmg(sr) {
  const len = Math.floor(0.34 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0x6060a1);
  const crackF = createSVF(sr);
  const barkF = createSVF(sr);
  let p = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const n = rng() * 2 - 1;
    // Hızlı ateşlemede çamurlaşmayan sıkı, tok ağır makineli havlaması.
    const crackEnv = Math.min(1, t / 0.0005) * Math.exp(-t / 0.011);
    const crack = crackF(n, 2350 - 1200 * Math.min(1, t / 0.018), 0.78, 1) * crackEnv * 1.38;
    const barkEnv = Math.exp(-t / 0.032);
    const bark = barkF(n, 720 * Math.exp(-t * 15) + 170, 0.82, 0) * barkEnv * 1.25;
    const f = 152 * Math.exp(-t * 32) + 46;
    p += (2 * Math.PI * f) / sr;
    const punch = Math.sin(p) * Math.exp(-t / 0.034) * 1.05;
    buf[i] = crack + bark + punch;
  }
  // Çelik mekanizma takırtısı.
  addImpulseClick(buf, sr, 0.019, 0.026, 2150, 3.1, 0.30, rng);
  addImpulseClick(buf, sr, 0.044, 0.022, 1180, 2.5, 0.24, rng);
  addSlapback(buf, sr, [
    [0.068, 0.16, 1020],
    [0.155, 0.08, 620],
  ]);
  return fadeEdges(saturateAndNormalize(buf, 2.25, 0.88), sr, 0.4, 22);
}

function synthKnife(sr) {
  const len = Math.floor(0.24 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0x4a1f33);
  const whooshF = createSVF(sr);
  const glintF = createSVF(sr);
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const u = t / 0.24;
    const n = rng() * 2 - 1;
    const env = Math.sin(Math.pow(u, 0.65) * Math.PI);
    const freq = 480 + 2550 * Math.sin(u * Math.PI);
    const whoosh = whooshF(n, freq, 1.85, 1) * env * 0.92;
    const gEnv = t > 0.025 ? Math.exp(-(t - 0.025) / 0.048) : 0;
    const steel = (Math.sin(2 * Math.PI * 4680 * t) * 0.45 + Math.sin(2 * Math.PI * 6120 * t) * 0.25 + glintF(n, 5200, 6.0, 1) * 0.3) * gEnv * 0.22;
    buf[i] = whoosh + steel;
  }
  return fadeEdges(saturateAndNormalize(buf, 1.35, 0.72), sr, 2.0, 14);
}

function synthFleshHit(sr) {
  const len = Math.floor(0.19 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0xf1e544);
  const wetF = createSVF(sr);
  const snapF = createSVF(sr);
  let p = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const n = rng() * 2 - 1;
    // Ağır ıslak et darbesi + küçük mikro-onay çıtı.
    const wetEnv = Math.min(1, t / 0.0025) * Math.exp(-t / 0.042);
    const wet = wetF(n, 820 * Math.exp(-t * 22) + 125, 0.95, 0) * wetEnv * 1.4;
    const f = 148 * Math.exp(-t * 24) + 46;
    p += (2 * Math.PI * f) / sr;
    const thud = Math.sin(p) * Math.exp(-t / 0.052) * 1.15;
    const tickEnv = Math.min(1, t / 0.0008) * Math.exp(-t / 0.011);
    const tick = (snapF(n, 1650, 2.2, 1) * 0.65 + Math.sin(2 * Math.PI * 1340 * t) * 0.35) * tickEnv * 0.55;
    buf[i] = wet + thud + tick;
  }
  return fadeEdges(saturateAndNormalize(buf, 1.85, 0.88), sr, 0.8, 12);
}

function synthHeadshot(sr) {
  const len = Math.floor(0.29 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0x4ead55);
  const crackF = createSVF(sr);
  const wetF = createSVF(sr);
  let p = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const n = rng() * 2 - 1;
    // Miğfer metal ÇAT sesi + keskin yüksek tını + alt et darbesi.
    const cEnv = Math.min(1, t / 0.0006) * Math.exp(-t / 0.018);
    const crack = crackF(n, 3200, 1.2, 1) * cEnv * 1.55;
    const pingEnv = Math.min(1, t / 0.001) * Math.exp(-t / 0.095);
    const ping = (
      Math.sin(2 * Math.PI * 1880 * t) * 0.52
      + Math.sin(2 * Math.PI * 2740 * t) * 0.42
      + Math.sin(2 * Math.PI * 3890 * t) * 0.24
    ) * pingEnv * 0.72;
    const wet = wetF(n, 740 * Math.exp(-t * 18) + 120, 0.9, 0) * Math.exp(-t / 0.045) * 0.95;
    const f = 165 * Math.exp(-t * 24) + 42;
    p += (2 * Math.PI * f) / sr;
    const thud = Math.sin(p) * Math.exp(-t / 0.062) * 1.05;
    buf[i] = crack + ping + wet + thud;
  }
  return fadeEdges(saturateAndNormalize(buf, 1.9, 0.92), sr, 0.5, 18);
}

function synthKill(sr) {
  const len = Math.floor(0.68 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0xd3a744);
  const splatF = createSVF(sr);
  const brassF = createSVF(sr);
  let p = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const n = rng() * 2 - 1;
    // Ağır Redcoats tarzı ölüm darbesi / sıçrama + asil askeri bakır beşli onayı.
    const sEnv = Math.min(1, t / 0.0025) * Math.exp(-t / 0.095);
    const splat = splatF(n, 980 * Math.exp(-t * 11) + 110, 0.85, 0) * sEnv * 1.35;
    const f = 122 * Math.exp(-t * 16) + 30;
    p += (2 * Math.PI * f) / sr;
    const sub = Math.sin(p) * Math.exp(-t / 0.14) * 1.28;

    let brass = 0;
    if (t > 0.03) {
      const bt = t - 0.03;
      const bEnv = Math.min(1, bt / 0.032) * Math.exp(-bt / 0.24);
      b1 += (2 * Math.PI * 293.66) / sr; // D4
      b2 += (2 * Math.PI * 440.0) / sr;  // A4
      b3 += (2 * Math.PI * 587.33) / sr; // D5
      const raw = (Math.sin(b1) + 0.35 * Math.sin(2 * b1) + 0.15 * Math.sin(3 * b1)) * 0.42
        + (Math.sin(b2) + 0.32 * Math.sin(2 * b2)) * 0.32
        + (Math.sin(b3) + 0.22 * Math.sin(2 * b3)) * 0.20;
      brass = brassF(raw, 650 + 1350 * Math.exp(-bt * 4.5), 0.78, 0) * bEnv * 0.56;
    }
    buf[i] = splat + sub + brass;
  }
  addSlapback(buf, sr, [[0.14, 0.15, 780]]);
  return fadeEdges(saturateAndNormalize(buf, 1.85, 0.90), sr, 0.8, 42);
}

function synthHurt(sr) {
  const len = Math.floor(0.26 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0x101700);
  const f1 = createSVF(sr);
  const f2 = createSVF(sr);
  let gp = 0;
  let tp = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const n = rng() * 2 - 1;
    // Göğüs darbesi + nefesli vokal formant homurtu.
    const tf = 115 * Math.exp(-t * 20) + 39;
    tp += (2 * Math.PI * tf) / sr;
    const thump = Math.sin(tp) * Math.exp(-t / 0.068) * 1.1;

    const vEnv = Math.min(1, t / 0.014) * Math.exp(-t / 0.092);
    const gf = 132 - 36 * Math.min(1, t / 0.18);
    gp += (2 * Math.PI * gf) / sr;
    const glottal = ((((gp / (2 * Math.PI)) % 1) * 2 - 1) * 0.55) + n * 0.52;
    const formant = (f1(glottal, 540 - 190 * (t / 0.26), 2.8, 1) * 0.78
      + f2(glottal, 1140 - 340 * (t / 0.26), 3.4, 1) * 0.42) * vEnv;
    buf[i] = thump + formant * 1.15;
  }
  return fadeEdges(saturateAndNormalize(buf, 1.75, 0.86), sr, 1.5, 22);
}

function synthDeath(sr) {
  const len = Math.floor(0.62 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0xd00d11);
  const f1 = createSVF(sr);
  const f2 = createSVF(sr);
  const dropF = createSVF(sr);
  let gp = 0;
  let tp = 0;
  let dp = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const n = rng() * 2 - 1;
    const tf = 98 * Math.exp(-t * 14) + 30;
    tp += (2 * Math.PI * tf) / sr;
    const hit = Math.sin(tp) * Math.exp(-t / 0.12) * 1.15;

    const vEnv = Math.min(1, t / 0.018) * Math.exp(-t / 0.19);
    const gf = 114 - 50 * Math.min(1, t / 0.36);
    gp += (2 * Math.PI * gf) / sr;
    const glottal = ((((gp / (2 * Math.PI)) % 1) * 2 - 1) * 0.46) + n * 0.62;
    const grunt = (f1(glottal, 460 - 210 * Math.min(1, t / 0.38), 2.6, 1) * 0.78
      + f2(glottal, 980 - 390 * Math.min(1, t / 0.38), 3.0, 1) * 0.34) * vEnv;

    let bodyDrop = 0;
    if (t > 0.19) {
      const dt = t - 0.19;
      dp += (2 * Math.PI * (76 * Math.exp(-dt * 16) + 28)) / sr;
      bodyDrop = Math.sin(dp) * Math.exp(-dt / 0.095) * 0.92
        + dropF(n, 420 * Math.exp(-dt * 9) + 95, 0.75, 0) * Math.exp(-dt / 0.11) * 0.52;
    }
    buf[i] = hit + grunt + bodyDrop;
  }
  return fadeEdges(saturateAndNormalize(buf, 1.9, 0.90), sr, 1.2, 36);
}

function synthFlyby(sr) {
  const len = Math.floor(0.26 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0xf11b11);
  const crackF = createSVF(sr);
  const whizzF = createSVF(sr);
  let wp = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const u = t / 0.26;
    const n = rng() * 2 - 1;
    // Başlangıçta keskin süpersonik kırbaç çatlağı + aşağı Doppler vızıltısı.
    const cEnv = Math.min(1, t / 0.0005) * Math.exp(-t / 0.011);
    const crack = crackF(n, 3600, 0.9, 2) * cEnv * 1.4;
    const wEnv = Math.sin(Math.pow(u, 0.55) * Math.PI);
    const wFreq = 4400 * Math.pow(0.08, u);
    const whizz = whizzF(n, wFreq, 3.6, 1) * wEnv * 1.15;
    wp += (2 * Math.PI * (2050 * Math.pow(0.18, u))) / sr;
    const whistle = Math.sin(wp) * Math.pow(wEnv, 1.3) * 0.22;
    buf[i] = crack + whizz + whistle;
  }
  return fadeEdges(saturateAndNormalize(buf, 1.65, 0.85), sr, 0.6, 14);
}

function synthGroundImpact(sr) {
  const len = Math.floor(0.24 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0x910099);
  const snapF = createSVF(sr);
  const dirtF = createSVF(sr);
  let thP = 0;
  let rcP = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const n = rng() * 2 - 1;
    const snap = snapF(n, 2100 * Math.exp(-t * 28) + 420, 1.4, 1) * Math.exp(-t / 0.016) * 1.1;
    const dirt = dirtF(n, 680 * Math.exp(-t * 10) + 160, 0.8, 0) * Math.exp(-t / 0.068) * 0.72;
    thP += (2 * Math.PI * (145 * Math.exp(-t * 24) + 52)) / sr;
    const thud = Math.sin(thP) * Math.exp(-t / 0.042) * 0.62;
    rcP += (2 * Math.PI * (2850 * Math.exp(-t * 9.5) + 980)) / sr;
    const zing = t > 0.008 ? Math.sin(rcP) * Math.exp(-(t - 0.008) / 0.055) * 0.16 : 0;
    buf[i] = snap + dirt + thud + zing;
  }
  // Ufak çakıl döküntüsü.
  addImpulseClick(buf, sr, 0.058, 0.02, 2400, 2.2, 0.18, rng);
  addImpulseClick(buf, sr, 0.095, 0.018, 1950, 2.0, 0.14, rng);
  return fadeEdges(saturateAndNormalize(buf, 1.75, 0.82), sr, 0.5, 16);
}

function addBrassVoice(buf, sr, startSec, durSec, freq, amp, lpMax = 2100, vibRate = 4.6) {
  const start = Math.floor(startSec * sr);
  const count = Math.floor(durSec * sr);
  const flt = createSVF(sr);
  let p1 = 0;
  let p2 = 0;
  for (let j = 0; j < count && start + j < buf.length; j++) {
    const t = j / sr;
    const u = j / count;
    const vib = 1 + Math.sin(2 * Math.PI * vibRate * t) * 0.004 * Math.min(1, t / 0.18);
    const f = freq * vib;
    p1 += (2 * Math.PI * f) / sr;
    p2 += (2 * Math.PI * f * 1.004) / sr;
    // Yumuşak korno/borazan harmonikleri (kaba kare/testere değil).
    const h1 = (Math.sin(p1) + 0.52 * Math.sin(2 * p1) + 0.30 * Math.sin(3 * p1) + 0.16 * Math.sin(4 * p1)) * 0.54;
    const h2 = (Math.sin(p2) + 0.44 * Math.sin(2 * p2) + 0.24 * Math.sin(3 * p2)) * 0.46;
    const env = Math.min(1, t / 0.048) * (u > 0.72 ? (1 - u) / 0.28 : 1);
    const cutoff = 420 + (lpMax - 420) * Math.min(1, t / 0.09) * (0.45 + 0.55 * env);
    buf[start + j] += flt(h1 + h2, cutoff, 0.82, 0) * env * amp;
  }
}

function synthCaptureGood(sr) {
  const len = Math.floor(1.85 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0xca9701);
  // Askeri trampet rulosu (snare drum roll) -> vurgulanan vuruş.
  const hits = [0.0, 0.06, 0.115, 0.165, 0.21, 0.25, 0.288, 0.324, 0.358, 0.39, 0.422, 0.452];
  for (let i = 0; i < hits.length; i++) {
    const g = 0.12 + (i / hits.length) * 0.22;
    addImpulseClick(buf, sr, hits[i], 0.045, 2200, 1.35, g, rng);
    addImpulseClick(buf, sr, hits[i], 0.032, 220, 1.8, g * 0.65, rng);
  }
  addImpulseClick(buf, sr, 0.48, 0.09, 1850, 1.1, 0.46, rng);
  addImpulseClick(buf, sr, 0.48, 0.09, 180, 1.5, 0.55, rng);

  // Coşkulu Redcoats tarzı bakır boru/savaş kornosu motif (D4 -> F#4 -> A4 -> D5).
  addBrassVoice(buf, sr, 0.18, 0.30, 293.66, 0.34, 1750);
  addBrassVoice(buf, sr, 0.34, 0.26, 369.99, 0.32, 1850);
  addBrassVoice(buf, sr, 0.48, 0.42, 440.00, 0.38, 2150);
  addBrassVoice(buf, sr, 0.68, 0.92, 587.33, 0.42, 2350);
  addBrassVoice(buf, sr, 0.68, 0.92, 293.66, 0.30, 1300);
  addBrassVoice(buf, sr, 0.68, 0.92, 440.00, 0.24, 1650);

  addSlapback(buf, sr, [
    [0.145, 0.22, 1150],
    [0.32, 0.13, 760],
  ]);
  return fadeEdges(saturateAndNormalize(buf, 1.55, 0.84), sr, 3.0, 90);
}

function synthCaptureLost(sr) {
  const len = Math.floor(1.45 * sr);
  const buf = new Float32Array(len);
  // Ağır, hüzünlü pes savaş kornosu (A2 -> F2).
  addBrassVoice(buf, sr, 0.02, 0.58, 110.0, 0.55, 760, 3.8);
  addBrassVoice(buf, sr, 0.44, 0.86, 87.31, 0.60, 620, 3.4);
  addBrassVoice(buf, sr, 0.44, 0.86, 130.81, 0.28, 720, 3.4);
  addSlapback(buf, sr, [
    [0.19, 0.24, 620],
    [0.42, 0.14, 420],
  ]);
  return fadeEdges(saturateAndNormalize(buf, 1.5, 0.78), sr, 6.0, 100);
}

function synthDistantCannon(sr) {
  const len = Math.floor(2.6 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0xca0022);
  const f1 = createSVF(sr);
  const f2 = createSVF(sr);
  let p = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const n = rng() * 2 - 1;
    const atk = Math.min(1, t / 0.045);
    const body = Math.exp(-t / 0.48) * atk;
    const rumble = f1(n, 240 * Math.exp(-t * 1.1) + 75, 0.72, 0) * body * 1.25;
    p += (2 * Math.PI * (64 * Math.exp(-t * 3.8) + 34)) / sr;
    const boom = Math.sin(p) * Math.exp(-t / 0.26) * atk * 0.65;
    const air = f2(n, 160, 0.7, 0) * Math.exp(-t / 0.95) * atk * 0.35;
    buf[i] = rumble + boom + air;
  }
  addSlapback(buf, sr, [
    [0.42, 0.32, 260],
    [0.88, 0.21, 190],
  ]);
  return fadeEdges(saturateAndNormalize(buf, 1.6, 0.75), sr, 24, 220);
}

function synthDistantRifle(sr) {
  const len = Math.floor(1.15 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0x1f1e33);
  const popF = createSVF(sr);
  const echoF = createSVF(sr);
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const n = rng() * 2 - 1;
    const p1 = popF(n, 480 * Math.exp(-t * 5.0) + 140, 0.85, 0) * Math.min(1, t / 0.008) * Math.exp(-t / 0.075);
    const p2 = t > 0.14 ? echoF(n, 360 * Math.exp(-(t - 0.14) * 3.5) + 120, 0.75, 0) * Math.exp(-(t - 0.14) / 0.18) * 0.45 : 0;
    buf[i] = p1 + p2;
  }
  addSlapback(buf, sr, [
    [0.24, 0.28, 360],
    [0.52, 0.16, 260],
  ]);
  return fadeEdges(saturateAndNormalize(buf, 1.5, 0.65), sr, 6, 90);
}

function synthReloadClick(sr, high = false) {
  const len = Math.floor(0.14 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(high ? 0x1e10ad : 0x1e1000);
  if (!high) {
    addImpulseClick(buf, sr, 0.002, 0.036, 1750, 3.0, 0.55, rng);
    addImpulseClick(buf, sr, 0.048, 0.042, 920, 2.4, 0.42, rng);
  } else {
    addImpulseClick(buf, sr, 0.002, 0.034, 1450, 2.8, 0.60, rng);
    addImpulseClick(buf, sr, 0.068, 0.045, 2850, 3.6, 0.72, rng);
    addImpulseClick(buf, sr, 0.074, 0.028, 4200, 4.2, 0.34, rng);
  }
  return fadeEdges(saturateAndNormalize(buf, 1.4, 0.62), sr, 0.8, 12);
}

function synthFootstep(sr, surface) {
  const len = Math.floor((surface === 'water' ? 0.19 : 0.10) * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(surface === 'water' ? 0x57a7e1 : surface === 'sand' ? 0x5a0d00 : 0x67a555);
  const f = createSVF(sr);
  let p = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const n = rng() * 2 - 1;
    if (surface === 'water') {
      buf[i] = f(n, 680 + 420 * Math.exp(-t * 14), 1.4, 1) * Math.min(1, t / 0.01) * Math.exp(-t / 0.065);
    } else if (surface === 'sand') {
      buf[i] = f(n, 1050, 1.15, 1) * Math.min(1, t / 0.008) * Math.exp(-t / 0.032);
    } else {
      p += (2 * Math.PI * (92 * Math.exp(-t * 28) + 42)) / sr;
      buf[i] = f(n, 460, 1.3, 0) * Math.min(1, t / 0.005) * Math.exp(-t / 0.028) + Math.sin(p) * Math.exp(-t / 0.026) * 0.45;
    }
  }
  return fadeEdges(saturateAndNormalize(buf, 1.35, 0.52), sr, 1.0, 10);
}

function synthSplash(sr) {
  const len = Math.floor(0.42 * sr);
  const buf = new Float32Array(len);
  const rng = makeRng(0x591a54);
  const f = createSVF(sr);
  let p = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const n = rng() * 2 - 1;
    p += (2 * Math.PI * (240 * Math.exp(-t * 10) + 75)) / sr;
    const plop = Math.sin(p) * Math.exp(-t / 0.11) * 0.45;
    const spray = f(n, 1180 * Math.exp(-t * 3.8) + 320, 0.9, 1) * Math.min(1, t / 0.015) * Math.exp(-t / 0.15) * 1.1;
    buf[i] = plop + spray;
  }
  return fadeEdges(saturateAndNormalize(buf, 1.4, 0.72), sr, 2.0, 28);
}

export class AudioSystem {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.compressor = null;
    this.noise = null;
    this.buffers = Object.create(null);
    this.muted = true;
    this.volume = 0;
    this.engine = null;
    this.ambientStarted = false;
    this.nextGull = 0;
    this.nextDistantBattle = 0;
    this.lastRemoteShotAt = 0;
    this.lastFlybyAt = 0;
    this.lastImpactAt = 0;
    this.lastHurtAt = 0;
    this.lastHitAt = 0;
    this.lastKillAt = 0;
    this.activeVoices = 0;
    this.maxVoices = 28;
  }

  init() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume();
      return;
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    this.ctx = new Ctx();
    this.master = this.ctx.createGain();
    this.master.gain.value = this.muted ? 0 : this.volume;

    // Master limiter: yakın çatışmalarda çoklu silah/patlama üst üste binince dijital kırpmayı önler.
    if (typeof this.ctx.createDynamicsCompressor === 'function') {
      const comp = this.ctx.createDynamicsCompressor();
      comp.threshold.value = -8;
      comp.knee.value = 10;
      comp.ratio.value = 8;
      comp.attack.value = 0.002;
      comp.release.value = 0.09;
      this.master.connect(comp);
      comp.connect(this.ctx.destination);
      this.compressor = comp;
    } else {
      this.master.connect(this.ctx.destination);
    }

    const sr = this.ctx.sampleRate;
    const noiseLen = sr * 2;
    const noiseBuf = this.ctx.createBuffer(1, noiseLen, sr);
    const data = noiseBuf.getChannelData(0);
    for (let i = 0; i < noiseLen; i++) data[i] = Math.random() * 2 - 1;
    this.noise = noiseBuf;

    this.prerenderBuffers(sr);
    this.startAmbient();
  }

  toAudioBuffer(samples, sr) {
    const ab = this.ctx.createBuffer(1, samples.length, sr);
    ab.getChannelData(0).set(samples);
    return ab;
  }

  prerenderBuffers(sr) {
    this.buffers.pistol = this.toAudioBuffer(synthPistol(sr), sr);
    this.buffers.shotgun = this.toAudioBuffer(synthShotgun(sr), sr);
    this.buffers.shotgunPump = this.toAudioBuffer(synthShotgunPump(sr), sr);
    this.buffers.sniper = this.toAudioBuffer(synthSniper(sr), sr);
    this.buffers.sniperBolt = this.toAudioBuffer(synthSniperBolt(sr), sr);
    this.buffers.lmg = this.toAudioBuffer(synthLmg(sr), sr);
    this.buffers.knife = this.toAudioBuffer(synthKnife(sr), sr);
    this.buffers.fleshHit = this.toAudioBuffer(synthFleshHit(sr), sr);
    this.buffers.headshot = this.toAudioBuffer(synthHeadshot(sr), sr);
    this.buffers.kill = this.toAudioBuffer(synthKill(sr), sr);
    this.buffers.hurt = this.toAudioBuffer(synthHurt(sr), sr);
    this.buffers.death = this.toAudioBuffer(synthDeath(sr), sr);
    this.buffers.flyby = this.toAudioBuffer(synthFlyby(sr), sr);
    this.buffers.groundImpact = this.toAudioBuffer(synthGroundImpact(sr), sr);
    this.buffers.captureGood = this.toAudioBuffer(synthCaptureGood(sr), sr);
    this.buffers.captureLost = this.toAudioBuffer(synthCaptureLost(sr), sr);
    this.buffers.distantCannon = this.toAudioBuffer(synthDistantCannon(sr), sr);
    this.buffers.distantRifle = this.toAudioBuffer(synthDistantRifle(sr), sr);
    this.buffers.reloadStart = this.toAudioBuffer(synthReloadClick(sr, false), sr);
    this.buffers.reloadDone = this.toAudioBuffer(synthReloadClick(sr, true), sr);
    this.buffers.stepGrass = this.toAudioBuffer(synthFootstep(sr, 'grass'), sr);
    this.buffers.stepSand = this.toAudioBuffer(synthFootstep(sr, 'sand'), sr);
    this.buffers.stepWater = this.toAudioBuffer(synthFootstep(sr, 'water'), sr);
    this.buffers.splash = this.toAudioBuffer(synthSplash(sr), sr);
  }

  setVolume(vol) {
    this.volume = Math.max(0, Math.min(1, Number(vol) || 0));
    if (this.master && !this.muted) {
      this.master.gain.value = this.volume;
    }
  }

  setMuted(muted) {
    this.muted = !!muted;
    if (this.master) this.master.gain.value = this.muted ? 0 : this.volume;
  }

  toggleMute() {
    this.setMuted(!this.muted);
    return this.muted;
  }

  playBuffer(name, gainValue = 1, rateMin = 0.95, rateMax = 1.05, when = 0, lowpassHz = 0, ignoreCap = false) {
    if (!this.ctx || this.muted) return;
    const buf = this.buffers[name];
    if (!buf) return;
    if (!ignoreCap && this.activeVoices >= this.maxVoices) return;

    const t = this.ctx.currentTime + when;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const rate = rateMin === rateMax ? rateMin : (rateMin + Math.random() * (rateMax - rateMin));
    src.playbackRate.value = rate;

    const gain = this.ctx.createGain();
    const gVar = rateMin === rateMax ? 1 : (0.94 + Math.random() * 0.12);
    gain.gain.value = Math.max(0.0001, gainValue * gVar);

    let filter = null;
    if (lowpassHz > 0) {
      filter = this.ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = Math.max(120, Math.min(18000, lowpassHz));
      filter.Q.value = 0.65;
      src.connect(filter);
      filter.connect(gain);
    } else {
      src.connect(gain);
    }
    gain.connect(this.master);

    this.activeVoices++;
    let cleaned = false;
    src.onended = () => {
      if (cleaned) return;
      cleaned = true;
      this.activeVoices = Math.max(0, this.activeVoices - 1);
      try {
        src.disconnect();
        if (filter) filter.disconnect();
        gain.disconnect();
      } catch { /* yoksay */ }
    };
    src.start(t);
  }

  noiseBurst(duration, gainValue, filterType, freq, q = 1, when = 0) {
    if (!this.ctx || this.muted || this.activeVoices >= this.maxVoices) return;
    const t = this.ctx.currentTime + when;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const filter = this.ctx.createBiquadFilter();
    filter.type = filterType;
    filter.frequency.setValueAtTime(freq, t);
    filter.frequency.exponentialRampToValueAtTime(Math.max(80, freq * 0.25), t + duration);
    filter.Q.value = q;
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(gainValue, t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);
    src.connect(filter).connect(gain).connect(this.master);
    this.activeVoices++;
    src.onended = () => {
      this.activeVoices = Math.max(0, this.activeVoices - 1);
      try {
        src.disconnect();
        filter.disconnect();
        gain.disconnect();
      } catch { /* yoksay */ }
    };
    src.start(t);
    src.stop(t + duration + 0.02);
  }

  noiseSweep(duration, gainValue, filterType, startFreq, endFreq, q = 1, when = 0, attack = 0.008) {
    if (!this.ctx || this.muted || this.activeVoices >= this.maxVoices) return;
    const t = this.ctx.currentTime + when;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const filter = this.ctx.createBiquadFilter();
    filter.type = filterType;
    filter.frequency.setValueAtTime(Math.max(60, startFreq), t);
    filter.frequency.exponentialRampToValueAtTime(Math.max(60, endFreq), t + duration);
    filter.Q.value = q;
    const gain = this.ctx.createGain();
    const atk = Math.min(attack, duration * 0.4);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.linearRampToValueAtTime(Math.max(0.0002, gainValue), t + atk);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);
    src.connect(filter).connect(gain).connect(this.master);
    this.activeVoices++;
    src.onended = () => {
      this.activeVoices = Math.max(0, this.activeVoices - 1);
      try {
        src.disconnect();
        filter.disconnect();
        gain.disconnect();
      } catch { /* yoksay */ }
    };
    src.start(t);
    src.stop(t + duration + 0.025);
  }

  tone(freq, duration, gainValue, type = 'sine', slideTo = null, when = 0) {
    if (!this.ctx || this.muted || this.activeVoices >= this.maxVoices) return;
    const t = this.ctx.currentTime + when;
    const osc = this.ctx.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t + duration);
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(gainValue, t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);
    osc.connect(gain).connect(this.master);
    this.activeVoices++;
    osc.onended = () => {
      this.activeVoices = Math.max(0, this.activeVoices - 1);
      try {
        osc.disconnect();
        gain.disconnect();
      } catch { /* yoksay */ }
    };
    osc.start(t);
    osc.stop(t + duration + 0.02);
  }

  shot(type, distance = 0) {
    if (!this.ctx || this.muted || distance >= 165) return;
    const isLocal = distance <= 0;
    if (!isLocal) {
      // 24 asker aynı anda ateş ederken düğüm birikimini ve ses çamurlaşmasını önler.
      const now = performance.now();
      if (now - this.lastRemoteShotAt < 50) return;
      this.lastRemoteShotAt = now;
    }
    const atten = isLocal ? 1 : Math.pow(Math.max(0, 1 - distance / 165), 1.32);
    if (atten <= 0.02) return;
    // Uzak atışlarda doğal hava soğurulması (tizler yumuşar, gümbürtü kalır).
    const lpHz = distance > 18 ? Math.max(480, 16500 * Math.pow(Math.max(0.04, 1 - distance / 172), 2.15)) : 0;

    if (type === 'pistol') {
      this.playBuffer('pistol', 0.56 * atten, 0.95, 1.05, 0, lpHz, isLocal);
    } else if (type === 'shotgun') {
      this.playBuffer('shotgun', 0.86 * atten, 0.95, 1.04, 0, lpHz, isLocal);
      if (isLocal) this.playBuffer('shotgunPump', 0.42, 0.97, 1.03, 0.21, 0, true);
    } else if (type === 'sniper') {
      this.playBuffer('sniper', 0.94 * atten, 0.95, 1.04, 0, lpHz, isLocal);
      if (isLocal) this.playBuffer('sniperBolt', 0.40, 0.97, 1.03, 0.36, 0, true);
    } else if (type === 'lmg') {
      this.playBuffer('lmg', 0.54 * atten, 0.95, 1.05, 0, lpHz, isLocal);
    } else if (type === 'knife') {
      this.playBuffer('knife', 0.48 * atten, 0.94, 1.07, 0, lpHz, isLocal);
    } else {
      this.playBuffer('pistol', 0.46 * atten, 0.94, 1.06, 0, lpHz, isLocal);
    }
  }

  reloadStart() {
    this.playBuffer('reloadStart', 0.36, 0.97, 1.03, 0, 0, true);
  }

  reloadDone() {
    this.playBuffer('reloadDone', 0.42, 0.97, 1.03, 0, 0, true);
  }

  fleshImpact(vol = 1, when = 0.012) {
    this.playBuffer('fleshHit', 0.56 * vol, 0.94, 1.06, when, 0, true);
  }

  hit(head = false) {
    if (!this.ctx || this.muted) return;
    const now = performance.now();
    if (now - this.lastHitAt < 30) return;
    this.lastHitAt = now;
    // Silah sesinin altında kaybolmaması için +12ms gecikmeli et/miğfer darbesi.
    if (head) {
      this.playBuffer('headshot', 0.68, 0.97, 1.03, 0.012, 0, true);
    } else {
      this.playBuffer('fleshHit', 0.60, 0.95, 1.05, 0.012, 0, true);
    }
  }

  hitBlocked() {
    if (!this.ctx || this.muted) return;
    const now = performance.now();
    if (now - this.lastHitAt < 30) return;
    this.lastHitAt = now;
    this.tone(1180, 0.036, 0.075, 'triangle', 760, 0.012);
  }

  kill() {
    if (!this.ctx || this.muted) return;
    const now = performance.now();
    if (now - this.lastKillAt < 80) return;
    this.lastKillAt = now;
    this.playBuffer('kill', 0.68, 0.98, 1.02, 0.016, 0, true);
  }

  hurt() {
    if (!this.ctx || this.muted) return;
    const now = performance.now();
    if (now - this.lastHurtAt < 140) return;
    this.lastHurtAt = now;
    this.playBuffer('hurt', 0.60, 0.94, 1.06, 0, 0, true);
  }

  death() {
    if (!this.ctx || this.muted) return;
    this.playBuffer('death', 0.72, 0.97, 1.03, 0, 0, true);
  }

  flyby(minDist = 0) {
    if (!this.ctx || this.muted || minDist >= 5) return;
    const now = performance.now();
    if (now - this.lastFlybyAt < 110) return;
    this.lastFlybyAt = now;
    const vol = Math.max(0.32, Math.min(1, 1 - minDist / 5.4));
    this.playBuffer('flyby', 0.56 * vol, 0.94, 1.08, 0, 0, true);
  }

  groundImpact(distance = 0) {
    if (!this.ctx || this.muted || distance >= 55) return;
    const now = performance.now();
    if (now - this.lastImpactAt < 75) return;
    this.lastImpactAt = now;
    const vol = Math.max(0, 1 - distance / 55);
    if (vol <= 0.04) return;
    const lpHz = distance > 12 ? Math.max(700, 11000 * (1 - distance / 60)) : 0;
    this.playBuffer('groundImpact', 0.34 * vol, 0.93, 1.08, 0, lpHz, false);
  }

  footstep(surface = 'grass') {
    if (!this.ctx || this.muted) return;
    if (surface === 'water') this.playBuffer('stepWater', 0.16, 0.92, 1.08);
    else if (surface === 'sand') this.playBuffer('stepSand', 0.13, 0.92, 1.08);
    else this.playBuffer('stepGrass', 0.15, 0.92, 1.08);
  }

  splash() {
    this.playBuffer('splash', 0.36, 0.94, 1.06);
  }

  capture(good = true) {
    if (!this.ctx || this.muted) return;
    if (good) this.playBuffer('captureGood', 0.56, 0.99, 1.01, 0, 0, true);
    else this.playBuffer('captureLost', 0.48, 0.99, 1.01, 0, 0, true);
  }

  ui() {
    if (!this.ctx || this.muted) return;
    this.tone(540, 0.026, 0.035, 'triangle', 420);
  }

  weaponSwitch() {
    this.playBuffer('reloadStart', 0.24, 1.12, 1.24, 0, 0, true);
  }

  startAmbient() {
    if (!this.ctx || this.ambientStarted) return;
    this.ambientStarted = true;
    const t = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 390;
    const gain = this.ctx.createGain();
    gain.gain.value = 0.032;
    src.connect(filter).connect(gain).connect(this.master);
    src.start(t);
    const now = performance.now();
    this.nextGull = now + 6000;
    this.nextDistantBattle = now + 4500 + Math.random() * 5500;
  }

  updateAmbient(playing = true) {
    if (!this.ctx || this.muted) return;
    const now = performance.now();
    if (now > this.nextGull) {
      this.nextGull = now + 10000 + Math.random() * 14000;
      const base = 920 + Math.random() * 480;
      this.tone(base, 0.18, 0.018, 'sine', base * 1.48);
      this.tone(base * 1.48, 0.22, 0.014, 'sine', base * 0.82, 0.22);
    }
    if (playing && now > this.nextDistantBattle) {
      // Adanın uzak cephelerinden gelen çok hafif, pes filtreli top/tüfek gümbürtüleri (8–16 sn aralık).
      this.nextDistantBattle = now + 8000 + Math.random() * 8000;
      if (Math.random() < 0.58) {
        this.playBuffer('distantCannon', 0.13 + Math.random() * 0.06, 0.84, 1.06, 0, 260 + Math.random() * 110);
      } else {
        const shots = Math.random() < 0.45 ? 2 : 1;
        for (let i = 0; i < shots; i++) {
          this.playBuffer('distantRifle', 0.09 + Math.random() * 0.04, 0.88, 1.12, i * (0.28 + Math.random() * 0.22), 340 + Math.random() * 140);
        }
      }
    }
  }

  startEngine(type) {
    if (!this.ctx || this.engine) return;
    const osc = this.ctx.createOscillator();
    const osc2 = this.ctx.createOscillator();
    const filter = this.ctx.createBiquadFilter();
    const gain = this.ctx.createGain();
    osc.type = 'sawtooth';
    osc2.type = 'square';
    osc.frequency.value = type === 'boat' ? 48 : 70;
    osc2.frequency.value = type === 'boat' ? 24 : 35;
    filter.type = 'lowpass';
    filter.frequency.value = 380;
    filter.Q.value = 2;
    gain.gain.value = 0.0;
    gain.gain.linearRampToValueAtTime(0.05, this.ctx.currentTime + 0.25);
    osc.connect(filter);
    osc2.connect(filter);
    filter.connect(gain).connect(this.master);
    osc.start();
    osc2.start();
    this.engine = { osc, osc2, gain, filter, type };
  }

  updateEngine(speed, maxSpeed) {
    if (!this.engine || !this.ctx) return;
    const ratio = Math.min(1, Math.abs(speed) / (maxSpeed || 20));
    const base = this.engine.type === 'boat' ? 46 : 64;
    const t = this.ctx.currentTime;
    this.engine.osc.frequency.setTargetAtTime(base + ratio * 65, t, 0.08);
    this.engine.osc2.frequency.setTargetAtTime((base + ratio * 65) * 0.5, t, 0.08);
    this.engine.filter.frequency.setTargetAtTime(260 + ratio * 500, t, 0.1);
    this.engine.gain.gain.setTargetAtTime(0.035 + ratio * 0.05, t, 0.1);
  }

  stopEngine() {
    if (!this.engine || !this.ctx) return;
    const { osc, osc2, filter, gain } = this.engine;
    const t = this.ctx.currentTime;
    gain.gain.setTargetAtTime(0, t, 0.12);
    osc.onended = () => {
      try {
        osc.disconnect();
        osc2.disconnect();
        filter.disconnect();
        gain.disconnect();
      } catch { /* yoksay */ }
    };
    try {
      osc.stop(t + 0.5);
      osc2.stop(t + 0.5);
    } catch {
      // zaten durmuş
    }
    this.engine = null;
  }
}
