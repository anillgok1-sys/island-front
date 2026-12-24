// Redcoats tarzı heykelsi düşük poligonlu asker modelleri, yüksek kontrastlı takımlar ve animasyonlar.
import * as THREE from '/vendor/three.module.js';
import { TEAMS, clamp } from '/shared/config.js';

// Geometriye vertex rengi (linear) atayıp non-indexed hale getirir.
function colorizeGeo(geo, hex) {
  const g = geo.index ? geo.toNonIndexed() : geo.clone();
  g.computeVertexNormals();
  const c = new THREE.Color(hex);
  const count = g.attributes.position.count;
  const cols = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    cols[i * 3] = c.r;
    cols[i * 3 + 1] = c.g;
    cols[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  geo.dispose();
  return g;
}

// Birden çok vertex-renkli parçayı tek BufferGeometry'de birleştirir (draw call düşürür).
function mergeColoredParts(parts) {
  let total = 0;
  for (const p of parts) total += p.attributes.position.count;
  const pos = new Float32Array(total * 3);
  const nor = new Float32Array(total * 3);
  const col = new Float32Array(total * 3);
  let off = 0;
  for (const p of parts) {
    const cnt = p.attributes.position.count;
    pos.set(p.attributes.position.array, off * 3);
    if (p.attributes.normal) nor.set(p.attributes.normal.array, off * 3);
    if (p.attributes.color) {
      col.set(p.attributes.color.array, off * 3);
    } else {
      for (let i = 0; i < cnt * 3; i++) col[off * 3 + i] = 1;
    }
    off += cnt;
    p.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  out.computeBoundingSphere();
  return out;
}

// Atletik omuzlu, dar belli askeri ceket gövdesi (kutu yerine pürüzsüz LatheGeometry).
function createTunicGeo() {
  const pts = [
    new THREE.Vector2(0.01, 0.94),
    new THREE.Vector2(0.195, 0.94),
    new THREE.Vector2(0.205, 1.02),
    new THREE.Vector2(0.232, 1.15),
    new THREE.Vector2(0.268, 1.29),
    new THREE.Vector2(0.285, 1.38),
    new THREE.Vector2(0.242, 1.455),
    new THREE.Vector2(0.115, 1.49),
    new THREE.Vector2(0.01, 1.49),
  ];
  const geo = new THREE.LatheGeometry(pts, 12);
  geo.scale(1.06, 1.0, 0.68);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i);
    const z = pos.getZ(i);
    // Göğüs bölgesine doğal hacim ve belirgin ön-arka ayrımı.
    if (z > 0 && y > 1.14 && y < 1.42) {
      const k = Math.sin(((y - 1.14) / 0.28) * Math.PI);
      pos.setZ(i, z + 0.022 * k);
    }
  }
  geo.computeVertexNormals();
  return geo;
}

// Bel altından dökülen hafif geniş askeri ceket eteği (Redcoats silüeti).
function createCoatSkirtGeo() {
  const pts = [
    new THREE.Vector2(0.20, 0.98),
    new THREE.Vector2(0.214, 0.90),
    new THREE.Vector2(0.236, 0.80),
    new THREE.Vector2(0.244, 0.72),
    new THREE.Vector2(0.18, 0.72),
  ];
  const geo = new THREE.LatheGeometry(pts, 12);
  geo.scale(1.06, 1.0, 0.71);
  geo.computeVertexNormals();
  return geo;
}

// Kavisli gövdeye tam oturan çapraz göğüs/sırt askısı (bandolier / X-harness).
function createCrossStrapGeo(side, zSign) {
  const pts = [];
  for (let i = 0; i <= 8; i++) {
    const t = i / 8;
    const x = side * (-0.195 + t * 0.375);
    const y = 1.445 - t * 0.485;
    // Lathe profil yarıçapını yaklaşık takip ederek askıyı kumaşa sıfır boşlukla yapıştır.
    const chestBump = Math.sin(t * Math.PI) * 0.055;
    const baseZ = 0.145 + chestBump;
    const frontFull = (zSign > 0 && y > 1.14 && y < 1.42) ? 0.022 * Math.sin(((y - 1.14) / 0.28) * Math.PI) : 0;
    const rxCurve = Math.sqrt(Math.max(0.25, 1 - (x / 0.31) * (x / 0.31)));
    const z = zSign * (baseZ * rxCurve + frontFull + 0.015);
    pts.push(new THREE.Vector3(x, y, z));
  }
  const curve = new THREE.CatmullRomCurve3(pts);
  const geo = new THREE.TubeGeometry(curve, 10, 0.024, 5, false);
  geo.computeVertexNormals();
  return geo;
}

// Yuvarlatılmış bel kemeri.
function createBeltGeo() {
  const geo = new THREE.TorusGeometry(0.205, 0.032, 6, 14);
  geo.rotateX(Math.PI / 2);
  geo.scale(1.08, 1.35, 0.75);
  geo.translate(0, 0.955, 0);
  geo.computeVertexNormals();
  return geo;
}

// Yuvarlatılmış kask siperlik / taktik gözlük çerçevesi ve camı.
function createVisorArcGeo(radius, height, arcHalf, yCenter) {
  const geo = new THREE.CylinderGeometry(radius, radius * 1.02, height, 12, 1, true, -arcHalf, arcHalf * 2);
  geo.translate(0, yCenter, 0.02);
  geo.computeVertexNormals();
  return geo;
}

// Yuvarlatılmış saha sırt çantası.
function createPackGeo() {
  const pack = new THREE.SphereGeometry(0.185, 10, 8);
  pack.scale(1.02, 1.24, 0.56);
  pack.translate(0, 1.20, -0.235);
  pack.computeVertexNormals();
  return pack;
}

// Ortak heykelsi geometriler (bir kez üretilir ve tüm askerlerde paylaşılır).
const GEO = {
  tunic: createTunicGeo(),
  coatSkirt: createCoatSkirtGeo(),
  collar: new THREE.CylinderGeometry(0.116, 0.145, 0.095, 10),
  belt: createBeltGeo(),
  strapF1: createCrossStrapGeo(1, 1),
  strapF2: createCrossStrapGeo(-1, 1),
  strapB1: createCrossStrapGeo(1, -1),
  strapB2: createCrossStrapGeo(-1, -1),
  buckle: new THREE.CylinderGeometry(0.036, 0.036, 0.024, 8),
  pelvis: new THREE.SphereGeometry(0.225, 10, 7),
  neck: new THREE.CylinderGeometry(0.070, 0.088, 0.13, 8),
  head: new THREE.SphereGeometry(0.172, 12, 10),
  helmet: new THREE.SphereGeometry(0.212, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.54),
  helmetBand: new THREE.TorusGeometry(0.208, 0.02, 6, 14),
  goggleFrame: createVisorArcGeo(0.184, 0.088, 0.80, 1.665),
  goggleLens: createVisorArcGeo(0.190, 0.064, 0.72, 1.665),
  earCup: new THREE.SphereGeometry(0.056, 8, 6),
  epaulette: new THREE.SphereGeometry(0.088, 8, 6),
  backpack: createPackGeo(),
  bedroll: new THREE.CylinderGeometry(0.058, 0.058, 0.34, 8),
  pouch: new THREE.SphereGeometry(0.066, 7, 6),
  antenna: new THREE.CylinderGeometry(0.007, 0.012, 0.44, 6),
  // Silah parçaları (mekanik keskin hatlar için)
  unitBox: new THREE.BoxGeometry(1, 1, 1),
  barrelCyl: new THREE.CylinderGeometry(0.024, 0.024, 1, 8),
  scopeCyl: new THREE.CylinderGeometry(0.048, 0.048, 0.36, 10),
  drumCyl: new THREE.CylinderGeometry(0.14, 0.14, 0.16, 12),
};

