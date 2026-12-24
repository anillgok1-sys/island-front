// Silah tanımları. Hem sunucu hem istemci aynı değerleri kullanır.
export const WEAPONS = {
  pistol: {
    id: 'pistol',
    name: 'Tabanca',
    shortName: 'P-9',
    className: 'Öncü Süvari',
    classBadge: 'SCOOTER',
    slot: 1,
    description: 'Dengeli yarı otomatik. Seçersen yanında kişisel scooter ile doğarsın.',
    damage: 30,
    headMultiplier: 2,
    limbMultiplier: 0.78,
    pellets: 1,
    rpm: 380,
    magSize: 12,
    reserve: 72,
    reloadTime: 1.45,
    spreadHip: 0.004,
    spreadAim: 0.001,
    spreadMove: 0.0035,
    recoil: 0.012,
    range: 180,
    falloffStart: 55,
    falloffEnd: 140,
    falloffMin: 0.55,
    auto: false,
    adsFov: 58,
    scope: false,
    crosshair: 'cross',
    color: '#e8c46a',
    audio: 'pistol',
    projSpeed: 170,
    projGravity: 4.5,
    starterScooter: true,
  },
  shotgun: {
    id: 'shotgun',
    name: 'Pompalı Tüfek',
    shortName: 'P-12',
    className: 'Baskın Birliği',
    classBadge: '9 SAÇMA',
    slot: 2,
    description: 'Yakın mesafede yıkıcı. 9 saçma, kısa menzilde tek atışta devirebilir.',
    damage: 16,
    headMultiplier: 1.5,
    limbMultiplier: 0.8,
    pellets: 9,
    rpm: 86,
    magSize: 6,
    reserve: 36,
    reloadTime: 2.5,
    spreadHip: 0.034,
    spreadAim: 0.024,
    spreadMove: 0.005,
    recoil: 0.028,
    range: 45,
    falloffStart: 10,
    falloffEnd: 32,
    falloffMin: 0.22,
    auto: false,
    adsFov: 64,
    scope: false,
    crosshair: 'shotgun',
    color: '#d8a25a',
    audio: 'shotgun',
    projSpeed: 145,
    projGravity: 6.0,
    starterScooter: false,
  },
  sniper: {
    id: 'sniper',
    name: 'Keskin Nişancı',
    shortName: 'SR-7',
    className: 'Keskin Nişancı',
    classBadge: '8× DÜRBÜN',
    slot: 3,
    description: 'Uzun menzil, tek atışta ölümcül kafa vuruşu. Yavaş ve acımasız.',
    damage: 92,
    headMultiplier: 2,
    limbMultiplier: 0.85,
    pellets: 1,
    rpm: 52,
    magSize: 5,
    reserve: 25,
    reloadTime: 3,
    spreadHip: 0.018,
    spreadAim: 0.0003,
    spreadMove: 0.008,
    recoil: 0.018,
    range: 650,
    falloffStart: 300,
    falloffEnd: 650,
    falloffMin: 0.8,
    auto: false,
    adsFov: 22,
    scope: true,
    crosshair: 'sniper',
    color: '#9fb7c9',
    audio: 'sniper',
    projSpeed: 340,
    projGravity: 2.5,
    starterScooter: false,
  },
  lmg: {
    id: 'lmg',
    name: 'Hafif Taramalı',
    shortName: 'LMG-60',
    className: 'Ağır Destek',
    classBadge: '60 MERMİ',
    slot: 4,
    description: '60 mermilik şarjör, yüksek atış hızı. Baskı kurmak için tasarlandı.',
    damage: 22,
    headMultiplier: 1.7,
    limbMultiplier: 0.8,
    pellets: 1,
    rpm: 640,
    magSize: 60,
    reserve: 180,
    reloadTime: 3.6,
    spreadHip: 0.0075,
    spreadAim: 0.0028,
    spreadMove: 0.0045,
    recoil: 0.0065,
    range: 260,
    falloffStart: 70,
    falloffEnd: 220,
    falloffMin: 0.5,
    auto: true,
    adsFov: 55,
    scope: false,
    crosshair: 'lmg',
    color: '#a9b36b',
    audio: 'lmg',
    projSpeed: 195,
    projGravity: 4.0,
    starterScooter: false,
  },
  knife: {
    id: 'knife',
    name: 'Uzun Komando Bıçağı',
    shortName: 'M9-K',
    className: 'Yakın Dövüş',
    classBadge: 'BIÇAK',
    slot: 2,
    melee: true,
    speedMult: 1.12,
    description: 'Varsayılan uzun taktik komando bıçağı. Eldeyken hareket hızı %12 artar, yakın mesafede ölümcüldür.',
    damage: 58,
    headMultiplier: 1.9,
    limbMultiplier: 0.9,
    pellets: 1,
    rpm: 130,
    magSize: 1,
    reserve: 0,
    reloadTime: 0,
    spreadHip: 0,
    spreadAim: 0,
    spreadMove: 0,
    recoil: 0.012,
    range: 3.4,
    falloffStart: 2.5,
    falloffEnd: 3.4,
    falloffMin: 0.9,
    auto: true,
    adsFov: 74,
    scope: false,
    crosshair: 'knife',
    color: '#cfd8dc',
    audio: 'knife',
    starterScooter: false,
  },
};