// Kask bandını ve kulaklıkları temiz yönlere oturt.
GEO.helmet.scale(0.97, 0.96, 1.07);
GEO.helmetBand.rotateX(Math.PI / 2);
GEO.helmetBand.scale(0.97, 1.0, 1.07);
GEO.head.scale(0.94, 1.10, 1.0);
GEO.pelvis.scale(1.06, 0.56, 0.68);
GEO.buckle.rotateX(Math.PI / 2);
GEO.bedroll.rotateZ(Math.PI / 2);

const SHARED_COLORS = {
  trousers: 0x2a2f36,
  gearDark: 0x1f2226,
  leather: 0x1e1a17,
  skin: 0xc99a72,
  pack: 0x5c4f3d,
  bedroll: 0x7b6b52,
  pouch: 0x4b4030,
};

// Ortak vertex-renkli uzuv geometrileri (takım bağımsız bacaklar).
function buildLegGeos() {
  const hipCapL = new THREE.SphereGeometry(0.102, 8, 6);
  const thighCylL = new THREE.CylinderGeometry(0.104, 0.081, 0.38, 8);
  thighCylL.translate(0, -0.19, 0);
  const kneeCapL = new THREE.SphereGeometry(0.079, 8, 6);
  kneeCapL.translate(0, -0.39, 0);
  const thighL = mergeColoredParts([
    colorizeGeo(hipCapL, SHARED_COLORS.trousers),
    colorizeGeo(thighCylL, SHARED_COLORS.trousers),
    colorizeGeo(kneeCapL, SHARED_COLORS.trousers),
  ]);

  const hipCapR = new THREE.SphereGeometry(0.102, 8, 6);
  const thighCylR = new THREE.CylinderGeometry(0.104, 0.081, 0.38, 8);
  thighCylR.translate(0, -0.19, 0);
  const kneeCapR = new THREE.SphereGeometry(0.079, 8, 6);
  kneeCapR.translate(0, -0.39, 0);
  const holster = new THREE.SphereGeometry(0.068, 7, 5);
  holster.scale(0.58, 1.35, 0.92);
  holster.translate(0.102, -0.17, 0.02);
  const holsterStrap = new THREE.TorusGeometry(0.095, 0.012, 5, 10);
  holsterStrap.rotateX(Math.PI / 2);
  holsterStrap.translate(0, -0.17, 0);
  const thighR = mergeColoredParts([
    colorizeGeo(hipCapR, SHARED_COLORS.trousers),
    colorizeGeo(thighCylR, SHARED_COLORS.trousers),
    colorizeGeo(kneeCapR, SHARED_COLORS.trousers),
    colorizeGeo(holster, SHARED_COLORS.leather),
    colorizeGeo(holsterStrap, SHARED_COLORS.gearDark),
  ]);

  // Alt bacak + dizlik + heykelsi yuvarlatılmış bot (taban y = -0.41 -> dünya y = 0.00).
  const lowerLeg = new THREE.CylinderGeometry(0.079, 0.062, 0.32, 8);
  lowerLeg.translate(0, -0.16, 0);
  const kneePad = new THREE.SphereGeometry(0.066, 7, 5);
  kneePad.scale(0.95, 0.9, 0.55);
  kneePad.translate(0, -0.02, 0.070);
  const bootAnkle = new THREE.CylinderGeometry(0.071, 0.066, 0.135, 8);
  bootAnkle.translate(0, -0.292, 0);
  const bootFoot = new THREE.SphereGeometry(0.076, 8, 6);
  bootFoot.scale(0.96, 0.68, 1.65);
  bootFoot.translate(0, -0.358, 0.056);
  const shinBoot = mergeColoredParts([
    colorizeGeo(lowerLeg, SHARED_COLORS.trousers),
    colorizeGeo(kneePad, SHARED_COLORS.gearDark),
    colorizeGeo(bootAnkle, SHARED_COLORS.leather),
    colorizeGeo(bootFoot, SHARED_COLORS.leather),
  ]);

  return { thighL, thighR, shinBoot };
}

const LEG_GEOS = buildLegGeos();

const SF_MATS = {
  gearBlack: new THREE.MeshStandardMaterial({ color: SHARED_COLORS.gearDark, roughness: 0.85, flatShading: true }),
};

const SHARED_SOLDIER_MATS = {
  vcGear: new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.78,
    metalness: 0.06,
    flatShading: false,
  }),
  goggleLens: new THREE.MeshStandardMaterial({
    color: 0x102434,
    roughness: 0.18,
    metalness: 0.72,
    side: THREE.DoubleSide,
    flatShading: false,
  }),
};

const GUN_3P_MAT = {
  metal: new THREE.MeshStandardMaterial({ color: 0x282e33, roughness: 0.42, metalness: 0.62, flatShading: true }),
  steel: new THREE.MeshStandardMaterial({ color: 0x7e8a92, roughness: 0.3, metalness: 0.8, flatShading: true }),
  blade: new THREE.MeshStandardMaterial({ color: 0xe6eff5, roughness: 0.16, metalness: 0.88, emissive: 0x36444e, emissiveIntensity: 0.48, flatShading: true }),
  tan: new THREE.MeshStandardMaterial({ color: 0x9b8461, roughness: 0.72, metalness: 0.15, flatShading: true }),
  wood: new THREE.MeshStandardMaterial({ color: 0x614328, roughness: 0.8, flatShading: true }),
  laser: new THREE.MeshStandardMaterial({ color: 0xff3b30, emissive: 0xff2a1f, emissiveIntensity: 1.4 }),
};

const TEAM_RIG_CACHE = new Map();

// Paylaşılan isabet parlaması materyalleri (kare başına materyal tahsisi ve bellek sızıntısı sıfır).
const HIT_FLASH_MATS = {
  body: new THREE.MeshStandardMaterial({
    color: 0xffd2b3,
    emissive: 0xff8c42,
    emissiveIntensity: 1.55,
    roughness: 0.45,
    metalness: 0.05,
  }),
  head: new THREE.MeshStandardMaterial({
    color: 0xfff5d6,
    emissive: 0xffcc44,
    emissiveIntensity: 2.0,
    roughness: 0.35,
    metalness: 0.08,
  }),
};

function teamAssets(team) {
  const key = team === 'blue' ? 'blue' : 'red';
  if (TEAM_RIG_CACHE.has(key)) return TEAM_RIG_CACHE.get(key);
  const isBlue = key === 'blue';
  // Redcoats yüksek kontrastlı üniforma renkleri: zeytin çayır ve koyu çam önünde 200m+ anında okunur.
  const mainHex = isBlue ? 0x2568d8 : 0xd6302a;
  const darkHex = isBlue ? 0x194aa0 : 0xa1201b;
  const emissiveHex = isBlue ? 0x06152c : 0x290605;
  const trimHex = isBlue ? 0xe6effa : 0xf2ebe0;

  // Kol üstü: yuvarlak omuz + incelen kol + beyaz pazubent + dirsek küresi (tek vertex-renkli geometri)
  const shoulderCap = new THREE.SphereGeometry(0.095, 9, 7);
  const upperCyl = new THREE.CylinderGeometry(0.083, 0.068, 0.30, 8);
  upperCyl.translate(0, -0.15, 0);
  const armBand = new THREE.CylinderGeometry(0.082, 0.077, 0.07, 8);
  armBand.translate(0, -0.13, 0);
  const elbowCap = new THREE.SphereGeometry(0.065, 8, 6);
  elbowCap.translate(0, -0.305, 0);
  const upperArmGeo = mergeColoredParts([
    colorizeGeo(shoulderCap, mainHex),
    colorizeGeo(upperCyl, mainHex),
    colorizeGeo(armBand, trimHex),
    colorizeGeo(elbowCap, darkHex),
  ]);

  // Ön kol: incelen ceket kolu + beyaz manşet + koyu eldivenli el (tek vertex-renkli geometri)
  const lowerCyl = new THREE.CylinderGeometry(0.066, 0.054, 0.27, 8);
  lowerCyl.translate(0, -0.135, 0);
  const cuff = new THREE.CylinderGeometry(0.062, 0.058, 0.055, 8);
  cuff.translate(0, -0.235, 0);
  const glove = new THREE.SphereGeometry(0.062, 8, 6);
  glove.scale(0.86, 1.12, 1.05);
  glove.translate(0, -0.295, 0.01);
  const foreArmGeo = mergeColoredParts([
    colorizeGeo(lowerCyl, darkHex),
    colorizeGeo(cuff, trimHex),
    colorizeGeo(glove, SHARED_COLORS.leather),
  ]);

  const uniformMat = new THREE.MeshStandardMaterial({
    color: mainHex,
    roughness: 0.64,
    metalness: 0.06,
    emissive: emissiveHex,
    emissiveIntensity: 0.34,
    flatShading: false,
  });

  const limbMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.66,
    metalness: 0.06,
    emissive: emissiveHex,
    emissiveIntensity: 0.20,
    flatShading: false,
  });

  const assets = {
    trimHex,
    uniformMat,
    limbMat,
    gearMat: SHARED_SOLDIER_MATS.vcGear,
    goggleLens: SHARED_SOLDIER_MATS.goggleLens,
    upperArmGeo,
    foreArmGeo,
  };
  TEAM_RIG_CACHE.set(key, assets);
  return assets;
}

// 3. şahıs ve diğer oyuncuların elinde net görünen detaylı silah modelleri
function gunModel(weaponId) {
  const g = new THREE.Group();
  const addBox = (w, h, d, x, y, z, mat = GUN_3P_MAT.metal, rotX = 0) => {
    const m = new THREE.Mesh(GEO.unitBox, mat);
    m.scale.set(w, h, d);
    m.position.set(x, y, z);
    if (rotX) m.rotation.x = rotX;
    m.castShadow = true;
    g.add(m);
    return m;
  };
  const addBarrel = (len, rScale, x, y, z, mat = GUN_3P_MAT.steel) => {
    const m = new THREE.Mesh(GEO.barrelCyl, mat);
    m.scale.set(rScale, len, rScale);
    m.rotation.x = Math.PI / 2;
    m.position.set(x, y, z);
    m.castShadow = true;
    g.add(m);
    return m;
  };

  if (weaponId === 'knife') {
    addBox(0.05, 0.06, 0.22, 0, -0.02, 0.02, SF_MATS.gearBlack);
    addBox(0.095, 0.16, 0.03, 0, 0.0, 0.13, GUN_3P_MAT.steel);
    addBox(0.044, 0.11, 0.52, 0, 0.015, 0.4, GUN_3P_MAT.blade);
    addBox(0.03, 0.062, 0.17, 0, 0.032, 0.69, GUN_3P_MAT.blade, 0.24);
  } else if (weaponId === 'pistol') {
    addBox(0.085, 0.11, 0.38, 0, 0.04, 0.14, GUN_3P_MAT.tan);
    addBox(0.075, 0.07, 0.34, 0, -0.02, 0.13, GUN_3P_MAT.metal);
    addBox(0.075, 0.22, 0.11, 0, -0.14, -0.01, SF_MATS.gearBlack, -0.2);
    addBarrel(0.24, 1.15, 0, 0.04, 0.42, GUN_3P_MAT.metal);
    addBox(0.05, 0.045, 0.12, 0, -0.05, 0.24, GUN_3P_MAT.steel);
    addBox(0.02, 0.02, 0.02, 0, -0.05, 0.31, GUN_3P_MAT.laser);
  } else if (weaponId === 'shotgun') {
    addBox(0.1, 0.13, 0.56, 0, 0.02, 0.18, GUN_3P_MAT.metal);
    addBarrel(0.76, 1.25, 0, 0.06, 0.58, GUN_3P_MAT.steel);
    addBarrel(0.56, 1.1, 0, -0.01, 0.48, GUN_3P_MAT.metal);
    addBox(0.11, 0.095, 0.28, 0, -0.01, 0.46, GUN_3P_MAT.tan);
    addBox(0.09, 0.16, 0.38, 0, -0.04, -0.24, SF_MATS.gearBlack);
    addBox(0.075, 0.2, 0.1, 0, -0.13, -0.02, SF_MATS.gearBlack, -0.22);
    addBox(0.08, 0.05, 0.16, 0, 0.11, 0.14, GUN_3P_MAT.tan);
  } else if (weaponId === 'sniper') {
    addBox(0.095, 0.12, 0.72, 0, 0.01, 0.24, GUN_3P_MAT.tan);
    addBarrel(0.98, 1.1, 0, 0.05, 0.76, GUN_3P_MAT.steel);
    addBox(0.07, 0.07, 0.12, 0, 0.05, 1.26, GUN_3P_MAT.metal);
    addBox(0.09, 0.17, 0.44, 0, -0.03, -0.28, GUN_3P_MAT.tan);
    addBox(0.08, 0.16, 0.16, 0, -0.14, 0.22, GUN_3P_MAT.metal);
    const scope = new THREE.Mesh(GEO.scopeCyl, GUN_3P_MAT.metal);
    scope.rotation.x = Math.PI / 2;
    scope.position.set(0, 0.15, 0.24);
    g.add(scope);
    addBox(0.03, 0.2, 0.03, -0.05, -0.12, 0.56, GUN_3P_MAT.steel);
    addBox(0.03, 0.2, 0.03, 0.05, -0.12, 0.56, GUN_3P_MAT.steel);
  } else {
    addBox(0.14, 0.16, 0.68, 0, 0.02, 0.24, GUN_3P_MAT.metal);
    addBox(0.12, 0.1, 0.38, 0, 0.05, 0.66, GUN_3P_MAT.tan);
    addBarrel(0.78, 1.35, 0, 0.06, 0.72, GUN_3P_MAT.steel);
    const drum = new THREE.Mesh(GEO.drumCyl, GUN_3P_MAT.tan);
    drum.rotation.z = Math.PI / 2;
    drum.position.set(0, -0.15, 0.24);
    g.add(drum);
    addBox(0.1, 0.18, 0.36, 0, -0.03, -0.24, SF_MATS.gearBlack);
    addBox(0.08, 0.06, 0.18, 0, 0.13, 0.2, GUN_3P_MAT.steel);
  }
  return g;
}