// Bıçak elde hareket hızı çarpanı (oyuncu istemcisi ve sunucu aynı değeri kullanır).
export const KNIFE_SPEED_MULT = 1.12;

export const WEAPON_ORDER = ['pistol', 'shotgun', 'sniper', 'lmg'];
export const PRIMARY_WEAPONS = WEAPON_ORDER;

export function weaponFor(id) {
  return WEAPONS[id] || WEAPONS.pistol;
}

export function isPrimaryWeapon(id) {
  return PRIMARY_WEAPONS.includes(id);
}

export function fireInterval(id) {
  return 60 / weaponFor(id).rpm;
}

export function damageAtRange(weapon, distance) {
  if (distance <= weapon.falloffStart) return weapon.damage;
  if (distance >= weapon.falloffEnd) return weapon.damage * weapon.falloffMin;
  const t = (distance - weapon.falloffStart) / (weapon.falloffEnd - weapon.falloffStart);
  return weapon.damage * (1 - t * (1 - weapon.falloffMin));
}

// Sunucu ve istemcinin tek kaynaktan kullandığı koşarak/nişanla dağılım hesabı.
export function computeWeaponSpread(weapon, { aimSettled = false, moving = false, sprint = false } = {}) {
  if (!weapon || weapon.melee) return 0;
  const base = aimSettled ? weapon.spreadAim : weapon.spreadHip;
  const moveMul = aimSettled ? 0.35 : 1.0;
  const moveAdd = moving ? weapon.spreadMove * moveMul : 0;
  const sprintAdd = (sprint && !aimSettled) ? 0.003 : 0;
  return base + moveAdd + sprintAdd;
}

export function sanitizeSeed(seed) {
  return (typeof seed === 'number' && Number.isFinite(seed))
    ? (seed >>> 0)
    : ((Math.random() * 0x100000000) >>> 0);
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// İstemci ve sunucu aynı tohumla özdeş saçma/mermi yönlerini üretir.
export function pelletDirs(dir, spread, pellets = 1, seed = 0) {
  const len = Math.hypot(dir.x, dir.y, dir.z);
  const bx = len > 1e-6 ? dir.x / len : 0;
  const by = len > 1e-6 ? dir.y / len : 0;
  const bz = len > 1e-6 ? dir.z / len : 1;
  const count = Math.max(1, Math.floor(pellets) || 1);
  const out = new Array(count);
  if (spread <= 0) {
    for (let i = 0; i < count; i++) out[i] = { x: bx, y: by, z: bz };
    return out;
  }
  const upX = Math.abs(by) > 0.98 ? 1 : 0;
  const upY = Math.abs(by) > 0.98 ? 0 : 1;
  let rx = -bz * upY;
  let ry = bz * upX;
  let rz = bx * upY - by * upX;
  const rl = Math.hypot(rx, ry, rz) || 1;
  rx /= rl;
  ry /= rl;
  rz /= rl;
  const ux = ry * bz - rz * by;
  const uy = rz * bx - rx * bz;
  const uz = rx * by - ry * bx;
  const rng = mulberry32(seed >>> 0);
  for (let i = 0; i < count; i++) {
    const a = rng() * Math.PI * 2;
    const r = Math.sqrt(rng()) * spread;
    const ca = Math.cos(a) * r;
    const sa = Math.sin(a) * r;
    const x = bx + rx * ca + ux * sa;
    const y = by + ry * ca + uy * sa;
    const z = bz + rz * ca + uz * sa;
    const nl = Math.hypot(x, y, z) || 1;
    out[i] = { x: x / nl, y: y / nl, z: z / nl };
  }
  return out;
}

// Oyuncu görsel modeliyle (omuz+kol silüeti dahil) hizalı vuruş küreleri.
export function playerHitParts(y, crouch, seated, headMult = 1, limbMult = 1, extraR = 0) {
  if (seated) {
    return [
      { y: y + 0.89, r: 0.31 + extraR, name: 'head', mult: headMult },
      { y: y + 0.37, r: 0.46 + extraR, name: 'torso', mult: 1 },
      { y: y - 0.02, r: 0.36 + extraR, name: 'legs', mult: limbMult },
    ];
  }
  if (crouch) {
    return [
      { y: y + 1.31, r: 0.31 + extraR, name: 'head', mult: headMult },
      { y: y + 0.84, r: 0.46 + extraR, name: 'torso', mult: 1 },
      { y: y + 0.36, r: 0.38 + extraR, name: 'legs', mult: limbMult },
    ];
  }
  return [
    { y: y + 1.66, r: 0.31 + extraR, name: 'head', mult: headMult },
    { y: y + 1.12, r: 0.46 + extraR, name: 'torso', mult: 1 },
    { y: y + 0.50, r: 0.40 + extraR, name: 'legs', mult: limbMult },
  ];
}

// Oyuncu yalnızca seçtiği ana silahı (Slot 1) ve varsayılan uzun bıçağı (Slot 2) taşır.
export function createLoadout(primaryId = 'pistol') {
  const primary = isPrimaryWeapon(primaryId) ? primaryId : 'pistol';
  const pw = WEAPONS[primary];
  return {
    [primary]: { ammo: pw.magSize, reserve: pw.reserve },
    knife: { ammo: 1, reserve: 0 },
  };
}