function nameplate(name, team, bot) {
  const c = document.createElement('canvas');
  c.width = 384;
  c.height = 112;
  const g = c.getContext('2d');
  g.clearRect(0, 0, 384, 112);
  g.fillStyle = 'rgba(6,10,13,0.78)';
  g.fillRect(24, 14, 336, 48);
  g.strokeStyle = team === 'blue' ? 'rgba(69,150,255,0.72)' : 'rgba(235,71,64,0.78)';
  g.lineWidth = 3;
  g.strokeRect(24, 14, 336, 48);
  g.fillStyle = TEAMS[team].css;
  g.fillRect(24, 14, 8, 48);
  g.fillStyle = '#f2f6f8';
  g.font = 'bold 27px Segoe UI, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(name, 198, 39);
  if (bot) {
    g.fillStyle = 'rgba(240,178,74,0.92)';
    g.font = 'bold 15px Segoe UI, sans-serif';
    g.fillText('SF', 48, 39);
  }
  g.fillStyle = team === 'blue' ? '#3f96ff' : '#f0423b';
  g.strokeStyle = 'rgba(0,0,0,0.85)';
  g.lineWidth = 4;
  g.beginPath();
  g.moveTo(192, 102);
  g.lineTo(174, 72);
  g.lineTo(210, 72);
  g.closePath();
  g.stroke();
  g.fill();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, depthTest: true });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(3.0, 0.88, 1);
  sprite.position.y = 2.62;
  sprite.renderOrder = 5;
  return sprite;
}

// Gövde içi parça rengi uygulayıcı (vertex-renkli gearMat birleştirmesi için).
function addBodyColored(parent, geo, mat, hex, x = 0, y = 0, z = 0, sx = 1, sy = 1, sz = 1, rotZ = 0) {
  const colored = colorizeGeo(geo.clone(), hex);
  colored.userData._temp = true;
  const m = new THREE.Mesh(colored, mat);
  m.position.set(x, y, z);
  if (sx !== 1 || sy !== 1 || sz !== 1) m.scale.set(sx, sy, sz);
  if (rotZ) m.rotation.z = rotZ;
  m.castShadow = true;
  m.receiveShadow = true;
  parent.add(m);
  return m;
}

function buildRig(team, weaponId) {
  const a = teamAssets(team);
  const body = new THREE.Group();

  const addUniform = (geo, x = 0, y = 0, z = 0) => {
    const m = new THREE.Mesh(geo, a.uniformMat);
    m.position.set(x, y, z);
    m.castShadow = true;
    m.receiveShadow = true;
    body.add(m);
    return m;
  };

  // --- Takım üniforma gövdesi (1 DC): ceket, etek, kubbe kask ---
  addUniform(GEO.tunic);
  addUniform(GEO.coatSkirt);
  addUniform(GEO.helmet, 0, 1.67, 0);

  // --- Vertex-renkli donanım, baş, çapraz askılar ve sırt çantası (1 DC) ---
  addBodyColored(body, GEO.collar, a.gearMat, a.trimHex, 0, 1.50, 0);
  addBodyColored(body, GEO.pelvis, a.gearMat, SHARED_COLORS.trousers, 0, 0.81, 0);
  addBodyColored(body, GEO.belt, a.gearMat, SHARED_COLORS.leather);
  addBodyColored(body, GEO.buckle, a.gearMat, a.trimHex, 0, 0.955, 0.175);

  // Çapraz beyaz göğüs ve sırt askıları (Redcoats X-harness)
  addBodyColored(body, GEO.strapF1, a.gearMat, a.trimHex);
  addBodyColored(body, GEO.strapF2, a.gearMat, a.trimHex);
  addBodyColored(body, GEO.strapB1, a.gearMat, a.trimHex);
  addBodyColored(body, GEO.strapB2, a.gearMat, a.trimHex);

  // Yuvarlak omuz apoletleri
  addBodyColored(body, GEO.epaulette, a.gearMat, a.trimHex, -0.265, 1.445, 0, 1.15, 0.42, 0.92, 0.24);
  addBodyColored(body, GEO.epaulette, a.gearMat, a.trimHex, 0.265, 1.445, 0, 1.15, 0.42, 0.92, -0.24);

  // Boyun, insan başı, kask şeridi, kavisli gözlük çerçevesi ve kulaklıklar
  addBodyColored(body, GEO.neck, a.gearMat, SHARED_COLORS.skin, 0, 1.53, 0);
  const head = addBodyColored(body, GEO.head, a.gearMat, SHARED_COLORS.skin, 0, 1.65, 0);
  addBodyColored(body, GEO.helmetBand, a.gearMat, a.trimHex, 0, 1.69, 0);
  addBodyColored(body, GEO.goggleFrame, a.gearMat, SHARED_COLORS.gearDark);
  addBodyColored(body, GEO.earCup, a.gearMat, SHARED_COLORS.gearDark, -0.19, 1.65, 0, 0.55, 1.0, 0.9);
  addBodyColored(body, GEO.earCup, a.gearMat, SHARED_COLORS.gearDark, 0.19, 1.65, 0, 0.55, 1.0, 0.9);

  // Yuvarlak saha sırt çantası, mat rulosu, kemer cepleri ve telsiz anteni
  addBodyColored(body, GEO.backpack, a.gearMat, SHARED_COLORS.pack);
  addBodyColored(body, GEO.bedroll, a.gearMat, SHARED_COLORS.bedroll, 0, 1.41, -0.24);
  addBodyColored(body, GEO.pouch, a.gearMat, SHARED_COLORS.pouch, -0.19, 0.92, 0.12, 0.8, 1.0, 0.65);
  addBodyColored(body, GEO.pouch, a.gearMat, SHARED_COLORS.pouch, 0.19, 0.92, 0.12, 0.8, 1.0, 0.65);
  addBodyColored(body, GEO.antenna, a.gearMat, SHARED_COLORS.gearDark, -0.15, 1.58, -0.23);

  // Kavisli parlak gözlük camı (1 DC)
  const visor = new THREE.Mesh(GEO.goggleLens, a.goggleLens);
  body.add(visor);

  // --- Kollar (her üst/alt kol tek vertex-renkli mesh -> toplam 4 DC) ---
  const armL = new THREE.Group();
  const armR = new THREE.Group();
  const elbows = [];
  for (const [arm, x] of [[armL, -0.30], [armR, 0.30]]) {
    arm.position.set(x, 1.40, 0);
    const upper = new THREE.Mesh(a.upperArmGeo, a.limbMat);
    upper.castShadow = true;
    upper.receiveShadow = true;
    arm.add(upper);
    const elbow = new THREE.Group();
    elbow.position.y = -0.305;
    arm.add(elbow);
    const lower = new THREE.Mesh(a.foreArmGeo, a.limbMat);
    lower.castShadow = true;
    lower.receiveShadow = true;
    elbow.add(lower);
    body.add(arm);
    elbows.push(elbow);
  }

  // --- Bacaklar (her üst/alt bacak + bot tek vertex-renkli mesh -> toplam 4 DC) ---
  const legL = new THREE.Group();
  const legR = new THREE.Group();
  const knees = [];
  for (const [leg, x, isRight] of [[legL, -0.132, false], [legR, 0.132, true]]) {
    leg.position.set(x, 0.80, 0);
    const thigh = new THREE.Mesh(isRight ? LEG_GEOS.thighR : LEG_GEOS.thighL, a.gearMat);
    thigh.castShadow = true;
    thigh.receiveShadow = true;
    leg.add(thigh);
    const knee = new THREE.Group();
    knee.position.y = -0.39;
    leg.add(knee);
    const shin = new THREE.Mesh(LEG_GEOS.shinBoot, a.gearMat);
    shin.castShadow = true;
    shin.receiveShadow = true;
    knee.add(shin);
    body.add(leg);
    knees.push(knee);
  }

  const gun = gunModel(weaponId);
  gun.position.set(0.34, 1.24, 0.44);
  body.add(gun);

  // Statik kardeş mesh'leri materyal başına birleştir (gövde: 3 DC + kollar/bacaklar: 8 DC + silah: 2-4 DC <= 15 DC!).
  mergeDirectMeshes(body);
  mergeDirectMeshes(gun);

  return {
    body,
    head,
    armL,
    armR,
    elbowL: elbows[0],
    elbowR: elbows[1],
    legL,
    legR,
    kneeL: knees[0],
    kneeR: knees[1],
    gun,
    weaponId,
  };
}

function mergeDirectMeshes(parent) {
  const buckets = new Map();
  const toRemove = [];
  for (const child of parent.children) {
    if (!child.isMesh || child.children.length > 0) continue;
    const mat = child.material;
    let list = buckets.get(mat);
    if (!list) {
      list = [];
      buckets.set(mat, list);
    }
    child.updateMatrix();
    const g = child.geometry.index ? child.geometry.toNonIndexed() : child.geometry.clone();
    g.applyMatrix4(child.matrix);
    list.push(g);
    if (child.geometry.userData && child.geometry.userData._temp) child.geometry.dispose();
    toRemove.push(child);
  }
  for (const c of toRemove) parent.remove(c);
  for (const [mat, parts] of buckets) {
    let total = 0;
    let hasColor = false;
    for (const p of parts) {
      total += p.attributes.position.count;
      if (p.attributes.color) hasColor = true;
    }
    const pos = new Float32Array(total * 3);
    const nor = new Float32Array(total * 3);
    const col = hasColor ? new Float32Array(total * 3) : null;
    let off = 0;
    for (const p of parts) {
      const c = p.attributes.position.count;
      pos.set(p.attributes.position.array, off * 3);
      if (p.attributes.normal) nor.set(p.attributes.normal.array, off * 3);
      if (col) {
        if (p.attributes.color) col.set(p.attributes.color.array, off * 3);
        else for (let i = 0; i < c * 3; i++) col[off * 3 + i] = 1;
      }
      off += c;
      p.dispose();
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    if (col) geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.computeBoundingSphere();
    geo.userData._merged = true;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    parent.add(mesh);
  }
}

function disposeRoot(root) {
  root.traverse((obj) => {
    if (obj.isMesh && obj.geometry && obj.geometry.userData && obj.geometry.userData._merged) {
      obj.geometry.dispose();
    }
    if (obj.isSprite) {
      if (obj.material && obj.material.map) obj.material.map.dispose();
      if (obj.material && obj.material.dispose) obj.material.dispose();
    }
  });
}

function resetPose(rig) {
  rig.body.visible = true;
  rig.body.rotation.set(0, 0, 0);
  rig.body.scale.y = 1;
  rig.armL.rotation.set(0, 0, 0);
  rig.armR.rotation.set(0, 0, 0);
  rig.elbowL.rotation.set(0, 0, 0);
  rig.elbowR.rotation.set(0, 0, 0);
  rig.legL.rotation.set(0, 0, 0);
  rig.legR.rotation.set(0, 0, 0);
  rig.kneeL.rotation.set(0, 0, 0);
  rig.kneeR.rotation.set(0, 0, 0);
}

const CORPSE_DURATION = 3.5;
const COLLAPSE_DURATION = 0.42;

export class Character {
  constructor(scene, player) {
    this.scene = scene;
    this.id = player.id;
    this.team = player.team;
    this.name = player.name;
    this.bot = player.bot;
    this.root = new THREE.Group();
    this.rig = buildRig(player.team, player.weapon);
    this.body = this.rig.body;
    this.root.add(this.body);
    this._origUniformMat = teamAssets(player.team).uniformMat;
    this._torsoMesh = null;
    this._flashUntil = 0;
    for (const child of this.body.children) {
      if (child.isMesh && child.material === this._origUniformMat) {
        this._torsoMesh = child;
        break;
      }
    }

    this.armL = this.rig.armL;
    this.armR = this.rig.armR;
    this.elbowL = this.rig.elbowL;
    this.elbowR = this.rig.elbowR;
    this.legL = this.rig.legL;
    this.legR = this.rig.legR;
    this.kneeL = this.rig.kneeL;
    this.kneeR = this.rig.kneeR;
    this.head = this.rig.head;
    this.gun = this.rig.gun;
    this.weaponId = player.weapon;
    this.attackAnim = 0;

    this.nameplate = nameplate(player.name, player.team, player.bot);
    this.root.add(this.nameplate);

    const hpBg = new THREE.Sprite(new THREE.SpriteMaterial({ color: 0x0a0e10, transparent: true, opacity: 0.75, depthWrite: false }));
    hpBg.scale.set(1.15, 0.1, 1);
    hpBg.position.y = 2.16;
    hpBg.renderOrder = 5;
    this.root.add(hpBg);
    this.hpBg = hpBg;
    this.hpFill = new THREE.Sprite(new THREE.SpriteMaterial({ color: TEAMS[player.team].color, transparent: true, depthWrite: false }));
    this.hpFill.scale.set(1.08, 0.06, 1);
    this.hpFill.position.y = 2.16;
    this.hpFill.renderOrder = 5;
    this.root.add(this.hpFill);

    const protectColor = player.team === 'blue' ? 0x78b7ff : 0xff8f88;
    this.protectRing = new THREE.Mesh(
      new THREE.RingGeometry(0.52, 0.64, 28),
      new THREE.MeshBasicMaterial({
        color: protectColor,
        transparent: true,
        opacity: 0.5,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
    this.protectRing.rotation.x = -Math.PI / 2;
    this.protectRing.position.y = 0.04;
    this.protectRing.visible = false;
    this.protectRing.renderOrder = 3;
    this.root.add(this.protectRing);

    this.isLocal = !!player.isLocal;

    this.target = {
      x: player.x, y: player.y, z: player.z, yaw: player.yaw, pitch: player.pitch,
    };
    this.root.position.set(player.x, player.y, player.z);
    this.root.rotation.y = player.veh ? player.yaw : player.yaw + Math.PI;
    this.phase = Math.random() * 10;
    this.dead = !player.alive;
    this.wasAlive = !!player.alive;
    this.deathElapsed = player.alive ? 0 : CORPSE_DURATION + 1;
    this.deathSide = ((this.id || '').charCodeAt(0) % 2 === 0) ? 1 : -1;
    if (this.dead) this.body.visible = false;
    this.crouch = false;
    this.seated = false;
    this.swimming = false;
    this.aiming = false;
    this.health = player.hp;
    this.scene.add(this.root);
  }

  setWeapon(id) {
    if (id === this.weaponId) return;
    this.body.remove(this.gun);
    disposeRoot(this.gun);
    this.gun = gunModel(id);
    mergeDirectMeshes(this.gun);
    this.gun.position.set(0.34, 1.24, 0.44);
    this.body.add(this.gun);
    this.weaponId = id;
    this.rig.gun = this.gun;
  }

  triggerAttack() {
    this.attackAnim = 1.0;
  }

  flashHit(head = false, now = performance.now()) {
    if (!this._torsoMesh) return;
    this._torsoMesh.material = head ? HIT_FLASH_MATS.head : HIT_FLASH_MATS.body;
    this._flashUntil = now + 110;
  }

  clearHitFlash() {
    if (!this._torsoMesh || this._flashUntil === 0) return;
    this._torsoMesh.material = this._origUniformMat;
    this._flashUntil = 0;
  }

  update(p, dt) {
    const now = performance.now();
    if (this._flashUntil && now >= this._flashUntil) this.clearHitFlash();
    this.isLocal = !!p.isLocal;
    if (p.attackPulse) this.attackAnim = Math.max(this.attackAnim, p.attackPulse);
    this.attackAnim = Math.max(0, this.attackAnim - dt * 5.2);

    const target = this.target;
    target.x = p.x;
    target.y = p.y;
    target.z = p.z;
    target.yaw = p.yaw;
    target.pitch = p.pitch;
    const facing = p.veh ? p.yaw : p.yaw + Math.PI;

    if (this.isLocal) {
      this.root.position.set(p.x, p.y, p.z);
      this.root.rotation.y = facing;
    } else if (p.alive || this.wasAlive) {
      // 20 Hz (50ms) anlık görüntülere göre ayarlı pürüzsüz konum ve yön interpolasyonu.
      const dx = p.x - this.root.position.x;
      const dz = p.z - this.root.position.z;
      if (dx * dx + dz * dz > 18 * 18) {
        this.root.position.set(p.x, p.y, p.z);
      } else {
        const k = 1 - Math.exp(-18 * dt);
        this.root.position.x += dx * k;
        this.root.position.z += dz * k;
        this.root.position.y += (p.y - this.root.position.y) * (1 - Math.exp(-20 * dt));
      }
      let dyaw = facing - this.root.rotation.y;
      while (dyaw > Math.PI) dyaw -= Math.PI * 2;
      while (dyaw < -Math.PI) dyaw += Math.PI * 2;
      this.root.rotation.y += dyaw * (1 - Math.exp(-18 * dt));
    }

    if (p.weapon !== this.weaponId) this.setWeapon(p.weapon);
    this.health = p.hp;
    this.aiming = !!p.aim;
    this.crouch = !!p.crouch;
    this.seated = !!p.veh;
    this.swimming = !!p.swim;

    const alive = !!p.alive;
    if (this.wasAlive && !alive) {
      this.deathTime = now;
      this.deathElapsed = 0;
      this.dead = true;
      this.deathSide = (((this.id || '').charCodeAt(0) + Math.floor(now)) % 2 === 0) ? 1 : -1;
      this.body.visible = true;
      this.root.rotation.z = 0;
    } else if (!this.wasAlive && alive) {
      this.dead = false;
      this.deathElapsed = 0;
      this.root.rotation.z = 0;
      this.body.visible = true;
      this.body.rotation.set(0, 0, 0);
      this.body.position.y = 0;
    }
    this.wasAlive = alive;

    const hpRatio = clamp(p.hp / 100, 0, 1);
    this.hpFill.scale.x = 1.08 * hpRatio;
    this.hpFill.position.x = -0.54 * (1 - hpRatio);
    this.hpFill.material.color.setHex(hpRatio > 0.45 ? TEAMS[p.team].color : 0xe2564f);
    const showHudSprites = alive && !this.seated && !this.isLocal;
    this.hpBg.visible = showHudSprites;
    this.hpFill.visible = showHudSprites;
    this.nameplate.visible = showHudSprites;
    this.protectRing.visible = alive && !this.seated && !!p.protect;
    if (this.protectRing.visible) {
      this.protectRing.material.opacity = 0.35 + Math.sin(now * 0.006) * 0.15;
    }

    if (!alive) {
      // Redcoats tarzı kısa ölüm devrilmesi: ceset ~0.42 sn içinde yere devrilip 3.5 sn sonra gizlenir.
      this.deathElapsed += dt;
      if (this.deathElapsed >= CORPSE_DURATION) {
        this.body.visible = false;
        return;
      }
      this.body.visible = true;
      const t = clamp(this.deathElapsed / COLLAPSE_DURATION, 0, 1);
      const e = 1 - Math.pow(1 - t, 3);
      this.root.rotation.z = 0;
      this.body.rotation.x = -Math.PI * 0.48 * e;
      this.body.rotation.y = 0;
      this.body.rotation.z = this.deathSide * 0.14 * e;
      this.body.position.y = 0.14 * e;
      this.armL.rotation.set(-0.35 * e, 0, -0.55 * e);
      this.armR.rotation.set(-0.25 * e, 0, 0.48 * e);
      this.elbowL.rotation.set(-0.2 * e, 0, 0);
      this.elbowR.rotation.set(-0.2 * e, 0, 0);
      this.legL.rotation.set(0, 0, -0.14 * e);
      this.legR.rotation.set(0, 0, 0.14 * e);
      this.kneeL.rotation.set(0.15 * e, 0, 0);
      this.kneeR.rotation.set(0.12 * e, 0, 0);
      this.gun.visible = this.deathElapsed < 1.2;
      return;
    }

    resetPose(this.rig);

    const moving = p.move && !this.seated;
    const speed = p.sprint ? 1.9 : 1.15;
    this.phase += dt * (moving ? speed * 8.5 : 2.2);
    const swing = moving ? (p.sprint ? 0.88 : 0.64) : 0.04;
    const s = Math.sin(this.phase);

    // Ritmik yürüyüş ve doğal diz eklem hareketi
    this.legL.rotation.x = s * swing;
    this.legR.rotation.x = -s * swing;
    this.kneeL.rotation.x = Math.max(0, -s) * (moving ? (p.sprint ? 1.15 : 0.88) : 0.05) + 0.06;
    this.kneeR.rotation.x = Math.max(0, s) * (moving ? (p.sprint ? 1.15 : 0.88) : 0.05) + 0.06;

    let baseY = 0;
    if (moving) {
      baseY = Math.abs(s) * (p.sprint ? 0.055 : 0.028);
      this.body.rotation.x = this.aiming ? 0.05 : (p.sprint ? 0.18 : 0.055);
      this.body.rotation.y = this.aiming ? 0 : s * (p.sprint ? 0.05 : 0.025);
      this.body.rotation.z = s * (p.sprint ? 0.03 : 0.018);
    } else {
      baseY = Math.sin(this.phase * 0.8) * 0.008;
      if (this.aiming) this.body.rotation.x = 0.04;
    }

    const pitch = clamp(p.pitch, -1.2, 1.2);
    const isKnife = this.weaponId === 'knife';
    const slash = Math.sin(this.attackAnim * Math.PI);

    this.gun.visible = !this.swimming && !(this.seated && p.seat === 0);
    if (!this.seated && !this.swimming) {
      const bobGun = moving ? Math.sin(this.phase * 2) * 0.02 : 0;
      if (isKnife) {
        this.armR.rotation.x = -1.24 + pitch * 0.35 - slash * 0.65;
        this.armR.rotation.y = -0.26 - slash * 0.55;
        this.elbowR.rotation.x = -0.48 + slash * 0.45;
        this.armL.rotation.x = -0.72 + s * swing * 0.25;
        this.armL.rotation.y = 0.26;
        this.elbowL.rotation.x = -0.62;
        this.gun.position.set(0.42 - slash * 0.16, 1.26 + bobGun - slash * 0.05, 0.50 + slash * 0.22);
        this.gun.rotation.set(-0.28 - pitch * 0.5 + slash * 0.75, 0.32 - slash * 0.65, -0.22 + slash * 0.55);
      } else if (this.aiming) {
        // Temiz nişan alma duruşu: silah omuz ve göz hizasında doğrudan ileri hizalanır.
        this.armR.rotation.x = -1.48 + pitch * 0.48;
        this.armR.rotation.y = -0.10;
        this.elbowR.rotation.x = -0.40;
        this.armL.rotation.x = -1.34 + pitch * 0.48;
        this.armL.rotation.y = 0.48;
        this.armL.rotation.z = -0.08;
        this.elbowL.rotation.x = -0.82;
        this.gun.position.set(0.30, 1.33 + bobGun * 0.35, 0.46 - slash * 0.05);
        this.gun.rotation.set(-pitch * 0.85 - slash * 0.10, -0.02, 0);
      } else {
        this.armR.rotation.x = -1.24 + pitch * 0.35 + s * swing * 0.08;
        this.armR.rotation.y = -0.12;
        this.elbowR.rotation.x = -0.50;
        this.armL.rotation.x = -1.16 + pitch * 0.35 - s * swing * 0.08;
        this.armL.rotation.y = 0.46;
        this.elbowL.rotation.x = -0.74;
        this.gun.position.set(0.34, 1.24 + bobGun, 0.44 - slash * 0.05);
        this.gun.rotation.set(-0.04 - pitch * 0.65 - slash * 0.10, -0.05, 0);
      }
    }

    if (this.crouch && !this.seated && !this.swimming) {
      this.legL.rotation.x = -1.05;
      this.legR.rotation.x = -0.95;
      this.kneeL.rotation.x = 1.65;
      this.kneeR.rotation.x = 1.6;
      baseY -= 0.36;
      this.body.rotation.x = 0.14;
    }

    if (this.seated) {
      this.legL.rotation.x = -1.32;
      this.legR.rotation.x = -1.28;
      this.kneeL.rotation.x = 1.4;
      this.kneeR.rotation.x = 1.32;
      if (p.seat === 0) {
        this.armL.rotation.x = -0.82;
        this.armR.rotation.x = -0.88;
        this.armL.rotation.y = 0.18;
        this.armR.rotation.y = -0.18;
        this.elbowL.rotation.x = -0.62;
        this.elbowR.rotation.x = -0.58;
      } else {
        this.armR.rotation.x = -1.28 + pitch * 0.35;
        this.armL.rotation.x = -1.18 + pitch * 0.35;
        this.armL.rotation.y = 0.44;
        this.elbowR.rotation.x = -0.52;
        this.elbowL.rotation.x = -0.74;
        this.gun.position.set(0.28, 1.24, 0.42);
        this.gun.rotation.set(-pitch * 0.7, 0, 0);
      }
      this.body.rotation.x = 0.08;
      baseY -= 0.79;
      this.root.rotation.z = 0;
    } else if (this.swimming) {
      this.body.rotation.x = 1.05;
      baseY += 0.15;
      this.legL.rotation.x = Math.sin(this.phase * 2) * 0.45;
      this.legR.rotation.x = -Math.sin(this.phase * 2) * 0.45;
      this.kneeL.rotation.x = 0.35 + Math.max(0, Math.sin(this.phase * 2)) * 0.35;
      this.kneeR.rotation.x = 0.35 + Math.max(0, -Math.sin(this.phase * 2)) * 0.35;
      this.armL.rotation.x = -0.5 + Math.sin(this.phase * 2) * 0.7;
      this.armR.rotation.x = -0.5 - Math.sin(this.phase * 2) * 0.7;
      this.elbowL.rotation.x = -0.3;
      this.elbowR.rotation.x = -0.3;
    }

    this.body.position.y = baseY;
  }

  dispose() {
    this.scene.remove(this.root);
    disposeRoot(this.root);
    this.protectRing.geometry.dispose();
    this.protectRing.material.dispose();
  }
}

class LocalRider {
  constructor(team, weaponId, vehicleType) {
    this.root = new THREE.Group();
    this.root.rotation.order = 'YXZ';
    this.rig = buildRig(team, weaponId);
    this.rig.gun.visible = false;
    this.baseY = -0.79;
    this.rig.body.position.y = this.baseY;
    this.root.add(this.rig.body);
    this.vehicleType = vehicleType;
    this.t = 0;
    this.lean = 0;
    this.poseSeat(vehicleType);
  }

  poseSeat(type) {
    const rig = this.rig;
    resetPose(rig);
    if (type === 'boat') {
      rig.legL.rotation.x = -1.15;
      rig.legR.rotation.x = -1.12;
      rig.kneeL.rotation.x = 1.3;
      rig.kneeR.rotation.x = 1.26;
      rig.armL.rotation.x = -0.56;
      rig.armR.rotation.x = -0.6;
      rig.armL.rotation.y = 0.22;
      rig.armR.rotation.y = -0.22;
      rig.elbowL.rotation.x = -0.72;
      rig.elbowR.rotation.x = -0.68;
      rig.body.rotation.x = 0.05;
    } else {
      rig.legL.rotation.x = -1.5;
      rig.legR.rotation.x = -1.48;
      rig.kneeL.rotation.x = 1.62;
      rig.kneeR.rotation.x = 1.6;
      rig.armL.rotation.x = -0.78;
      rig.armR.rotation.x = -0.8;
      rig.armL.rotation.y = 0.2;
      rig.armR.rotation.y = -0.2;
      rig.elbowL.rotation.x = -0.4;
      rig.elbowR.rotation.x = -0.36;
      rig.body.rotation.x = 0.12;
    }
  }

  ride(dt, speed, lean) {
    this.t += dt;
    const sp = clamp(Math.abs(speed) / 23, 0, 1.4);
    const bob = Math.sin(this.t * (6 + sp * 7)) * (0.008 + sp * 0.018);
    this.rig.body.position.y = this.baseY + bob;
    this.rig.body.rotation.x = (this.vehicleType === 'boat' ? 0.05 : 0.12) + sp * 0.04;

    const l = clamp(lean, -1, 1);
    this.lean = l;
    this.root.rotation.z = -l * 0.45;
    this.rig.body.rotation.z = -l * 0.12;
    this.rig.armL.rotation.y = 0.2 + l * 0.15;
    this.rig.armR.rotation.y = -0.2 + l * 0.15;
  }

  dispose() {
    disposeRoot(this.root);
  }
}

export class CharacterManager {
  constructor(scene) {
    this.scene = scene;
    this.characters = new Map();
    this.localRider = null;
  }

  triggerAttack(playerId) {
    const ch = this.characters.get(playerId);
    if (ch) ch.triggerAttack();
  }

  getVisualPos(id) {
    const ch = this.characters.get(id);
    if (!ch || !ch.root || !ch.root.visible) return null;
    const p = ch.root.position;
    return { x: p.x, y: p.y, z: p.z };
  }

  flashHit(id, head = false) {
    const ch = this.characters.get(id);
    if (ch) ch.flashHit(!!head);
  }

  update(players, localId, dt, localThirdPersonState = null, camPos = null, scoped = false) {
    const seen = new Set();
    const now = performance.now();
    // Normal bakışta 300m, dürbün açıkken 680m culling (draw call bütçesini korur).
    const maxVisD2 = scoped ? 680 * 680 : 300 * 300;
    for (const p of players) {
      if (p.id === localId) continue;
      seen.add(p.id);
      let ch = this.characters.get(p.id);
      if (!ch) {
        ch = new Character(this.scene, p);
        this.characters.set(p.id, ch);
      } else if (ch._flashUntil && now >= ch._flashUntil) {
        ch.clearHitFlash();
      }
      const corpseDone = !p.alive && !ch.wasAlive && ch.deathElapsed >= CORPSE_DURATION;
      if (corpseDone) {
        ch.root.visible = false;
        continue;
      }
      if (camPos) {
        const dx = p.x - camPos.x;
        const dz = p.z - camPos.z;
        const d2 = dx * dx + dz * dz;
        if (d2 > maxVisD2) {
          ch.root.visible = false;
          if (!p.alive) ch.deathElapsed += dt;
          continue;
        }
        const wantShadow = p.alive && d2 < 90 * 90;
        if (ch._shadowOn !== wantShadow) {
          ch._shadowOn = wantShadow;
          ch.root.traverse((o) => { if (o.isMesh) o.castShadow = wantShadow; });
        }
      }
      ch.root.visible = true;
      ch.update(p, dt);
    }
    if (localThirdPersonState && localId) {
      seen.add(localId);
      let ch = this.characters.get(localId);
      if (!ch) {
        ch = new Character(this.scene, { ...localThirdPersonState, id: localId, isLocal: true });
        this.characters.set(localId, ch);
      }
      ch.root.visible = true;
      ch.update({ ...localThirdPersonState, id: localId, isLocal: true }, dt);
    }
    for (const [id, ch] of this.characters) {
      if (!seen.has(id)) {
        ch.dispose();
        this.characters.delete(id);
      }
    }
  }

  showLocalRider(playerInfo, vehicleGroup, seat, vehicleType, anchor) {
    this.hideLocalRider();
    if (!vehicleGroup) return null;
    const rider = new LocalRider(playerInfo.team, playerInfo.weapon, vehicleType);
    const a = anchor && anchor.isVector3 ? anchor.clone() : new THREE.Vector3(
      (anchor && anchor.x) || 0,
      (anchor && anchor.y) || 0,
      (anchor && anchor.z) || 0,
    );
    rider.root.position.copy(a);
    rider.root.rotation.y = 0;
    rider.seat = seat === 0 ? 0 : 1;
    rider.vehicleType = vehicleType;
    rider.poseSeat(vehicleType);
    vehicleGroup.add(rider.root);
    this.localRider = rider;
    return rider;
  }

  updateLocalRiderRide(dt, speed, lean = 0) {
    if (!this.localRider) return;
    this.localRider.ride(dt, speed, lean);
  }

  hideLocalRider() {
    const rider = this.localRider;
    if (!rider) return;
    if (rider.root.parent) rider.root.parent.remove(rider.root);
    rider.dispose();
    this.localRider = null;
  }

  clear() {
    this.hideLocalRider();
    for (const ch of this.characters.values()) ch.dispose();
    this.characters.clear();
  }
}
