// Adanın görsel dünyası: arazi, su, gökyüzü, bitki örtüsü, yapılar ve bölgeler.
import * as THREE from '/vendor/three.module.js';
import { WORLD, TEAMS, clamp, smoothstep, dist2d } from '/shared/config.js';
import {
  ZONES, heightAt, terrainHeightAt, slopeAt, fbm, mulberry32,
  TREES, PALMS, ROCKS, BUSHES, GRASS, STRUCTURES,
} from '/shared/map.js';
import { createTextureLibrary, createEnvironmentMap, createGrassCardTexture, createLeafCardTexture, createWaterTextures } from './textures.js';
import { markReflective } from './ssr-lite.js';

const SUN_DIR = new THREE.Vector3(0.55, 0.72, 0.42).normalize();
const SUN_OFFSET = SUN_DIR.clone().multiplyScalar(260);
const SUN_COLOR = 0xfff6e3;
// Temiz, güneşli, göz yormayan Akdeniz/Redcoats gündüz paleti: açık görüş hattı ve berrak mavi gök.
const SKY_ZENITH = new THREE.Color(0x2867a8);
const SKY_MID = new THREE.Color(0x6ea8dc);
const SKY_HORIZON = new THREE.Color(0xcce2f2);
const HAZE_COLOR = new THREE.Color(0xc8e0f0);
const FOG_COLOR = 0xc8e0f0;
const ABOVE_FOG_DENSITY = 0.00024;
const UNDER_FOG_COLOR = 0x0d3f5e;

// Yakın çim halısı için dünya-kafesli hücre karma değeri (0..1).
function hashCell(ix, iz, salt) {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iz, 668265263) ^ Math.imul(salt, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

const NEAR_GRASS_CELL = 1.45;
const NEAR_GRASS_MAX = 420;
const NEAR_GRASS_ULTRA_MAX = 700;

function scaleGeometryUv(geo, su, sv) {
  const uv = geo.attributes.uv;
  if (!uv) return geo;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * su, uv.getY(i) * sv);
  uv.needsUpdate = true;
  return geo;
}

// Dünya-ölçekli UV'li temiz kutu (12 üçgen: ExtrudeGeometry bevel'e göre 18x daha hafif).
function createBevelBoxGeo(w, h, d, tile = 1) {
  const geo = new THREE.BoxGeometry(w, h, d);
  const pos = geo.attributes.position;
  const nor = geo.attributes.normal;
  const uv = geo.attributes.uv;
  for (let i = 0; i < pos.count; i++) {
    const ax = Math.abs(nor.getX(i));
    const ay = Math.abs(nor.getY(i));
    const az = Math.abs(nor.getZ(i));
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    let u;
    let v;
    if (ay >= ax && ay >= az) {
      u = x;
      v = z;
    } else if (ax >= az) {
      u = z;
      v = y;
    } else {
      u = x;
      v = y;
    }
    uv.setXY(i, u / tile, v / tile);
  }
  uv.needsUpdate = true;
  return geo;
}

function mergeNonIndexedGeometries(geos) {
  const nonIndexed = geos.map((g) => (g.index ? g.toNonIndexed() : g));
  let totalVerts = 0;
  for (const g of nonIndexed) totalVerts += g.attributes.position.count;
  const pos = new Float32Array(totalVerts * 3);
  const norm = new Float32Array(totalVerts * 3);
  const uv = new Float32Array(totalVerts * 2);
  let vOffset = 0;
  for (const g of nonIndexed) {
    g.computeVertexNormals();
    const pAttr = g.attributes.position;
    const nAttr = g.attributes.normal;
    const uAttr = g.attributes.uv;
    pos.set(pAttr.array, vOffset * 3);
    if (nAttr) norm.set(nAttr.array, vOffset * 3);
    if (uAttr) uv.set(uAttr.array, vOffset * 2);
    vOffset += pAttr.count;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return out;
}

// 2 çapraz karttan oluşan hafif çim tutamı (8 üçgen/tutam: 36 -> 8 = 4.5x daha hafif).
// İki yüz ayrı ön-yüz üçgenleriyle yazılır ki DoubleSide arka yüz normalini -Y'ye çevirip karartmasın.
function createGrassCardGeo() {
  const W = 0.62;
  const H = 0.6;
  const pos = [];
  const nor = [];
  const uv = [];
  const idx = [];
  const angles = [0.25, Math.PI / 2 + 0.25];
  for (const ang of angles) {
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    const base = pos.length / 3;
    const hw = W * 0.5;
    const tw = W * 0.34;
    pos.push(-hw * ca, 0, -hw * sa);
    pos.push(hw * ca, 0, hw * sa);
    pos.push(-tw * ca, H, -tw * sa);
    pos.push(tw * ca, H, tw * sa);
    for (let k = 0; k < 4; k++) nor.push(0, 1, 0);
    uv.push(0, 0, 1, 0, 0, 1, 1, 1);
    idx.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
    idx.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeBoundingSphere();
  return geo;
}

function createLeafCardGeo() {
  // Üç düzlemin çapraz kesişimi: her yönden dolgun görünen alpha-testli yaprak kümesi.
  const pos = [];
  const nor = [];
  const uv = [];
  const idx = [];
  const angles = [0, Math.PI / 3, (2 * Math.PI) / 3];
  for (const ang of angles) {
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    const base = pos.length / 3;
    const corners = [
      [-0.5, -0.5, 0, 0],
      [0.5, -0.5, 1, 0],
      [0.5, 0.5, 1, 1],
      [-0.5, 0.5, 0, 1],
    ];
    for (const [x, y, u, v] of corners) {
      pos.push(x * ca, y, -x * sa);
      nor.push(sa, 0, ca);
      uv.push(u, v);
    }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeBoundingSphere();
  return geo;
}

function createSculptedTreeTrunkGeo() {
  // Tabanı kök çıkıntılı, gövdesi hafif kıvrımlı ve üst kısmında 3 ana dal çatallanan ağaç gövdesi
  const trunk = new THREE.CylinderGeometry(0.15, 0.38, 1.0, 7, 3);
  trunk.translate(0, 0.5, 0);
  const pos = trunk.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i);
    const y = pos.getY(i);
    let z = pos.getZ(i);
    const ang = Math.atan2(z, x);
    // Kök tabanı genişlemesi ve 5 oluklu kök sırtı
    if (y < 0.28) {
      const rootT = 1 - y / 0.28;
      const flute = 1 + rootT * (0.38 + 0.26 * Math.cos(ang * 5));
      x *= flute;
      z *= flute;
    }
    // Gövde boyunca hafif doğal kıvrım ve kabuk pürüzü
    const bendX = Math.sin(y * Math.PI * 1.1) * 0.035;
    const bendZ = Math.cos(y * Math.PI * 0.9) * 0.025;
    const barkRipple = 1 + 0.05 * Math.sin(ang * 4 + y * 9);
    pos.setXYZ(i, x * barkRipple + bendX, y, z * barkRipple + bendZ);
  }

  const parts = [trunk];
  const branchSpecs = [
    { y: 0.48, yaw: 0.4, tilt: 0.72, len: 0.44, rTop: 0.05, rBot: 0.11 },
    { y: 0.61, yaw: 2.5, tilt: 0.68, len: 0.42, rTop: 0.045, rBot: 0.10 },
    { y: 0.74, yaw: 4.5, tilt: 0.64, len: 0.36, rTop: 0.04, rBot: 0.085 },
  ];
  for (const b of branchSpecs) {
    const br = new THREE.CylinderGeometry(b.rTop, b.rBot, b.len, 5, 1);
    br.translate(0, b.len * 0.5, 0);
    br.rotateZ(b.tilt);
    br.rotateY(b.yaw);
    br.translate(0, b.y, 0);
    parts.push(br);
  }
  return scaleGeometryUv(mergeNonIndexedGeometries(parts), 2.0, 5.5);
}

function createSculptedPineBoughGeo() {
  // Etekleri sarkık dallı, katmanlı çam ibresi konisi
  const cone = new THREE.ConeGeometry(1, 1, 9, 2);
  cone.translate(0, 0.5, 0);
  const pos = cone.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i);
    let y = pos.getY(i);
    let z = pos.getZ(i);
    const r = Math.hypot(x, z);
    if (r > 0.001) {
      const ang = Math.atan2(z, x);
      const lobe = Math.cos(ang * 7) * 0.14 + Math.sin(ang * 5 + y * 6) * 0.07;
      const radialScale = 1 + lobe * (1 - y * 0.45);
      x *= radialScale;
      z *= radialScale;
      // Alt dal uçlarının doğal sarkması
      if (y < 0.25) {
        y -= Math.max(0, Math.cos(ang * 7)) * 0.09 * (1 - y / 0.25);
      }
    }
    pos.setXYZ(i, x, y, z);
  }
  cone.computeVertexNormals();
  return scaleGeometryUv(cone, 8.0, 2.6);
}

function createSculptedCanopyGeo(seed = 1) {
  // Küresel balon yerine yaprak kümeli organik ağaç tacı geometrisi (80 üçgen: 4x daha hafif)
  const geo = new THREE.IcosahedronGeometry(1, 1);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const clump = 1
      + 0.13 * Math.sin(x * 3.8 + seed * 1.7) * Math.cos(z * 3.6 - seed)
      + 0.08 * Math.cos(y * 4.5 + x * 2.4 + seed * 2.3)
      + 0.05 * Math.sin((x + y + z) * 5.2);
    // Alt kısmı hafif basık, üst kısmı kabarık yaprak kubbesi
    const yScale = y < 0 ? 0.78 : 0.96;
    pos.setXYZ(i, x * clump, y * clump * yScale, z * clump);
  }
  geo.computeVertexNormals();
  return scaleGeometryUv(geo, 3.0, 3.0);
}

function createSculptedPalmTrunkGeo() {
  // Boğumlu, hafif kıvrımlı tropikal palmiye gövdesi + hindistancevizi salkımı
  const trunk = new THREE.CylinderGeometry(0.13, 0.32, 1.0, 7, 7);
  trunk.translate(0, 0.5, 0);
  const pos = trunk.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const ring = 1 + 0.075 * Math.sin(y * Math.PI * 28);
    const rootFlare = y < 0.14 ? 1 + (1 - y / 0.14) * 0.26 : 1;
    const curveX = Math.sin(y * Math.PI) * 0.045;
    pos.setXYZ(i, x * ring * rootFlare + curveX, y, z * ring * rootFlare);
  }
  const parts = [trunk];
  for (let c = 0; c < 3; c++) {
    const a = (c / 3) * Math.PI * 2;
    const nut = new THREE.IcosahedronGeometry(0.14, 0);
    nut.translate(Math.cos(a) * 0.13, 0.96, Math.sin(a) * 0.13);
    parts.push(nut);
  }
  return scaleGeometryUv(mergeNonIndexedGeometries(parts), 2.0, 9.0);
}

function createSculptedPalmFrondGeo() {
  // Yay gibi kıvrılan ve yanlara V-kesitli açılan gerçekçi palmiye yaprağı
  const geo = new THREE.BoxGeometry(0.76, 0.05, 3.6, 2, 1, 5);
  geo.translate(0, 0, 1.8);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const t = clamp(z / 3.6, 0, 1);
    // Kökte dar, ortada geniş, uçta sivri yaprak profili
    const widthProfile = Math.sin(Math.pow(t, 0.65) * Math.PI) * 1.15 + (1 - t) * 0.15;
    // Yerçekimiyle aşağı doğru yay çizmesi
    const archY = Math.sin(t * Math.PI * 0.75) * 0.55 - t * t * 1.25;
    // Orta damardan yanlara doğru V-eğimi
    const vDrop = -Math.abs(x) * 0.35 * Math.sin(t * Math.PI);
    pos.setXYZ(i, x * widthProfile, y + archY + vDrop, z);
  }
  geo.computeVertexNormals();
  // Yaprak dokusu: u genişlik boyunca orta damar ortada, v yaprak boyu (3 karo).
  return scaleGeometryUv(geo, 1.0, 3.0);
}

function createSculptedRockGeo(variant = 0) {
  // 80 yüzeyli katmanlı kaya geometrisi + normalMap ile 4x daha hızlı vertex geçişi
  const geo = new THREE.IcosahedronGeometry(1, 1);
  const pos = geo.attributes.position;
  const uv = new Float32Array(pos.count * 2);
  const s1 = 1.7 + variant * 1.31;
  const s2 = 2.9 - variant * 0.73;

  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i);
    let y = pos.getY(i);
    let z = pos.getZ(i);

    // Katmanlı kaya terasları (strata) ve köşeli kırık yüzeyler
    const strata = Math.sin(y * 5.5 + s1) * 0.08;
    const ridge1 = Math.cos(x * 3.4 + z * 2.8 + s2) * 0.14;
    const ridge2 = Math.sin((x - z) * 4.2 + y * 3.1 + s1) * 0.09;
    const crag = 0.88 + strata + ridge1 + ridge2;

    x *= crag;
    z *= crag;
    y *= 0.86 + ridge1 * 0.5;

    // Kayanın alt kısmını genişletip aşağı uzat ki yamaçlarda asla havada kalmasın
    if (y < -0.15) {
      y = Math.max(-0.78, y * 1.12);
      x *= 1.04;
      z *= 1.04;
    }

    // Yatay yarıçapı <= 0.99 ile sınırla ki çarpışma silindiriyle %100 örtüşsün
    const hr = Math.hypot(x, z);
    if (hr > 0.99) {
      x = (x / hr) * 0.99;
      z = (z / hr) * 0.99;
    }

    pos.setXYZ(i, x, y, z);
    uv[i * 2] = (x + z) * 0.72 + 0.5;
    uv[i * 2 + 1] = y * 0.8 + 0.5;
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.computeVertexNormals();
  return geo;
}

export class World {
  constructor(scene, renderer, textureLibrary = null) {
    this.scene = scene;
    this.renderer = renderer;
    this.time = 0;
    this.quality = 'normal';
    this.zoneVisuals = new Map();
    this.zoneOwners = new Map();
    this.treeMeshes = [];
    this.palmMeshes = [];
    this.bushMeshes = [];
    this.grassMesh = null;
    this.pointLights = [];
    this.geoCache = new Map();
    this.leafCards = null;
    this.csm = null;
    this.csmEnabled = false;
    this.csmMaterials = new WeakSet();
    this._appliedCascades = undefined;
    this._sunHasFocus = false;
    this._sunLastFocus = new THREE.Vector3();
    this._nearJob = null;
    this._nearMatrices = null;
    this._nearColors = null;

    const maxAniso = Math.min(16, renderer?.capabilities?.getMaxAnisotropy?.() || 8);
    this.maxAniso = maxAniso;
    const lib = textureLibrary || createTextureLibrary(maxAniso);
    this.texSource = lib.source || 'procedural';
    this.texSets = lib.sets;
    this.macroMap = lib.macroMap;
    this.detailMap = lib.detailMap;

    // Gökyüzü paletinden üretilen IBL: yüzeylerde gökyüzü yansıması ve yumuşak dolgu ışığı.
    this.envMap = createEnvironmentMap(renderer, SUN_DIR);
    if (this.envMap) {
      this.scene.environment = this.envMap;
      this.scene.environmentIntensity = 0.62;
    }

    this.materialCache = new Map();
    // Açık Redcoats görüş hattı (250m+ net silüet) ve önceden ayrılmış su altı sisi (kare başı alloc yok).
    this.aboveFog = new THREE.FogExp2(FOG_COLOR, ABOVE_FOG_DENSITY);
    this.underFog = new THREE.Fog(UNDER_FOG_COLOR, 1, 85);
    this.aboveBg = new THREE.Color(FOG_COLOR);
    this.underBg = new THREE.Color(UNDER_FOG_COLOR);
    this._isUnderwater = false;
    this.scene.fog = this.aboveFog;
    this.scene.background = this.aboveBg;

    this.setupLights();
    this.buildSky();
    this.buildTerrain();
    this.buildWater();
    this.buildProps();
    this.buildStructures();
    this.buildDock();
    this.buildZoneVisuals();
    // Metal dokulu opak yüzeyler SSR yansıma maskesine dahil edilir.
    this.scene.traverse((o) => {
      if (!o.isMesh || !o.material || o.material.transparent) return;
      if (o.material.userData && o.material.userData.textureKind === 'metal') markReflective(o);
    });
  }

  material(color, texture = null, extra = {}) {
    const flat = extra.flatShading ?? false;
    const set = texture ? this.texSets[texture] : null;
    const normalScale = extra.normalScale ?? 1;
    const roughness = extra.roughness ?? (set ? 1 : 0.86);
    const metalness = extra.metalness ?? (set ? 1 : 0.04);
    const aoMapIntensity = extra.aoMapIntensity ?? 0.85;
    const side = extra.side ?? THREE.FrontSide;
    const vertexColors = extra.vertexColors ?? false;
    const transparent = extra.transparent ?? false;
    const alphaTest = extra.alphaTest ?? 0;
    const key = `m:${color}:${texture || 'none'}:${roughness}:${metalness}:${extra.emissive || 0}:${extra.emissiveIntensity ?? 0.8}:${flat}:${normalScale}:${aoMapIntensity}:${side}:${vertexColors}:${transparent}:${alphaTest}`;
    if (this.materialCache.has(key)) return this.materialCache.get(key);
    // Doku nötr-orta tonlu olduğundan yapı rengi hafifçe açılır; asıl ton ve doku detayı korunur.
    const tintedColor = set ? new THREE.Color(color).lerp(new THREE.Color(0xffffff), 0.05) : color;
    const params = {
      color: tintedColor,
      roughness,
      metalness,
      flatShading: flat,
      dithering: true,
      side,
      vertexColors,
      transparent,
      alphaTest,
    };
    if (set) {
      params.map = set.map;
      params.normalMap = set.normalMap;
      params.normalScale = new THREE.Vector2(normalScale, normalScale);
      params.roughnessMap = set.ormMap;
      params.metalnessMap = set.ormMap;
      params.aoMap = set.ormMap;
      params.aoMapIntensity = aoMapIntensity;
    }
    if (extra.emissive) {
      params.emissive = new THREE.Color(extra.emissive);
      params.emissiveIntensity = extra.emissiveIntensity ?? 0.8;
    }
    const mat = new THREE.MeshStandardMaterial(params);
    mat.userData.textureKind = texture || null;
    this.materialCache.set(key, mat);
    return mat;
  }

  // Belirli bir doku seti için PBR malzeme (props ve özel geometriler).
  pbrMaterial(kind, opts = {}) {
    const set = this.texSets[kind];
    const color = opts.color ?? 0xffffff;
    const roughness = opts.roughness ?? 1;
    const metalness = opts.metalness ?? 1;
    const normalScale = opts.normalScale ?? 1;
    const aoMapIntensity = opts.aoMapIntensity ?? 0.85;
    const side = opts.side ?? THREE.FrontSide;
    const vertexColors = opts.vertexColors ?? false;
    const transparent = opts.transparent ?? false;
    const alphaTest = opts.alphaTest ?? 0;
    // uniqueKey: aynı parametrelerle farklı bölge/yüzeylere özel (renkleri
    // sonradan değişecek) materyal kopyası almak için.
    const uniqueKey = opts.uniqueKey ?? '';
    const key = `pbr:${kind}:${color}:${roughness}:${metalness}:${normalScale}:${aoMapIntensity}:${side}:${vertexColors}:${transparent}:${alphaTest}:${uniqueKey}`;
    if (this.materialCache.has(key)) return this.materialCache.get(key);
    const mat = new THREE.MeshStandardMaterial({
      color,
      roughness,
      metalness,
      map: set.map,
      normalMap: set.normalMap,
      normalScale: new THREE.Vector2(normalScale, normalScale),
      roughnessMap: set.ormMap,
      metalnessMap: set.ormMap,
      aoMap: set.ormMap,
      aoMapIntensity,
      side,
      vertexColors,
      transparent,
      alphaTest,
      dithering: true,
    });
    mat.userData.textureKind = kind;
    this.materialCache.set(key, mat);
    return mat;
  }

  // Takım rengini boyanmış kumaş gibi soldurur. Bayrak/çadır gibi geniş
  // yüzeylerde ham doygun rengin "oyuncak" görünmesini engeller.
  weatheredHex(color, amount = 0.2) {
    const c = new THREE.Color(color).lerp(new THREE.Color(0x8f8a7c), amount);
    c.multiplyScalar(0.93);
    return c.getHex();
  }

  setupLights() {
    // Temiz gök-zemin dolgusu ve net güneş kontrastı: kırmızı/mavi askerler zeytin çayırda anında ayrışır.
    const hemi = new THREE.HemisphereLight(0xc8e3ff, 0x55683d, 0.62);
    this.scene.add(hemi);
    this.hemi = hemi;

    // Parlak, sıcak-doğal öğle sonrası güneşi (1024 keskin gölge haritası, ultra'da 2048).
    const sun = new THREE.DirectionalLight(SUN_COLOR, 2.45);
    sun.castShadow = true;
    sun.shadow.mapSize.set(1024, 1024);
    sun.shadow.camera.left = -75;
    sun.shadow.camera.right = 75;
    sun.shadow.camera.top = 75;
    sun.shadow.camera.bottom = -75;
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 520;
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.45;
    sun.shadow.radius = 1.8;
    sun.position.copy(SUN_OFFSET);
    this.scene.add(sun);
    this.scene.add(sun.target);
    this.sun = sun;

    // Gölgesiz serin dolgu: güneşe bakan yüzlerin dışındaki kütleleri toparlar.
    const fill = new THREE.DirectionalLight(0x9dbdd9, 0.18);
    fill.position.set(-130, 90, -150);
    this.scene.add(fill);
    this.fill = fill;
    this.shadowExtent = 75;
    this.flagTimer = 0;
  }

  // Ultra kalitede güneş gölgeleri cascade haritalarıyla (CSM) hesaplanır.
  async setupCascadedShadows(camera) {
    if (this.csm) return;
    const { CSM } = await import('/vendor/jsm/csm/CSM.js');
    const csm = new CSM({
      camera,
      parent: this.scene,
      cascades: 2,
      maxFar: 900,
      mode: 'practical',
      shadowMapSize: 1536,
      lightDirection: SUN_DIR.clone().negate(),
      lightIntensity: 2.45,
      lightNear: 1,
      lightFar: 1400,
      lightMargin: 140,
      shadowBias: -0.00035,
    });
    for (const light of csm.lights) {
      light.color.set(SUN_COLOR);
      light.shadow.normalBias = 0.45;
      light.shadow.radius = 2.2;
    }
    this.csm = csm;
    this._appliedCascades = csm.cascades;
    // CSM kendi yönlü ışıklarını sahneler; eski güneş/dolgu çift ışık ve çift
    // gölge üretmemesi için devre dışı bırakılır (IBL + yarım küre ışığı dolguyu korur).
    this.sun.visible = false;
    if (this.fill) this.fill.visible = false;
    this.applyCascadedMaterials(this.scene);
    if (this.isCsmQuality(this.quality)) {
      this.setCascadedShadowsEnabled(true);
    } else {
      this.setCascadedShadowsEnabled(false);
    }
  }

  isCsmQuality(level = this.quality) {
    return level === 'ultra';
  }

  // Yeni eklenen (araç/karakter) standart materyallere de CSM'yi uygular.
  applyCascadedMaterials(root) {
    const csm = this.csm;
    if (!csm) return;
    const install = (mat) => {
      if (!mat || !mat.isMeshStandardMaterial || this.csmMaterials.has(mat)) return;
      this.csmMaterials.add(mat);
      const prev = mat.onBeforeCompile;
      csm.setupMaterial(mat);
      const hook = mat.onBeforeCompile;
      if (typeof prev === 'function') {
        mat.onBeforeCompile = (shader, renderer) => {
          hook(shader, renderer);
          prev(shader, renderer);
        };
      }
      mat.needsUpdate = true;
    };
    root.traverse((o) => {
      if (!o.material) return;
      if (Array.isArray(o.material)) o.material.forEach(install);
      else install(o.material);
    });
  }

  // Gölge kamerasının kapsama alanını değiştirir. Menüde tüm ada, oyunda ise
  // oyuncunun çevresi gölgelenir; aynı 1024 harita (ultra'da 2048) yeniden
  // ayrılmaz, sadece projeksiyon güncellenir (ek bellek yok).
  setShadowExtent(extent) {
    if (Math.abs(this.shadowExtent - extent) < 1) return;
    this.shadowExtent = extent;
    const cam = this.sun.shadow.camera;
    cam.left = -extent;
    cam.right = extent;
    cam.top = extent;
    cam.bottom = -extent;
    cam.far = 260 + extent * 2 + 120;
    cam.updateProjectionMatrix();
  }

  skyCloudOctaves(level = this.quality) {
    if (level === 'lowest') return 1;
    if (level === 'low') return 2;
    if (level === 'ultra') return 4;
    return 3;
  }

  buildSky() {
    const geo = new THREE.SphereGeometry(100, 24, 16);
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: true,
      depthFunc: THREE.LessEqualDepth,
      fog: false,
      defines: {
        CLOUD_OCTAVES: this.skyCloudOctaves(this.quality),
      },
      uniforms: {
        zenithColor: { value: SKY_ZENITH },
        midColor: { value: SKY_MID },
        horizonColor: { value: SKY_HORIZON },
        hazeColor: { value: HAZE_COLOR },
        sunDir: { value: SUN_DIR },
        uTime: { value: 0 },
      },
      vertexShader: `
        varying vec3 vDir;
        void main() {
          vDir = position;
          // Yalnızca yönelimi kullanıp z=w yaparak göğü sonsuz uzaklığa sabitler;
          // opak arazi sonrası çizildiğinde erken-Z gökyüzü piksellerinin yarısını atlar.
          vec3 rotated = mat3(viewMatrix) * position;
          vec4 clip = projectionMatrix * vec4(rotated, 1.0);
          gl_Position = clip.xyww;
        }
      `,
      fragmentShader: `
        uniform vec3 zenithColor;
        uniform vec3 midColor;
        uniform vec3 horizonColor;
        uniform vec3 hazeColor;
        uniform vec3 sunDir;
        uniform float uTime;
        varying vec3 vDir;

        float hash21(vec2 p) {
          p = fract(p * vec2(123.34, 456.21));
          p += dot(p, p + 45.32);
          return fract(p.x * p.y);
        }
        float vnoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          float a = hash21(i);
          float b = hash21(i + vec2(1.0, 0.0));
          float c = hash21(i + vec2(0.0, 1.0));
          float d = hash21(i + vec2(1.0, 1.0));
          return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
        }
        #ifndef CLOUD_OCTAVES
          #define CLOUD_OCTAVES 4
        #endif
        float fbmCloud(vec2 p) {
          float s = 0.0;
          float a = 0.5;
          mat2 m = mat2(1.6, 1.2, -1.2, 1.6);
          for (int i = 0; i < CLOUD_OCTAVES; i++) {
            s += a * vnoise(p);
            p = m * p + vec2(11.7, 3.1);
            a *= 0.5;
          }
          return s;
        }

        void main() {
          vec3 dir = normalize(vDir);
          float h = clamp(dir.y, -1.0, 1.0);
          // Uc duraklı gradyan: sıcak ufuk -> tozlu orta mavi -> zenit.
          float up = clamp(h, 0.0, 1.0);
          vec3 col = mix(horizonColor, midColor, smoothstep(0.0, 0.34, up));
          col = mix(col, zenithColor, smoothstep(0.22, 0.9, up));
          // Ufukta asılı sıcak pus bandı.
          float hazeBand = exp(-max(h, 0.0) * 7.5);
          col = mix(col, hazeColor, hazeBand * 0.62);
          if (h < 0.0) {
            col = mix(hazeColor, hazeColor * 0.82, clamp(-h * 3.0, 0.0, 1.0));
          }

          // Güneş çekirdeği ve geniş sıcak hale.
          float sunAmt = max(dot(dir, sunDir), 0.0);
          col += vec3(1.0, 0.86, 0.62) * pow(sunAmt, 900.0) * 2.2;
          col += vec3(1.0, 0.78, 0.5) * pow(sunAmt, 24.0) * 0.2;
          col += vec3(1.0, 0.72, 0.42) * pow(sunAmt, 4.0) * 0.09;

          // Yumuşak bulut katmanı: düzlem projeksiyonlu fbm, güneşe göre aydınlanır.
          if (h > 0.012) {
            vec2 cuv = dir.xz / (h + 0.16);
            vec2 drift = vec2(uTime * 0.006, uTime * 0.0025);
            float n = fbmCloud(cuv * 0.85 + drift);
            float n2 = fbmCloud(cuv * 0.42 - drift * 0.6 + vec2(4.3, 7.9));
            float dens = n * 0.62 + n2 * 0.5;
            float cover = smoothstep(0.52, 0.78, dens);
            float horizonFade = smoothstep(0.012, 0.16, h);
            float lit = 0.55 + 0.45 * pow(sunAmt, 3.0);
            vec3 shadeCol = mix(vec3(0.62, 0.63, 0.66), vec3(0.86, 0.84, 0.80), n2);
            vec3 cloudCol = mix(shadeCol, vec3(1.0, 0.95, 0.86), lit * (0.35 + 0.5 * cover));
            col = mix(col, cloudCol, cover * horizonFade * 0.82);
          }

          // 8-bit bantlaşmayı kırmak için çok hafif dither.
          float dither = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
          gl_FragColor = vec4(max(col, 0.0) + dither / 255.0, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });
    const sky = new THREE.Mesh(geo, mat);
    sky.frustumCulled = false;
    // Opak geometriden (0) sonra, şeffaf sudan (2) önce çiz: erken-Z ile %50+ gök pikseli atlanır.
    sky.renderOrder = 1;
    this.scene.add(sky);
    this.sky = sky;
    this.skyMat = mat;
  }

  buildTerrain() {
    const size = WORLD.size;
    // 9.4 m ızgara (1500 / 160): 51k üçgen ile normal/detay dokusunu korurken 4x hafif.
    const segments = 160;
    const geo = new THREE.PlaneGeometry(size, size, segments, segments);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.attributes.position;
    const uv = geo.attributes.uv;
    const colors = new Float32Array(pos.count * 3);
    const zoneWeights = new Float32Array(pos.count);

    // Vertex renkleri temiz beyaz tutulur (çamurlu çarpma yok); bölge toprak aşınması
    // aZone özniteliğiyle doğrudan fragment shader'da sıcak toprak olarak harmanlanır.
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      const h = terrainHeightAt(x, z);
      pos.setY(i, h);
      uv.setXY(i, x / 10, z / 10);
      let zoneWeight = 0;
      for (const zone of ZONES) {
        const d = dist2d(x, z, zone.x, zone.z);
        if (d < zone.radius * 1.1) {
          zoneWeight = Math.max(zoneWeight, 1 - smoothstep(zone.radius * 0.45, zone.radius * 1.1, d));
        }
      }
      zoneWeights[i] = zoneWeight * smoothstep(2.0, 5.0, h);
      colors[i * 3] = 1;
      colors[i * 3 + 1] = 1;
      colors[i * 3 + 2] = 1;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.setAttribute('aZone', new THREE.BufferAttribute(zoneWeights, 1));
    geo.computeVertexNormals();

    // Saf mat arazi materyali: çamurlu albedo/ORM/normal haritaları yok; keskin çayır dokusu shader'da üretilir.
    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.94,
      metalness: 0.0,
      dithering: true,
    });
    // Redcoats tarzı temiz, bütünlüklü güneşli çayır shader'ı: 3.0 m kıyı kumu geçişi,
    // en yüksek tepelere kadar (h=55m) grileşmeyen yemyeşil çayır, yalnızca dik uçurumlarda kaya,
    // 55 m sonrası yumuşak sönümlenen keskin prosedürel çim yaprağı mikro detayı (CSM + gölge uyumlu).
    const macroMap = this.macroMap;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uMacroMap = { value: macroMap };
      shader.uniforms.uSunDir = { value: SUN_DIR };
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
          attribute float aZone;
          varying vec3 vTerrainWorldPos;
          varying vec3 vTerrainWorldNorm;
          varying float vTerrainDist;
          varying float vTerrainZone;`,
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          vec4 tWorldPos = modelMatrix * vec4(transformed, 1.0);
          vTerrainWorldPos = tWorldPos.xyz;
          vTerrainWorldNorm = normalize(mat3(modelMatrix) * objectNormal);
          vTerrainDist = length(cameraPosition - tWorldPos.xyz);
          vTerrainZone = aZone;`,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
          uniform sampler2D uMacroMap;
          uniform vec3 uSunDir;
          varying vec3 vTerrainWorldPos;
          varying vec3 vTerrainWorldNorm;
          varying float vTerrainDist;
          varying float vTerrainZone;

          float terrainHash(vec2 p) {
            vec3 p3 = fract(vec3(p.xyx) * 0.1031);
            p3 += dot(p3, p3.yzx + 33.33);
            return fract((p3.x + p3.y) * p3.z);
          }
          float terrainNoise(vec2 p) {
            vec2 i = floor(p);
            vec2 f = fract(p);
            vec2 u = f * f * (3.0 - 2.0 * f);
            return mix(
              mix(terrainHash(i), terrainHash(i + vec2(1.0, 0.0)), u.x),
              mix(terrainHash(i + vec2(0.0, 1.0)), terrainHash(i + vec2(1.0, 1.0)), u.x),
              u.y
            );
          }`,
        )
        .replace(
          '#include <map_fragment>',
          `float h = vTerrainWorldPos.y;
          vec3 wNorm = normalize(vTerrainWorldNorm);
          float slope = 1.0 - clamp(wNorm.y, 0.0, 1.0);
          float sunFacing = clamp(dot(wNorm, normalize(uSunDir)), 0.0, 1.0);
          float directionalLighting = clamp(wNorm.y * 0.65 + 0.35, 0.45, 1.0);

          // Geniş ölçekli yumuşak makro çayır kırılması (düşük frekans, sıfır çamur).
          vec3 macroTex = texture2D(uMacroMap, vTerrainWorldPos.xz * 0.0042 + vec2(0.37, 0.61)).rgb;
          float macroLum = dot(macroTex, vec3(0.299, 0.587, 0.114));
          vec3 macroTex2 = texture2D(uMacroMap, vTerrainWorldPos.xz * 0.0135 + vec2(-0.21, 0.43)).rgb;
          float macroBroad = dot(macroTex2, vec3(0.299, 0.587, 0.114));
          float macroMix = clamp(macroLum * 0.65 + macroBroad * 0.35, 0.0, 1.0);

          // Linear renk uzayı (sRGB^2.2) — Redcoats tarzı canlı, temiz, bütünlüklü Akdeniz çayırı.
          vec3 wetSand = vec3(0.30, 0.22, 0.095);
          vec3 warmSand = vec3(0.70, 0.53, 0.24);
          vec3 meadowShade = vec3(0.082, 0.195, 0.032);
          vec3 meadowBase = vec3(0.145, 0.305, 0.048);
          vec3 meadowSun = vec3(0.225, 0.405, 0.072);
          vec3 crestMeadow = vec3(0.245, 0.415, 0.082);
          vec3 beatenEarth = vec3(0.32, 0.225, 0.10);
          vec3 trailEarth = vec3(0.27, 0.195, 0.092);
          vec3 rockLight = vec3(0.36, 0.34, 0.295);
          vec3 rockDark = vec3(0.21, 0.20, 0.172);

          // 1) Su altı ıslak kum -> sıcak altın kıyı kumu (3.0 m yumuşak kıyı bandı).
          vec3 shoreCol = mix(wetSand, warmSand, smoothstep(-1.0, 1.4, h));

          // 2) Kıyıdan (h >= 2.8 m) en yüksek tepelere (h = 55 m) kadar bütünlüklü yeşil çayır — gri tepe yok!
          float sunWarm = smoothstep(0.25, 0.90, sunFacing);
          vec3 meadowCol = mix(meadowShade, meadowBase, smoothstep(0.18, 0.60, macroMix * 0.72 + sunWarm * 0.28));
          meadowCol = mix(meadowCol, meadowSun, smoothstep(0.50, 0.88, macroMix * 0.56 + sunWarm * 0.44));
          // Yüksek tepelerde gri yerine hafif sıcak güneşli çayır açıklığı.
          float crestWarm = smoothstep(18.0, 50.0, h) * smoothstep(0.15, 0.78, sunFacing);
          meadowCol = mix(meadowCol, crestMeadow, crestWarm * 0.30);
          // Vadi ve eğimlerde sakin zeytin derinliği.
          meadowCol = mix(meadowCol, meadowShade, smoothstep(0.14, 0.36, slope) * 0.24);

          float shoreToMeadow = smoothstep(2.8 - 1.5, 2.8 + 1.5, h + (macroLum - 0.5) * 0.8);
          vec3 terrainCol = mix(shoreCol, meadowCol, shoreToMeadow);

          // 3) Ele geçirme bölgelerinde yumuşak çiğnenmiş toprak ve orta patikalarda hafif iz.
          float zoneDirt = clamp(vTerrainZone * (0.34 + 0.20 * macroBroad), 0.0, 0.46) * shoreToMeadow;
          terrainCol = mix(terrainCol, mix(beatenEarth * 0.92, beatenEarth * 1.12, macroLum), zoneDirt);
          float trailMask = smoothstep(0.30, 0.55, slope) * smoothstep(2.8, 5.5, h) * (0.20 + 0.14 * macroBroad);
          terrainCol = mix(terrainCol, trailEarth, trailMask);

          // 4) Temiz kireçtaşı kaya YALNIZCA gerçekten dik uçurumlarda (slope > 0.56..0.78).
          float cliffMask = smoothstep(0.56, 0.78, slope);
          vec3 rockCol = mix(rockDark, rockLight, clamp(macroMix * 0.85 + 0.12, 0.0, 1.0));
          terrainCol = mix(terrainCol, rockCol, cliffMask);

          // 5) Yakın mesafe keskin prosedürel çim yaprağı mikro detayı (55 m sonrası yumuşakça sönümlenir).
          float detailFade = 1.0 - smoothstep(18.0, 55.0, vTerrainDist);
          float microDetail = 1.0;
          if (detailFade > 0.01) {
            float tuft = terrainNoise(vTerrainWorldPos.xz * 1.35);
            vec2 rotA = mat2(0.80, -0.60, 0.60, 0.80) * vTerrainWorldPos.xz;
            vec2 rotB = mat2(0.36, 0.93, -0.93, 0.36) * vTerrainWorldPos.xz;
            float bladeA = terrainNoise(rotA * vec2(6.8, 2.9));
            float bladeB = terrainNoise(rotB * vec2(11.5, 4.8));
            float bladeCrisp = smoothstep(0.26, 0.74, bladeA * 0.58 + bladeB * 0.42);
            float fineGrain = (bladeCrisp * 0.68 + tuft * 0.32) - 0.5;
            float grassStrength = shoreToMeadow * (1.0 - cliffMask);
            float sandRipple = sin(vTerrainWorldPos.x * 2.2 + vTerrainWorldPos.z * 1.7 + tuft * 2.4) * 0.025;
            float microAmp = mix(0.08, 0.22, grassStrength);
            microDetail = 1.0 + (fineGrain * microAmp + sandRipple * (1.0 - shoreToMeadow)) * detailFade;
            vec3 bladeTint = mix(vec3(0.94, 0.99, 0.89), vec3(1.07, 1.06, 0.91), bladeCrisp);
            terrainCol = mix(terrainCol, terrainCol * bladeTint, grassStrength * detailFade * 0.72);
          }

          // 6) Çok hafif kontur aydınlatma desteği (asıl ışık ve gölge CSM/DirectionalLight'tan gelir).
          float slopeShade = mix(0.86, 1.05, clamp((directionalLighting - 0.45) / 0.55, 0.0, 1.0));
          diffuseColor.rgb *= terrainCol * microDetail * slopeShade;`,
        );
    };
    mat.customProgramCacheKey = () => 'terrain-clean-v4';
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    this.scene.add(mesh);
    this.terrain = mesh;
  }

  buildWater() {
    const res = 256;
    const data = new Uint8Array(res * res * 4);
    for (let j = 0; j < res; j++) {
      for (let i = 0; i < res; i++) {
        const x = (i / (res - 1) - 0.5) * WORLD.size;
        const z = (j / (res - 1) - 0.5) * WORLD.size;
        const h = terrainHeightAt(x, z);
        const v = Math.round(clamp((h + 26) / 88, 0, 1) * 255);
        const idx = (j * res + i) * 4;
        data[idx] = v;
        data[idx + 1] = v;
        data[idx + 2] = v;
        data[idx + 3] = 255;
      }
    }
    const heightTex = new THREE.DataTexture(data, res, res, THREE.RGBAFormat);
    heightTex.minFilter = THREE.LinearFilter;
    heightTex.magFilter = THREE.LinearFilter;
    heightTex.wrapS = THREE.ClampToEdgeWrapping;
    heightTex.wrapT = THREE.ClampToEdgeWrapping;
    heightTex.needsUpdate = true;

    const geo = new THREE.PlaneGeometry(4000, 4000, 64, 64);
    geo.rotateX(-Math.PI / 2);
    const waterTex = createWaterTextures(this.maxAniso);
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      fog: true,
      uniforms: THREE.UniformsUtils.merge([
        THREE.UniformsLib.fog,
        {
          uTime: { value: 0 },
          uSunDir: { value: SUN_DIR },
          uSunColor: { value: new THREE.Color(0xffe7c4) },
          uHeight: { value: heightTex },
          uNormalMap: { value: waterTex.normalMap },
          uFoamMap: { value: waterTex.foamMap },
          uWorldSize: { value: WORLD.size },
          uCamPos: { value: new THREE.Vector3() },
        },
      ]),
      vertexShader: `
        uniform float uTime;
        varying vec3 vWorld;
        #include <fog_pars_vertex>
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          // Üç farklı frekanslı dalga: düz sinüs yerine düzensiz yüzey.
          float wave = sin(wp.x * 0.055 + uTime * 1.05) * 0.16
                     + sin(wp.z * 0.075 - uTime * 0.85) * 0.12
                     + sin((wp.x + wp.z) * 0.033 + uTime * 0.48) * 0.22
                     + sin((wp.x - wp.z * 0.7) * 0.13 + uTime * 1.7) * 0.05;
          wp.y += wave;
          vWorld = wp.xyz;
          vec4 mvPosition = viewMatrix * wp;
          gl_Position = projectionMatrix * mvPosition;
          #include <fog_vertex>
        }
      `,
      fragmentShader: `
        uniform float uTime;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform sampler2D uHeight;
        uniform sampler2D uNormalMap;
        uniform sampler2D uFoamMap;
        uniform float uWorldSize;
        uniform vec3 uCamPos;
        varying vec3 vWorld;
        #include <fog_pars_fragment>
        void main() {
          vec2 huv = vWorld.xz / uWorldSize + 0.5;
          float h = texture2D(uHeight, huv).r * 88.0 - 26.0;
          // Ada dışında yükseklik dokusu kenara kenetlenir; orayı derin deniz say.
          float inside = step(0.0, huv.x) * step(huv.x, 1.0) * step(0.0, huv.y) * step(huv.y, 1.0);
          float depth = mix(24.0, max(0.0, -h), inside);
          vec3 viewDir = normalize(uCamPos - vWorld);

          // Vertex dalgalarıyla eşleşen analitik normaller.
          float dx = cos(vWorld.x * 0.055 + uTime * 1.05) * 0.055 * 0.16
                   + cos((vWorld.x + vWorld.z) * 0.033 + uTime * 0.48) * 0.033 * 0.22
                   + cos((vWorld.x - vWorld.z * 0.7) * 0.13 + uTime * 1.7) * 0.13 * 0.05;
          float dz = -cos(vWorld.z * 0.075 - uTime * 0.85) * 0.075 * 0.12
                   + cos((vWorld.x + vWorld.z) * 0.033 + uTime * 0.48) * 0.033 * 0.22
                   - cos((vWorld.x - vWorld.z * 0.7) * 0.13 + uTime * 1.7) * 0.13 * 0.035;
          // İki katmanlı kayan dalgacık normali: büyük salınım + ince kırışıklık.
          vec2 nuv1 = vWorld.xz * 0.105 + vec2(uTime * 0.016, uTime * 0.011);
          vec2 nuv2 = vWorld.xz * 0.041 + vec2(-uTime * 0.007, uTime * 0.013);
          vec3 nA = texture2D(uNormalMap, nuv1).xyz * 2.0 - 1.0;
          vec3 nB = texture2D(uNormalMap, nuv2).xyz * 2.0 - 1.0;
          float rippleX = (nA.x * 0.62 + nB.x * 0.5) * 0.46;
          float rippleZ = -(nA.y * 0.62 + nB.y * 0.5) * 0.46;
          vec3 normal = normalize(vec3(-dx + rippleX, 1.0, -dz + rippleZ));

          // Schlick fresnel: tepeden bakınca su koyu, ufka bakınca gök rengi.
          float ndv = max(dot(normal, viewDir), 0.0);
          float fres = 0.02 + 0.98 * pow(1.0 - ndv, 5.0);

          vec3 shallow = vec3(0.08, 0.42, 0.48);
          vec3 deep = vec3(0.02, 0.14, 0.28);
          vec3 base = mix(shallow, deep, smoothstep(0.0, 11.0, depth));
          // Sığ kıyıda altın kumun suya vuran temiz yansıması.
          base = mix(base, vec3(0.24, 0.5, 0.46), smoothstep(2.8, 0.0, depth) * 0.42);

          vec3 reflectDir = reflect(-viewDir, normal);
          vec3 skyTint = mix(vec3(0.76, 0.86, 0.94), vec3(0.30, 0.56, 0.82),
                             clamp(reflectDir.y * 1.6, 0.0, 1.0));
          vec3 col = mix(base, skyTint, fres * 0.72);

          vec3 halfV = normalize(uSunDir + viewDir);
          float spec = pow(max(dot(normal, halfV), 0.0), 180.0);
          col += uSunColor * spec * 1.5;

          // Kıyı köpüğü: derinliğe bağlı bant + iki katmanlı, kayan damarlı doku.
          float foamBand = smoothstep(1.8, 0.02, depth);
          vec2 fuv1 = vWorld.xz * 0.052 + vec2(uTime * 0.0045, uTime * 0.006);
          vec2 fuv2 = vWorld.xz * 0.137 - vec2(uTime * 0.009, -uTime * 0.005);
          float f1 = texture2D(uFoamMap, fuv1).r;
          float f2 = texture2D(uFoamMap, fuv2).r;
          float foamNoise = smoothstep(0.34, 0.82, f1 * 0.62 + f2 * 0.48);
          float foam = foamBand * (0.3 + 0.7 * foamNoise);
          col = mix(col, vec3(0.94, 0.97, 0.98), clamp(foam, 0.0, 1.0) * 0.62);

          float alpha = mix(0.62, 0.95, smoothstep(0.0, 7.0, depth));
          alpha = max(alpha, fres * 0.85);
          alpha = max(alpha, foam * 0.85);
          gl_FragColor = vec4(col, alpha);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
          #include <fog_fragment>
        }
      `,
    });
    const water = new THREE.Mesh(geo, mat);
    water.position.y = WORLD.waterLevel;
    // Şeffaf geçişte en önce çiz ki izler, parçacıklar, isimler ve bölge halkaları suyun arkasında kaybolmasın.
    water.renderOrder = -1;
    this.scene.add(water);
    this.water = water;
    this.waterMat = mat;
    // Su materyali şeffaf ve depthWrite:false olduğundan GTAO normal/derinlik
    // geçişinden dışlanır; SSR maskesine eklenmez (kendi Fresnel/dalga yansıması var).
  }

  buildProps() {
    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    const moss = new THREE.Color(0x566b3c);
    const propRand = mulberry32(20261122);

    const inDockCorridor = (x, z) => x >= 24 && x <= 36 && z >= 515 && z <= 617;
    const visibleTrees = TREES.filter((t) => !inDockCorridor(t.x, t.z));

    // --- Kök Çıkıntılı ve Dallı Ağaç Gövdeleri (Temiz Kabuk PBR Seti) -----------
    const trunkGeo = createSculptedTreeTrunkGeo();
    const trunkMat = this.pbrMaterial('bark', { normalScale: 0.45, aoMapIntensity: 0.45 });
    const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, Math.max(1, visibleTrees.length));
    trunks.count = visibleTrees.length;
    trunks.castShadow = true;
    trunks.receiveShadow = true;

    const pines = visibleTrees.filter((t) => t.variant === 0);
    const leafs = visibleTrees.filter((t) => t.variant === 1);

    // Çam Ağaçları: Redcoats tarzı koyu, katmanlı tepe silüetleri (altı tok gölgeli, tepesi güneşli)
    const pineGeo = createSculptedPineBoughGeo();
    const pineMat = this.pbrMaterial('pine', { normalScale: 0.4, aoMapIntensity: 0.55 });
    const pineLayers = [
      { y: 0.28, r: 2.55, h: 3.3, j: 0.22, lightBias: -0.07 },
      { y: 0.47, r: 2.1, h: 3.0, j: 0.18, lightBias: -0.025 },
      { y: 0.65, r: 1.58, h: 2.65, j: 0.14, lightBias: 0.02 },
      { y: 0.82, r: 1.05, h: 2.25, j: 0.09, lightBias: 0.065 },
    ];
    const pineMeshes = pineLayers.map(() => {
      const m = new THREE.InstancedMesh(pineGeo, pineMat, pines.length);
      m.castShadow = true;
      m.receiveShadow = true;
      return m;
    });

    // Geniş Yapraklı Ağaçlar: 5 ayrı organik yaprak kubbesinden oluşan zengin ve temiz taç
    const leafGeos = [1, 2, 3, 4, 5].map((seed) => createSculptedCanopyGeo(seed));
    const leafMat = this.pbrMaterial('foliage', { normalScale: 0.45, aoMapIntensity: 0.45 });
    const leafBlobs = [
      { x: 0, y: 0.72, z: 0, r: 2.35, h: 1.85, lightBias: 0.0 },
      { x: 1.18, y: 0.6, z: 0.48, r: 1.68, h: 1.42, lightBias: -0.05 },
      { x: -1.05, y: 0.63, z: -0.78, r: 1.56, h: 1.35, lightBias: -0.055 },
      { x: -0.45, y: 0.62, z: 1.12, r: 1.5, h: 1.3, lightBias: -0.035 },
      { x: 0.18, y: 0.86, z: -0.15, r: 1.55, h: 1.28, lightBias: 0.075 },
    ];
    const leafMeshes = leafBlobs.map((_, idx) => {
      const m = new THREE.InstancedMesh(leafGeos[idx], leafMat, leafs.length);
      m.castShadow = true;
      m.receiveShadow = true;
      return m;
    });

    visibleTrees.forEach((tree, i) => {
      dummy.position.set(tree.x, tree.y - 0.18, tree.z);
      dummy.rotation.set((propRand() - 0.5) * 0.05, tree.rot, (propRand() - 0.5) * 0.05);
      const sx = tree.scale * (0.94 + propRand() * 0.14);
      const sz = tree.scale * (0.94 + propRand() * 0.14);
      dummy.scale.set(sx, tree.h * 0.66, sz);
      dummy.updateMatrix();
      trunks.setMatrixAt(i, dummy.matrix);
      color.setHSL(0.072 + propRand() * 0.02, 0.32 + propRand() * 0.1, 0.4 + propRand() * 0.08);
      trunks.setColorAt(i, color);
    });

    pines.forEach((tree, i) => {
      const leanX = (propRand() - 0.5) * 0.55;
      const leanZ = (propRand() - 0.5) * 0.55;
      const hue = 0.33 + propRand() * 0.035;
      const sat = 0.38 + propRand() * 0.08;
      const light = 0.25 + propRand() * 0.06;
      const winterTint = propRand() < 0.08;
      pineLayers.forEach((layer, li) => {
        const jx = (propRand() - 0.5) * layer.j;
        const jz = (propRand() - 0.5) * layer.j;
        dummy.position.set(
          tree.x + leanX * layer.y + jx,
          tree.y + tree.h * layer.y,
          tree.z + leanZ * layer.y + jz,
        );
        dummy.rotation.set(
          (propRand() - 0.5) * 0.04,
          tree.rot + li * 0.62 + propRand() * 0.25,
          (propRand() - 0.5) * 0.04,
        );
        dummy.scale.set(
          layer.r * tree.scale * (0.94 + propRand() * 0.12),
          layer.h * tree.scale * (0.92 + propRand() * 0.15),
          layer.r * tree.scale * (0.94 + propRand() * 0.12),
        );
        dummy.updateMatrix();
        pineMeshes[li].setMatrixAt(i, dummy.matrix);
        if (winterTint) {
          color.setHSL(0.31 + propRand() * 0.03, 0.3, 0.30 + layer.lightBias + propRand() * 0.04);
        } else {
          color.setHSL(
            hue + (propRand() - 0.5) * 0.014,
            sat,
            clamp(light + layer.lightBias + (propRand() - 0.5) * 0.02, 0.15, 0.4),
          );
        }
        pineMeshes[li].setColorAt(i, color);
      });
    });

    leafs.forEach((tree, i) => {
      const autumn = propRand() < 0.1;
      const baseHue = autumn ? 0.095 + propRand() * 0.025 : 0.25 + propRand() * 0.05;
      const baseSat = autumn ? 0.56 : 0.42 + propRand() * 0.1;
      const baseLight = autumn ? 0.52 : 0.42 + propRand() * 0.07;
      leafBlobs.forEach((blob, bi) => {
        const cos = Math.cos(tree.rot);
        const sin = Math.sin(tree.rot);
        const ox = blob.x * cos - blob.z * sin;
        const oz = blob.x * sin + blob.z * cos;
        const s = tree.scale * (0.94 + propRand() * 0.14);
        dummy.position.set(tree.x + ox * tree.scale, tree.y + tree.h * blob.y, tree.z + oz * tree.scale);
        dummy.rotation.set(propRand() * 0.45, propRand() * Math.PI * 2, propRand() * 0.35);
        dummy.scale.set(blob.r * s, blob.h * s, blob.r * s * (0.92 + propRand() * 0.16));
        dummy.updateMatrix();
        leafMeshes[bi].setMatrixAt(i, dummy.matrix);
        color.setHSL(
          baseHue + (propRand() - 0.5) * 0.016,
          baseSat,
          clamp(baseLight + blob.lightBias + (propRand() - 0.5) * 0.03, 0.3, 0.62),
        );
        leafMeshes[bi].setColorAt(i, color);
      });
    });

    trunks.instanceMatrix.needsUpdate = true;
    if (trunks.instanceColor) trunks.instanceColor.needsUpdate = true;
    this.scene.add(trunks);
    this.treeMeshes.push(trunks);
    pineMeshes.forEach((m) => {
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
      this.scene.add(m);
      this.treeMeshes.push(m);
    });
    leafMeshes.forEach((m) => {
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
      this.scene.add(m);
      this.treeMeshes.push(m);
    });

    // --- Yaprak Kartları: taç siluetini kıran alpha-testli çapraz kümeler ---
    const leafCardEntries = [];
    const cardRand = mulberry32(48271);
    const cardColor = new THREE.Color();
    const addLeafCard = (x, y, z, s, hue, sat, light) => {
      leafCardEntries.push({
        x, y, z,
        rx: (cardRand() - 0.5) * 0.9,
        ry: cardRand() * Math.PI * 2,
        rz: (cardRand() - 0.5) * 0.9,
        s,
        color: cardColor.setHSL(hue, sat, light).clone(),
      });
    };
    leafs.forEach((tree) => {
      const autumn = cardRand() < 0.1;
      const hue = autumn ? 0.095 + cardRand() * 0.025 : 0.25 + cardRand() * 0.05;
      const sat = autumn ? 0.54 : 0.42 + cardRand() * 0.08;
      const cos = Math.cos(tree.rot);
      const sin = Math.sin(tree.rot);
      leafBlobs.forEach((blob) => {
        const ox = (blob.x * cos - blob.z * sin) * tree.scale;
        const oz = (blob.x * sin + blob.z * cos) * tree.scale;
        const cy = tree.y + tree.h * blob.y;
        for (let k = 0; k < 2; k++) {
          const a = cardRand() * Math.PI * 2;
          const rr = blob.r * tree.scale * (0.55 + cardRand() * 0.35);
          const cs = tree.scale * (1.35 + cardRand() * 0.75);
          addLeafCard(
            tree.x + ox + Math.cos(a) * rr,
            cy + (cardRand() - 0.5) * blob.h * tree.scale * 0.9,
            tree.z + oz + Math.sin(a) * rr,
            cs,
            hue + (cardRand() - 0.5) * 0.016,
            sat,
            clamp(0.46 + blob.lightBias + (cardRand() - 0.5) * 0.06, 0.34, 0.6),
          );
        }
      });
    });
    pines.forEach((tree) => {
      const leanX = (cardRand() - 0.5) * 0.55;
      const leanZ = (cardRand() - 0.5) * 0.55;
      const hue = 0.33 + cardRand() * 0.035;
      const sat = 0.38 + cardRand() * 0.06;
      pineLayers.forEach((layer) => {
        for (let k = 0; k < 2; k++) {
          const a = cardRand() * Math.PI * 2;
          const rr = layer.r * tree.scale * (0.5 + cardRand() * 0.32);
          const cs = tree.scale * (1.15 + cardRand() * 0.65);
          addLeafCard(
            tree.x + leanX * layer.y + Math.cos(a) * rr,
            tree.y + tree.h * layer.y + (cardRand() - 0.5) * layer.h * tree.scale * 0.35,
            tree.z + leanZ * layer.y + Math.sin(a) * rr,
            cs,
            hue + (cardRand() - 0.5) * 0.016,
            sat,
            clamp(0.28 + layer.lightBias + (cardRand() - 0.5) * 0.05, 0.17, 0.42),
          );
        }
      });
    });
    if (leafCardEntries.length) {
      const cardGeo = createLeafCardGeo();
      const cardMat = new THREE.MeshStandardMaterial({
        map: createLeafCardTexture(),
        alphaTest: 0.45,
        transparent: false,
        side: THREE.DoubleSide,
        roughness: 0.92,
        metalness: 0,
        dithering: true,
      });
      this.leafWind = { value: 0 };
      cardMat.onBeforeCompile = (shader) => {
        shader.uniforms.uTime = this.leafWind;
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', '#include <common>\nuniform float uTime;')
          .replace(
            '#include <begin_vertex>',
            `#include <begin_vertex>
            #ifdef USE_INSTANCING
              float lfx = instanceMatrix[3].x;
              float lfz = instanceMatrix[3].z;
              float lsway = sin(uTime * 1.7 + lfx * 0.35 + lfz * 0.29) * 0.045
                          + sin(uTime * 3.1 + lfx * 0.9 - lfz * 0.7) * 0.02;
              transformed.x += lsway * (uv.y - 0.2);
              transformed.z += lsway * 0.6 * (uv.y - 0.2);
            #endif`,
          );
      };
      cardMat.customProgramCacheKey = () => 'leaf-card-wind-v1';
      const cards = new THREE.InstancedMesh(cardGeo, cardMat, leafCardEntries.length);
      // Ağaç gövde/taç kubbeleri zaten gölge düşürür; 2658 alpha-testli yaprak kartına
      // gölge çizdirmek iGPU'da erken-Z'yi kırıp ciddi FPS düşürür.
      cards.castShadow = false;
      cards.receiveShadow = false;
      dummy.rotation.order = 'YXZ';
      leafCardEntries.forEach((e, i) => {
        dummy.position.set(e.x, e.y, e.z);
        dummy.rotation.set(e.rx, e.ry, e.rz);
        dummy.scale.set(e.s, e.s * 0.88, e.s);
        dummy.updateMatrix();
        cards.setMatrixAt(i, dummy.matrix);
        cards.setColorAt(i, e.color);
      });
      dummy.rotation.order = 'XYZ';
      cards.instanceMatrix.needsUpdate = true;
      if (cards.instanceColor) cards.instanceColor.needsUpdate = true;
      cards.userData.fullCount = leafCardEntries.length;
      this.scene.add(cards);
      this.leafCards = cards;
    }

    // --- Kıyı Palmiyeleri (shared/map.js PALMS ile deterministik & çarpışmalı) ---
    const visiblePalms = PALMS.filter((p) => !inDockCorridor(p.x, p.z));
    const palmTrunkGeo = createSculptedPalmTrunkGeo();
    const palmTrunkMat = this.pbrMaterial('palmBark', { normalScale: 0.45, aoMapIntensity: 0.45 });
    const palmTrunks = new THREE.InstancedMesh(palmTrunkGeo, palmTrunkMat, Math.max(1, visiblePalms.length));
    palmTrunks.castShadow = true;
    palmTrunks.receiveShadow = true;
    palmTrunks.count = visiblePalms.length;

    const frondGeo = createSculptedPalmFrondGeo();
    const frondMat = this.pbrMaterial('palm', { normalScale: 0.45, aoMapIntensity: 0.45 });
    const frondsPerPalm = 9;
    const fronds = new THREE.InstancedMesh(frondGeo, frondMat, Math.max(1, visiblePalms.length * frondsPerPalm));
    fronds.castShadow = true;
    fronds.receiveShadow = true;
    fronds.count = 0;

    let frondIndex = 0;
    visiblePalms.forEach((palm, i) => {
      const h = palm.h;
      dummy.position.set(palm.x, palm.y - 0.14, palm.z);
      dummy.rotation.set(0, palm.rot, palm.lean);
      dummy.scale.set(palm.scale, h, palm.scale);
      dummy.updateMatrix();
      palmTrunks.setMatrixAt(i, dummy.matrix);
      color.setHSL(0.082 + propRand() * 0.018, 0.3 + propRand() * 0.08, 0.46 + propRand() * 0.06);
      palmTrunks.setColorAt(i, color);

      // Eğik ve hafif kıvrımlı gövdenin tepe noktası
      const leanOffset = Math.sin(palm.lean) * h;
      const topX = palm.x - leanOffset * Math.cos(palm.rot);
      const topZ = palm.z + leanOffset * Math.sin(palm.rot);
      const topY = palm.y + Math.cos(palm.lean) * h - 0.12;
      for (let f = 0; f < frondsPerPalm; f++) {
        const isUpperCrown = f >= 6;
        const ringIdx = isUpperCrown ? f - 6 : f;
        const ringCount = isUpperCrown ? 3 : 6;
        const ang = palm.rot + (ringIdx / ringCount) * Math.PI * 2 + (isUpperCrown ? 0.52 : 0) + (propRand() - 0.5) * 0.24;
        const pitch = isUpperCrown ? -0.32 + propRand() * 0.14 : 0.08 + propRand() * 0.22;
        const fs = palm.scale * (isUpperCrown ? 0.78 + propRand() * 0.18 : 0.96 + propRand() * 0.22);
        dummy.position.set(topX + Math.cos(ang) * 0.1, topY + (isUpperCrown ? 0.12 : 0), topZ + Math.sin(ang) * 0.1);
        dummy.rotation.order = 'YXZ';
        dummy.rotation.set(pitch, ang, (propRand() - 0.5) * 0.15);
        dummy.scale.set(fs, fs, fs);
        dummy.updateMatrix();
        fronds.setMatrixAt(frondIndex, dummy.matrix);
        color.setHSL(
          0.27 + propRand() * 0.04,
          0.44 + propRand() * 0.08,
          (isUpperCrown ? 0.48 : 0.4) + propRand() * 0.06,
        );
        fronds.setColorAt(frondIndex, color);
        frondIndex++;
      }
      dummy.rotation.order = 'XYZ';
    });
    fronds.count = frondIndex;
    palmTrunks.instanceMatrix.needsUpdate = true;
    if (palmTrunks.instanceColor) palmTrunks.instanceColor.needsUpdate = true;
    fronds.instanceMatrix.needsUpdate = true;
    if (fronds.instanceColor) fronds.instanceColor.needsUpdate = true;
    if (visiblePalms.length) {
      this.scene.add(palmTrunks);
      this.scene.add(fronds);
      this.palmMeshes.push(palmTrunks, fronds);
    }

    // --- Kayalar & Çoklu Kaya Kütleleri (Temiz Kireçtaşı / Granit PBR Seti) ---
    const rockGeos = [0, 1, 2, 3].map((v) => createSculptedRockGeo(v));
    const rockMat = this.pbrMaterial('rock', { normalScale: 0.6, aoMapIntensity: 0.55 });
    const rockGroups = [[], [], [], []];
    ROCKS.forEach((r) => rockGroups[r.variant % 4].push(r));
    rockGroups.forEach((list, gi) => {
      if (!list.length) return;
      // Ana kaya kütlesi + tabanına gömülü yavru destek kayası (toplam list.length * 2)
      const mesh = new THREE.InstancedMesh(rockGeos[gi], rockMat, list.length * 2);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      let idx = 0;
      list.forEach((r) => {
        const rx = r.rx || r.scale * 1.05;
        const ry = r.ry || r.scale * 0.82;
        const rz = r.rz || r.scale * 1.05;
        // Ana kaya: çarpışma silindiri (r.r = max(rx, rz) * 1.03) ile birebir örtüşür
        dummy.position.set(r.x, r.y + ry * 0.34, r.z);
        dummy.rotation.set(r.tiltX || 0, r.rot, r.tiltZ || 0);
        dummy.scale.set(rx, ry, rz);
        dummy.updateMatrix();
        mesh.setMatrixAt(idx, dummy.matrix);

        const g = 0.72 + propRand() * 0.22;
        color.setRGB(g * 1.03, g, g * 0.92);
        if (propRand() < 0.42) color.lerp(moss, 0.16 + propRand() * 0.2);
        mesh.setColorAt(idx, color);
        idx++;

        // Yavru taban kayası: ana kayanın çarpışma yarıçapı (r.r) içinde kalarak doğal kaya grubu oluşturur
        const subAng = r.rot + 1.15;
        const subOffset = Math.min(rx, rz) * 0.36;
        const subScaleX = rx * 0.52;
        const subScaleY = ry * 0.54;
        const subScaleZ = rz * 0.50;
        dummy.position.set(
          r.x + Math.cos(subAng) * subOffset,
          r.y + subScaleY * 0.24,
          r.z + Math.sin(subAng) * subOffset,
        );
        dummy.rotation.set(-(r.tiltZ || 0) * 0.8, r.rot + 2.1, (r.tiltX || 0) * 0.8);
        dummy.scale.set(subScaleX, subScaleY, subScaleZ);
        dummy.updateMatrix();
        mesh.setMatrixAt(idx, dummy.matrix);
        const sg = g * (0.88 + propRand() * 0.16);
        color.setRGB(sg, sg * 0.99, sg * 0.92);
        if (propRand() < 0.5) color.lerp(moss, 0.24);
        mesh.setColorAt(idx, color);
        idx++;
      });
      mesh.count = idx;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      this.scene.add(mesh);
    });

    // --- Çalılar (Yaprak Dokulu & Organik Küme Geometrili) --------
    const bushGeos = [
      createSculptedCanopyGeo(11),
      createSculptedCanopyGeo(17),
      createSculptedCanopyGeo(23),
    ];
    const bushMat = this.pbrMaterial('foliage', { normalScale: 0.45, aoMapIntensity: 0.45 });
    const bushGroups = [[], [], []];
    BUSHES.forEach((b) => {
      if (!inDockCorridor(b.x, b.z)) bushGroups[b.variant % 3].push(b);
    });
    bushGroups.forEach((list, gi) => {
      if (!list.length) return;
      const mesh = new THREE.InstancedMesh(bushGeos[gi], bushMat, list.length);
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      list.forEach((b, i) => {
        const s = b.scale * (0.92 + propRand() * 0.22);
        dummy.position.set(
          b.x + (propRand() - 0.5) * 0.4,
          b.y + b.scale * 0.34,
          b.z + (propRand() - 0.5) * 0.4,
        );
        dummy.rotation.set(0, b.rot + propRand() * 0.4, 0);
        dummy.scale.set(s, s * (0.58 + propRand() * 0.2), s * (0.92 + propRand() * 0.18));
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
        if (propRand() < 0.14) color.setHSL(0.11 + propRand() * 0.03, 0.38, 0.46 + propRand() * 0.05);
        else color.setHSL(0.25 + propRand() * 0.05, 0.38 + propRand() * 0.1, 0.4 + propRand() * 0.08);
        mesh.setColorAt(i, color);
      });
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.userData.fullCount = list.length;
      this.scene.add(mesh);
      this.bushMeshes.push(mesh);
    });

    // --- Çim Tutamları: alpha-testli çapraz kartlar + hafif rüzgar salınımı ---
    const grassGeo = createGrassCardGeo();
    this.grassWind = { value: 0 };
    const grassMat = new THREE.MeshStandardMaterial({
      map: createGrassCardTexture(),
      alphaTest: 0.36,
      roughness: 0.94,
      metalness: 0,
      dithering: true,
    });
    grassMat.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = this.grassWind;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nuniform float uTime;')
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          #ifdef USE_INSTANCING
            float gwx = instanceMatrix[3].x;
            float gwz = instanceMatrix[3].z;
            float gust = sin(uTime * 1.55 + gwx * 0.21 + gwz * 0.17) * 0.6
                       + sin(uTime * 2.7 + gwx * 0.53 - gwz * 0.31) * 0.4;
            float bend = uv.y * uv.y * 0.075 * (0.6 + 0.4 * gust);
            transformed.x += gust * bend;
            transformed.z += gust * bend * 0.45;
          #endif`,
        );
    };
    grassMat.customProgramCacheKey = () => 'grass-wind-v1';
    // Taban tutamların çevresine yavru tutamlar: seyrek dağılımı doğal kümeler halinde sıklaştırır.
    const tufts = [];
    const tuftRand = mulberry32(918273);
    for (const gr of GRASS) {
      tufts.push(gr);
      for (let k = 0; k < 2; k++) {
        const ang = tuftRand() * Math.PI * 2;
        const dist = 0.55 + tuftRand() * 1.9;
        const x = gr.x + Math.cos(ang) * dist;
        const z = gr.z + Math.sin(ang) * dist;
        const h = heightAt(x, z);
        if (h < 1.25 || h > 52) continue;
        tufts.push({ x, y: h, z, scale: gr.scale * (0.68 + tuftRand() * 0.45), rot: tuftRand() * 6.28 });
      }
    }
    const grass = new THREE.InstancedMesh(grassGeo, grassMat, tufts.length);
    grass.castShadow = false;
    grass.receiveShadow = false;
    tufts.forEach((gr, i) => {
      dummy.position.set(gr.x, gr.y - 0.02, gr.z);
      dummy.rotation.set(0, gr.rot, 0);
      const hs = gr.scale * (0.8 + propRand() * 0.55);
      dummy.scale.set(gr.scale * (0.85 + propRand() * 0.3), hs, gr.scale * (0.85 + propRand() * 0.3));
      dummy.updateMatrix();
      grass.setMatrixAt(i, dummy.matrix);
      color.setHSL(0.25 + propRand() * 0.05, 0.32 + propRand() * 0.1, 0.38 + propRand() * 0.12);
      grass.setColorAt(i, color);
    });
    grass.instanceMatrix.needsUpdate = true;
    if (grass.instanceColor) grass.instanceColor.needsUpdate = true;
    grass.userData.fullCount = tufts.length;
    this.scene.add(grass);
    this.grassMesh = grass;

    // Kamera çevresinde yoğun, dünya-kafesli yakın çim halısı: adanın geneline
    // seyrek dağılmış tutamları yakın planda doldurur; kamera hareket ettikçe
    // hücreler dünyaya sabit kalır (titreme/pop olmaz).
    const nearGrass = new THREE.InstancedMesh(grassGeo, grassMat, NEAR_GRASS_ULTRA_MAX);
    nearGrass.castShadow = false;
    nearGrass.receiveShadow = false;
    nearGrass.frustumCulled = false;
    nearGrass.count = 0;
    nearGrass.userData.fullCount = NEAR_GRASS_MAX;
    this.scene.add(nearGrass);
    this.nearGrass = nearGrass;
    this.nearGrassCenter = { x: 1e9, z: 1e9 };
    this.nearGrassTimer = 0;
  }

  nearGrassLimit(level = this.quality) {
    if (level === 'lowest') return 0;
    if (level === 'low') return 150;
    if (level === 'ultra') return NEAR_GRASS_ULTRA_MAX;
    return NEAR_GRASS_MAX;
  }

  rebuildNearGrass(cx, cz) {
    const mesh = this.nearGrass;
    if (!mesh) return;
    const maxCount = this.nearGrassLimit(this.quality);
    if (maxCount <= 0) {
      mesh.count = 0;
      return;
    }
    const low = this.quality === 'low';
    const ultra = this.quality === 'ultra';
    const radius = low ? 16 : ultra ? 26 : 22;
    const r2 = radius * radius;
    const density = low ? 0.36 : ultra ? 0.62 : 0.56;
    const inv = 1 / NEAR_GRASS_CELL;
    const minIx = Math.floor((cx - radius) * inv);
    const maxIx = Math.floor((cx + radius) * inv);
    const minIz = Math.floor((cz - radius) * inv);
    const maxIz = Math.floor((cz + radius) * inv);
    const dummy = this._nearDummy || (this._nearDummy = new THREE.Object3D());
    const color = this._nearColor || (this._nearColor = new THREE.Color());
    let n = 0;
    for (let iz = minIz; iz <= maxIz && n < maxCount; iz++) {
      for (let ix = minIx; ix <= maxIx && n < maxCount; ix++) {
        if (hashCell(ix, iz, 11) > density) continue;
        const x = (ix + 0.1 + 0.8 * hashCell(ix, iz, 12)) * NEAR_GRASS_CELL;
        const z = (iz + 0.1 + 0.8 * hashCell(ix, iz, 13)) * NEAR_GRASS_CELL;
        const dx = x - cx;
        const dz = z - cz;
        if (dx * dx + dz * dz > r2) continue;
        if (Math.abs(x - 30) < 6 && z > 510 && z < 620) continue;
        const h = terrainHeightAt(x, z);
        if (h < 1.5 || h > 48) continue;
        const r4 = hashCell(ix, iz, 14);
        const s = 0.42 + r4 * 0.62;
        dummy.position.set(x, h - 0.03, z);
        dummy.rotation.set(0, hashCell(ix, iz, 15) * 6.2832, 0);
        dummy.scale.set(s * (0.85 + r4 * 0.3), s * (0.75 + r4 * 0.55), s * (0.85 + r4 * 0.3));
        dummy.updateMatrix();
        mesh.setMatrixAt(n, dummy.matrix);
        color.setHSL(
          0.25 + hashCell(ix, iz, 16) * 0.05,
          0.32 + hashCell(ix, iz, 17) * 0.1,
          0.36 + hashCell(ix, iz, 18) * 0.12,
        );
        mesh.setColorAt(n, color);
        n++;
      }
    }
    mesh.count = n;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }

  boxGeo(w, h, d, texture = null) {
    const tile = texture && this.texSets[texture] ? this.texSets[texture].tile : 1;
    const key = `box:${w}:${h}:${d}:${tile}`;
    let geo = this.geoCache.get(key);
    if (!geo) {
      geo = createBevelBoxGeo(w, h, d, tile);
      this.geoCache.set(key, geo);
    }
    return geo;
  }

  addBox(parent, w, h, d, x, y, z, color, texture = null, rotY = 0, shadow = true) {
    const mesh = new THREE.Mesh(this.boxGeo(w, h, d, texture), this.material(color, texture));
    mesh.position.set(x, y, z);
    mesh.rotation.y = rotY;
    mesh.castShadow = shadow;
    mesh.receiveShadow = shadow;
    parent.add(mesh);
    return mesh;
  }

  addCyl(parent, rt, rb, h, seg, x, y, z, color, texture = null, shadow = true) {
    const tile = texture && this.texSets[texture] ? this.texSets[texture].tile : 1;
    const key = `cyl:${rt}:${rb}:${h}:${seg}:${tile}`;
    let geo = this.geoCache.get(key);
    if (!geo) {
      geo = new THREE.CylinderGeometry(rt, rb, h, seg);
      if (texture) {
        const uRep = Math.max(1, Math.round((Math.PI * (rt + rb)) / tile));
        const vRep = Math.max(1, h / tile);
        scaleGeometryUv(geo, uRep, vRep);
      }
      this.geoCache.set(key, geo);
    }
    const mesh = new THREE.Mesh(geo, this.material(color, texture));
    mesh.position.set(x, y, z);
    mesh.castShadow = shadow;
    mesh.receiveShadow = shadow;
    parent.add(mesh);
    return mesh;
  }

  addCone(parent, r, h, seg, x, y, z, color, texture = null, rotY = 0, shadow = true) {
    const tile = texture && this.texSets[texture] ? this.texSets[texture].tile : 1;
    const key = `cone:${r}:${h}:${seg}:${tile}`;
    let geo = this.geoCache.get(key);
    if (!geo) {
      geo = new THREE.ConeGeometry(r, h, seg, 1, false);
      if (texture) {
        const perim = seg === 4 ? 4 * r * Math.SQRT2 : 2 * Math.PI * r;
        const slant = Math.hypot(h, seg === 4 ? r * Math.SQRT1_2 : r);
        const uRep = Math.max(1, Math.round(perim / tile));
        const vRep = Math.max(1, slant / tile);
        scaleGeometryUv(geo, uRep, vRep);
      }
      this.geoCache.set(key, geo);
    }
    const mesh = new THREE.Mesh(geo, this.material(color, texture, { side: THREE.DoubleSide }));
    mesh.position.set(x, y, z);
    mesh.rotation.y = rotY;
    mesh.castShadow = shadow;
    mesh.receiveShadow = shadow;
    parent.add(mesh);
    return mesh;
  }

  // Statik yapı ve iskele mesh'lerini materyal + gölge bayrağına göre tek
  // mesh'lerde birleştirir; ışıkları dünya dönüşümüyle sahneye taşır.
  bakeStaticGroups(roots) {
    const buckets = new Map();
    const lights = [];
    for (const root of roots) {
      if (!root) continue;
      root.updateMatrixWorld(true);
      root.traverse((o) => {
        if (o.isLight) {
          lights.push(o);
        } else if (o.isMesh && !o.isInstancedMesh && !o.isSkinnedMesh) {
          const mat = o.material;
          if (!mat || Array.isArray(mat)) return;
          const key = `${mat.uuid}|${o.castShadow ? 1 : 0}|${o.receiveShadow ? 1 : 0}`;
          let b = buckets.get(key);
          if (!b) {
            b = { material: mat, castShadow: o.castShadow, receiveShadow: o.receiveShadow, parts: [] };
            buckets.set(key, b);
          }
          const g = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone();
          g.applyMatrix4(o.matrixWorld);
          b.parts.push(g);
        }
      });
    }
    const lightPos = new THREE.Vector3();
    for (const light of lights) {
      light.getWorldPosition(lightPos);
      this.scene.add(light);
      light.position.copy(lightPos);
    }
    for (const b of buckets.values()) {
      let total = 0;
      for (const g of b.parts) total += g.attributes.position.count;
      const pos = new Float32Array(total * 3);
      const nor = new Float32Array(total * 3);
      const uv = new Float32Array(total * 2);
      let off = 0;
      for (const g of b.parts) {
        const p = g.attributes.position;
        const n = g.attributes.normal;
        const u = g.attributes.uv;
        pos.set(p.array, off * 3);
        if (n) nor.set(n.array, off * 3);
        if (u) uv.set(u.array, off * 2);
        off += p.count;
        g.dispose();
      }
      const merged = new THREE.BufferGeometry();
      merged.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      merged.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
      merged.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      merged.computeBoundingSphere();
      merged.computeBoundingBox();
      const mesh = new THREE.Mesh(merged, b.material);
      mesh.castShadow = b.castShadow;
      mesh.receiveShadow = b.receiveShadow;
      mesh.matrixAutoUpdate = false;
      mesh.name = 'static-merged';
      this.scene.add(mesh);
    }
    for (const g of this.geoCache.values()) g.dispose();
    this.geoCache.clear();
  }

  buildStructures() {
    const structureRoot = new THREE.Group();
    for (const s of STRUCTURES) {
      const group = new THREE.Group();
      group.position.set(s.x, s.y, s.z);
      group.rotation.y = s.rot;
      const zone = ZONES.find((z) => z.id === s.zoneId);
      const teamColor = zone && zone.team ? TEAMS[zone.team].color : 0x8a7d63;
      // Kumaş/boya yüzeylerinde ham takım rengi yerine güneşte solmuş tonu kullan.
      const teamTint = this.weatheredHex(teamColor, zone && zone.team ? 0.24 : 0.08);
      const scale = s.scale || 1;

      switch (s.type) {
        case 'tent': {
          // Branda çadır: kumaş duvarlar, takım renkli çatı, ahşap kasa ve kazıklar.
          this.addBox(group, 5.2, 1.55, 4.2, 0, 0.78, 0, 0xbfb392, 'fabric');
          this.addBox(group, 5.32, 0.18, 4.32, 0, 0.09, 0, 0x4b4638, 'fabric');
          const roof = this.addCone(group, 3.7, 2.15, 4, 0, 2.18, 0, teamTint, 'fabric', Math.PI / 4);
          roof.scale.z = 0.82;
          this.addBox(group, 1.15, 1.35, 0.09, 0, 0.74, 2.12, 0x2f2a21, 'fabric');
          this.addBox(group, 0.08, 1.5, 0.14, -0.64, 0.8, 2.14, 0x6b5334, 'wood');
          this.addBox(group, 0.08, 1.5, 0.14, 0.64, 0.8, 2.14, 0x6b5334, 'wood');
          this.addBox(group, 1.36, 0.09, 0.14, 0, 1.52, 2.14, 0x6b5334, 'wood');
          this.addBox(group, 0.14, 2.5, 0.14, 2.4, 1.25, 1.9, 0x4d3b28, 'wood');
          const flag = this.addBox(group, 1.1, 0.65, 0.035, 2.95, 2.15, 1.9, teamTint, 'fabric');
          flag.castShadow = false;
          for (const [px, pz] of [[-2.85, 2.35], [2.85, 2.35], [-2.85, -2.35], [2.85, -2.35]]) {
            this.addBox(group, 0.09, 0.5, 0.09, px, 0.22, pz, 0x5c4a33, 'wood');
          }
          break;
        }
        case 'tower': {
          for (const [lx, lz] of [[-1.6, -1.6], [1.6, -1.6], [-1.6, 1.6], [1.6, 1.6]]) {
            this.addBox(group, 0.3, 7, 0.3, lx, 3.5, lz, 0x5d4229, 'wood');
          }
          // Yatay kirişler
          for (const yy of [2.6, 5.2]) {
            this.addBox(group, 3.5, 0.16, 0.16, 0, yy, 1.6, 0x553b24, 'wood');
            this.addBox(group, 3.5, 0.16, 0.16, 0, yy, -1.6, 0x553b24, 'wood');
            this.addBox(group, 0.16, 0.16, 3.5, 1.6, yy, 0, 0x553b24, 'wood');
            this.addBox(group, 0.16, 0.16, 3.5, -1.6, yy, 0, 0x553b24, 'wood');
          }
          // Çapraz payandalar
          const braces = [
            [0, 2.55, 1.58, 3.6, 0.11, 0.11, 0, 0, 0.6],
            [0, 2.55, -1.58, 3.6, 0.11, 0.11, 0, 0, -0.6],
            [1.58, 4.0, 0, 0.11, 0.11, 3.6, 0.6, 0, 0],
            [-1.58, 4.0, 0, 0.11, 0.11, 3.6, -0.6, 0, 0],
            [0, 5.2, 1.58, 3.3, 0.1, 0.1, 0, 0, -0.55],
            [0, 5.2, -1.58, 3.3, 0.1, 0.1, 0, 0, 0.55],
          ];
          for (const [bx, by, bz, bw, bh, bd, rx, ry, rz] of braces) {
            const brace = this.addBox(group, bw, bh, bd, bx, by, bz, 0x4f3722, 'wood');
            brace.rotation.set(rx, ry, rz);
          }
          this.addBox(group, 4.4, 0.3, 4.4, 0, 7.1, 0, 0x6b4b2e, 'wood');
          this.addBox(group, 4.2, 0.12, 0.12, 0, 7.9, 2.05, 0x5d4229, 'wood');
          this.addBox(group, 4.2, 0.12, 0.12, 0, 7.9, -2.05, 0x5d4229, 'wood');
          this.addBox(group, 0.12, 0.12, 4.2, 2.05, 7.9, 0, 0x5d4229, 'wood');
          this.addBox(group, 0.12, 0.12, 4.2, -2.05, 7.9, 0, 0x5d4229, 'wood');
          // Takım bayrağı (korkuluk altına asılı)
          const banner = this.addBox(group, 2.3, 0.58, 0.05, 0, 7.52, 2.1, teamTint, 'fabric');
          banner.castShadow = false;
          // Kiremit piramit çatı + tepelik
          this.addCone(group, 3.25, 1.75, 4, 0, 8.92, 0, 0x7a5444, 'roof', Math.PI / 4);
          this.addBox(group, 0.2, 0.34, 0.2, 0, 9.88, 0, 0x4a3423, 'wood');
          // Merdiven
          for (let i = 0; i < 10; i++) {
            this.addBox(group, 0.6, 0.08, 0.09, 0, 0.7 + i * 0.68, 2.1, 0x4d3b28, 'wood');
          }
          this.addBox(group, 0.08, 7, 0.09, -0.3, 3.5, 2.1, 0x4d3b28, 'wood');
          this.addBox(group, 0.08, 7, 0.09, 0.3, 3.5, 2.1, 0x4d3b28, 'wood');
          break;
        }
        case 'house': {
          // Akdeniz evi: sıvalı duvar, taş temel, ahşap hatıl/kasa, kiremit çatı.
          this.addBox(group, 7, 3.3, 5.4, 0, 1.65, 0, 0xd2c7ab, 'plaster');
          this.addBox(group, 7.24, 0.5, 5.64, 0, 0.25, 0, 0x8b8272, 'plaster');
          this.addBox(group, 7.3, 0.2, 5.7, 0, 3.42, 0, 0x6a4c33, 'wood');
          const roof = this.addCone(group, 5.3, 2.5, 4, 0, 4.55, 0, 0x9a6a52, 'roof', Math.PI / 4);
          roof.scale.z = 0.8;
          this.addBox(group, 0.82, 0.24, 0.82, 0, 3.2, 0, 0x6a4c33, 'wood');
          // Giriş kapısı, sövesi ve basamağı
          this.addBox(group, 1.2, 2.05, 0.14, 0, 1.1, 2.72, 0x5a3d28, 'wood');
          this.addBox(group, 0.14, 2.2, 0.2, -0.68, 1.18, 2.74, 0x74573a, 'wood');
          this.addBox(group, 0.14, 2.2, 0.2, 0.68, 1.18, 2.74, 0x74573a, 'wood');
          this.addBox(group, 1.5, 0.14, 0.22, 0, 2.24, 2.74, 0x74573a, 'wood');
          this.addBox(group, 1.5, 0.16, 0.7, 0, 0.08, 3.0, 0x9c917d, 'plaster');
          // Pencereler: koyu cam, ahşap kasa, kepenk ve denizlik
          for (const wx of [-2.1, 2.1]) {
            this.addBox(group, 1.08, 1.02, 0.12, wx, 1.96, 2.72, 0x2c343a);
            this.addBox(group, 1.3, 0.12, 0.14, wx, 2.52, 2.74, 0x74573a, 'wood');
            this.addBox(group, 1.3, 0.12, 0.14, wx, 1.4, 2.74, 0x74573a, 'wood');
            this.addBox(group, 0.12, 1.24, 0.14, wx - 0.61, 1.96, 2.74, 0x74573a, 'wood');
            this.addBox(group, 0.12, 1.24, 0.14, wx + 0.61, 1.96, 2.74, 0x74573a, 'wood');
            this.addBox(group, 0.3, 1.0, 0.07, wx - 0.88, 1.96, 2.72, 0x627a72, 'wood');
            this.addBox(group, 0.3, 1.0, 0.07, wx + 0.88, 1.96, 2.72, 0x627a72, 'wood');
            this.addBox(group, 1.42, 0.1, 0.24, wx, 1.35, 2.78, 0x9c917d, 'plaster');
          }
          // Yan duvar penceresi + kepenk
          this.addBox(group, 0.12, 0.95, 0.95, 3.52, 2.0, 0.5, 0x2c343a);
          this.addBox(group, 0.14, 1.15, 0.1, 3.54, 2.0, 0.5, 0x74573a, 'wood');
          this.addBox(group, 0.14, 0.1, 1.15, 3.54, 2.52, 0.5, 0x74573a, 'wood');
          // Baca: sıvalı gövde + taş külah
          this.addBox(group, 0.62, 2.1, 0.62, 1.1, 5.3, -0.8, 0x9a8d7a, 'plaster');
          this.addBox(group, 0.8, 0.18, 0.8, 1.1, 6.4, -0.8, 0x6f665c, 'plaster');
          break;
        }
        case 'barn': {
          // Kırmızı ahır: taş temel, hatıl, kiremit çatı, beyaz kayıtlı çift kapı.
          this.addBox(group, 9, 4.6, 7, 0, 2.3, 0, 0x8a4d40, 'plaster');
          this.addBox(group, 9.26, 0.55, 7.26, 0, 0.275, 0, 0x77705f, 'plaster');
          this.addBox(group, 9.3, 0.22, 7.3, 0, 4.65, 0, 0x5d4430, 'wood');
          const roof = this.addCone(group, 6.6, 2.7, 4, 0, 6.05, 0, 0x7a5444, 'roof', Math.PI / 4);
          roof.scale.z = 0.82;
          this.addBox(group, 2.8, 3.4, 0.16, 0, 1.75, 3.52, 0x5a3f2a, 'wood');
          this.addBox(group, 3.16, 0.2, 0.13, 0, 3.64, 3.56, 0xd8d0bd, 'wood');
          this.addBox(group, 3.16, 0.18, 0.13, 0, 0.82, 3.56, 0xd8d0bd, 'wood');
          const braceA = this.addBox(group, 0.17, 3.7, 0.1, 0, 2.15, 3.62, 0xd8d0bd, 'wood');
          braceA.rotation.z = 0.68;
          const braceB = this.addBox(group, 0.17, 3.7, 0.1, 0, 2.15, 3.62, 0xd8d0bd, 'wood');
          braceB.rotation.z = -0.68;
          // Yan pencereler
          for (const sx of [-4.52, 4.52]) {
            for (const sz of [-1.6, 1.6]) {
              this.addBox(group, 0.12, 0.85, 0.95, sx, 2.6, sz, 0x2c343a);
              this.addBox(group, 0.14, 1.05, 0.1, sx, 2.6, sz, 0x5d4430, 'wood');
              this.addBox(group, 0.14, 0.1, 1.15, sx, 3.08, sz, 0x5d4430, 'wood');
            }
          }
          break;
        }
        case 'silo': {
          this.addCyl(group, 2.2, 2.4, 9, 18, 0, 4.5, 0, 0xa9aeb0, 'metal');
          const dome = new THREE.Mesh(
            scaleGeometryUv(new THREE.SphereGeometry(2.25, 18, 8, 0, Math.PI * 2, 0, Math.PI / 2), 9, 4.4),
            this.material(0x8b9295, 'metal'),
          );
          dome.position.y = 9;
          dome.castShadow = true;
          dome.receiveShadow = true;
          group.add(dome);
          for (const y of [0.35, 1.5, 4.5, 7.5, 9.0]) this.addCyl(group, 2.43, 2.43, 0.18, 18, 0, y, 0, 0x646b6d, 'metal');
          this.addCyl(group, 0.3, 0.34, 0.9, 8, 0, 11.3, 0, 0x6f7678, 'metal');
          this.addCyl(group, 0.55, 0.42, 0.22, 8, 0, 11.87, 0, 0x5b6264, 'metal');
          // Dikey merdiven
          for (const sx of [-0.3, 0.3]) {
            this.addBox(group, 0.07, 9.4, 0.07, sx, 4.9, 2.66, 0x555b5d, 'metal');
          }
          for (let ry = 1.0; ry < 9.6; ry += 0.48) {
            this.addBox(group, 0.68, 0.055, 0.055, 0, ry, 2.66, 0x646b6d, 'metal');
          }
          break;
        }
        case 'hut': {
          // Ahşap kulübe: kiremit çatı, ahşap kasa, taş temel.
          this.addBox(group, 4.2, 2.8, 3.6, 0, 1.4, 0, 0x94714a, 'wood');
          this.addBox(group, 4.4, 0.3, 3.8, 0, 0.15, 0, 0x77705f, 'plaster');
          this.addBox(group, 4.34, 0.18, 3.72, 0, 2.84, 0, 0x5f4529, 'wood');
          const roof = this.addCone(group, 3.35, 1.55, 4, 0, 3.55, 0, 0x7a5444, 'roof', Math.PI / 4);
          roof.scale.z = 0.82;
          this.addBox(group, 0.9, 1.7, 0.1, -0.45, 0.88, 1.8, 0x3d2c1d, 'wood');
          this.addBox(group, 1.1, 0.12, 0.14, -0.45, 1.78, 1.81, 0x6b4f33, 'wood');
          this.addBox(group, 0.12, 1.82, 0.14, -0.96, 0.92, 1.81, 0x6b4f33, 'wood');
          this.addBox(group, 0.12, 1.82, 0.14, 0.06, 0.92, 1.81, 0x6b4f33, 'wood');
          this.addBox(group, 0.62, 0.56, 0.1, 1.32, 1.75, 1.81, 0x2c343a);
          this.addBox(group, 0.78, 0.1, 0.13, 1.32, 2.08, 1.82, 0x6b4f33, 'wood');
          this.addBox(group, 0.78, 0.1, 0.13, 1.32, 1.42, 1.82, 0x6b4f33, 'wood');
          this.addBox(group, 0.1, 0.62, 0.13, 1.32, 1.75, 1.82, 0x6b4f33, 'wood');
          break;
        }
        case 'lighthouse': {
          this.addCyl(group, 3.6, 3.9, 1.6, 20, 0, 0.8, 0, 0x9a9484, 'plaster');
          this.addCyl(group, 2.45, 3.05, 0.4, 20, 0, 1.8, 0, 0x7e7868, 'plaster');
          this.addCyl(group, 2.1, 2.9, 12, 20, 0, 7.6, 0, 0xdad3c2, 'plaster');
          for (const y of [3.2, 7.2, 11.2]) this.addCyl(group, 2.62, 2.78, 0.5, 20, 0, y, 0, 0x9a4e43, 'plaster');
          // Galeri konsolu + döşeme + korkuluk
          this.addCyl(group, 2.85, 2.35, 0.45, 20, 0, 13.5, 0, 0x6d6f6b, 'metal');
          this.addCyl(group, 2.95, 2.95, 0.22, 20, 0, 13.85, 0, 0x3f4548, 'metal');
          for (let i = 0; i < 16; i++) {
            const a = (i / 16) * Math.PI * 2;
            this.addBox(group, 0.07, 0.95, 0.07, Math.cos(a) * 2.78, 14.42, Math.sin(a) * 2.78, 0x34393c, 'metal');
          }
          const rail = new THREE.Mesh(
            new THREE.TorusGeometry(2.78, 0.045, 6, 28),
            this.material(0x34393c, 'metal'),
          );
          rail.rotation.x = Math.PI / 2;
          rail.position.y = 14.9;
          group.add(rail);
          // Fener odası: taban, ışıklı cam gövde, dikmeler ve çinko külah
          this.addCyl(group, 1.6, 1.72, 0.35, 16, 0, 14.1, 0, 0x3a3f42, 'metal');
          const lens = new THREE.Mesh(
            new THREE.CylinderGeometry(1.5, 1.55, 1.75, 16),
            this.material(0xffe0a0, null, { emissive: 0xffc36a, emissiveIntensity: 0.85 }),
          );
          lens.position.y = 15.0;
          group.add(lens);
          for (let i = 0; i < 8; i++) {
            const a = (i / 8) * Math.PI * 2;
            this.addBox(group, 0.09, 1.85, 0.09, Math.cos(a) * 1.56, 15.0, Math.sin(a) * 1.56, 0x34393c, 'metal');
          }
          this.addCyl(group, 1.78, 1.78, 0.14, 16, 0, 15.96, 0, 0x34393c, 'metal');
          this.addCone(group, 2.05, 1.45, 16, 0, 16.76, 0, 0x7d4a3e, 'metal');
          this.addCyl(group, 0.07, 0.07, 0.75, 6, 0, 17.8, 0, 0x34393c, 'metal');
          // Giriş kapısı + lento
          this.addBox(group, 1.05, 2.0, 0.2, 0, 1.1, 3.38, 0x4a3a2a, 'wood');
          this.addBox(group, 1.32, 0.18, 0.26, 0, 2.2, 3.38, 0x77705f, 'plaster');
          const light = new THREE.PointLight(0xffd28a, 6, 55, 2);
          light.position.set(0, 14.8, 0);
          light.userData.baseIntensity = 6;
          group.add(light);
          this.pointLights.push(light);
          break;
        }
        case 'crate': {
          this.addBox(group, 1.5, 1.2, 1.5, 0, 0.6, 0, 0x93703f, 'wood');
          this.addBox(group, 1.58, 0.14, 1.58, 0, 1.12, 0, 0x62492c, 'wood');
          this.addBox(group, 1.58, 0.14, 1.58, 0, 0.13, 0, 0x62492c, 'wood');
          this.addBox(group, 0.12, 1.24, 1.56, -0.71, 0.62, 0, 0x62492c, 'wood');
          this.addBox(group, 0.12, 1.24, 1.56, 0.71, 0.62, 0, 0x62492c, 'wood');
          break;
        }
        case 'hay': {
          const cosR = Math.cos(s.rot);
          const sinR = Math.sin(s.rot);
          let minY = s.y;
          for (const [lx, lz] of [[-1.0, -1.0], [1.0, -1.0], [-1.0, 1.0], [1.0, 1.0], [-1.0, 0], [1.0, 0]]) {
            const wx = s.x + lx * cosR + lz * sinR;
            const wz = s.z - lx * sinR + lz * cosR;
            minY = Math.min(minY, heightAt(wx, wz));
          }
          const sink = Math.min(-0.25, (minY - s.y) - 0.08);
          const hy = 1.1 + sink;
          const hayGeo = scaleGeometryUv(new THREE.CylinderGeometry(1.1, 1.1, 2, 16), 8, 2);
          const hay = new THREE.Mesh(hayGeo, this.material(0xc9ab62, 'sand'));
          hay.rotation.z = Math.PI / 2;
          hay.position.y = hy;
          hay.castShadow = true;
          hay.receiveShadow = true;
          group.add(hay);
          const bandMat = this.material(0x5b5348, null);
          for (const bx of [-0.55, 0.55]) {
            const band = new THREE.Mesh(new THREE.TorusGeometry(1.12, 0.035, 5, 18), bandMat);
            band.rotation.y = Math.PI / 2;
            band.position.set(bx, hy, 0);
            group.add(band);
          }
          break;
        }
        case 'radio': {
          this.addCyl(group, 0.42, 0.55, 0.22, 10, 0, 0.11, 0, 0x5f6668, 'metal');
          this.addCyl(group, 0.12, 0.2, 7, 6, 0, 3.5, 0, 0x6f7678, 'metal');
          this.addBox(group, 2.4, 0.12, 0.12, 0, 5.4, 0, 0x8b9294, 'metal');
          this.addBox(group, 0.7, 0.7, 0.5, 0, 6.8, 0, 0x51585a, 'metal');
          const led = new THREE.Mesh(new THREE.SphereGeometry(0.12, 8, 6), this.material(0xff3b30, null, { emissive: 0xff3b30, emissiveIntensity: 2 }));
          led.position.set(0, 7.2, 0);
          group.add(led);
          break;
        }
        case 'sandbag': {
          for (let i = 0; i < 7; i++) {
            const a = (i / 7) * Math.PI * 1.2 - Math.PI * 0.6;
            const x = Math.cos(a) * 2.2;
            const z = Math.sin(a) * 2.2;
            this.addBox(group, 0.9, 0.36, 0.55, x, 0.18, z, 0xb3a374, 'sand', -a);
            this.addBox(group, 0.9, 0.36, 0.55, x, 0.53, z, 0xa8986b, 'sand', -a);
          }
          break;
        }
        case 'fort': {
          // Redcoats tarzı tepe taş kalesi: eğimli zemin eteği, 4 yuvarlak köşe kulesi,
          // mazgallı surlar, ahşap yürüyüş yolu, açık kemerli ana kapı ve uzun sancaklar.
          const stoneLight = 0xa9a08f;
          const stoneMid = 0x8f8778;
          const stoneDark = 0x6c665c;
          const timber = 0x62442a;
          const iron = 0x2f3438;
          const slate = 0x4c545c;

          // Zemin eteği + iç taş avlu döşemesi (yamaçta boşluk bırakmaz)
          this.addBox(group, 10.6 * scale, 1.5 * scale, 9.2 * scale, 0, -0.62 * scale, 0, stoneDark, 'plaster');
          this.addBox(group, 8.2 * scale, 0.2 * scale, 6.8 * scale, 0, 0.1 * scale, 0, stoneMid, 'plaster');

          // Kalın sur duvarları (sol, sağ, arka ve açık kapılı ön duvar)
          this.addBox(group, 1.35 * scale, 4.3 * scale, 7.6 * scale, -4.5 * scale, 2.15 * scale, 0, stoneLight, 'plaster');
          this.addBox(group, 1.35 * scale, 4.3 * scale, 7.6 * scale, 4.5 * scale, 2.15 * scale, 0, stoneLight, 'plaster');
          this.addBox(group, 9.0 * scale, 4.3 * scale, 1.35 * scale, 0, 2.15 * scale, -3.8 * scale, stoneLight, 'plaster');
          this.addBox(group, 2.85 * scale, 4.3 * scale, 1.35 * scale, -3.05 * scale, 2.15 * scale, 3.8 * scale, stoneLight, 'plaster');
          this.addBox(group, 2.85 * scale, 4.3 * scale, 1.35 * scale, 3.05 * scale, 2.15 * scale, 3.8 * scale, stoneLight, 'plaster');

          // Alt koyu taş kaide şeridi + üst saçak/korniş
          for (const [bx, bz, bw, bd] of [
            [-4.5, 0, 1.58, 7.7], [4.5, 0, 1.58, 7.7], [0, -3.8, 9.1, 1.58],
            [-3.05, 3.8, 2.95, 1.58], [3.05, 3.8, 2.95, 1.58],
          ]) {
            this.addBox(group, bw * scale, 0.85 * scale, bd * scale, bx * scale, 0.42 * scale, bz * scale, stoneDark, 'plaster');
            this.addBox(group, (bw + 0.14) * scale, 0.28 * scale, (bd + 0.14) * scale, bx * scale, 4.16 * scale, bz * scale, stoneDark, 'plaster');
          }

          // İç ahşap savunma yürüyüş yolu ve kiriş desteği
          this.addBox(group, 0.9 * scale, 0.22 * scale, 6.4 * scale, -3.45 * scale, 3.15 * scale, 0, timber, 'wood');
          this.addBox(group, 0.9 * scale, 0.22 * scale, 6.4 * scale, 3.45 * scale, 3.15 * scale, 0, timber, 'wood');
          this.addBox(group, 7.4 * scale, 0.22 * scale, 0.9 * scale, 0, 3.15 * scale, -2.75 * scale, timber, 'wood');

          // Mazgal dişleri (battlement merlons)
          for (const lz of [-2.1, -0.7, 0.7, 2.1]) {
            this.addBox(group, 0.42 * scale, 0.88 * scale, 0.82 * scale, -4.96 * scale, 4.72 * scale, lz * scale, stoneMid, 'plaster');
            this.addBox(group, 0.42 * scale, 0.88 * scale, 0.82 * scale, 4.96 * scale, 4.72 * scale, lz * scale, stoneMid, 'plaster');
          }
          for (const lx of [-2.6, -1.3, 0, 1.3, 2.6]) {
            this.addBox(group, 0.82 * scale, 0.88 * scale, 0.42 * scale, lx * scale, 4.72 * scale, -4.26 * scale, stoneMid, 'plaster');
          }
          for (const lx of [-2.65, 2.65]) {
            this.addBox(group, 0.85 * scale, 0.88 * scale, 0.42 * scale, lx * scale, 4.72 * scale, 4.26 * scale, stoneMid, 'plaster');
          }

          // Kemerli ana kapı (açık, yürünebilir) + demir parmaklık uçları + açık ahşap kanatlar
          this.addBox(group, 0.52 * scale, 3.6 * scale, 1.66 * scale, -1.62 * scale, 1.8 * scale, 3.82 * scale, stoneDark, 'plaster');
          this.addBox(group, 0.52 * scale, 3.6 * scale, 1.66 * scale, 1.62 * scale, 1.8 * scale, 3.82 * scale, stoneDark, 'plaster');
          this.addBox(group, 3.7 * scale, 0.85 * scale, 1.72 * scale, 0, 3.92 * scale, 3.82 * scale, stoneDark, 'plaster');
          this.addBox(group, 3.8 * scale, 0.24 * scale, 1.88 * scale, 0, 4.44 * scale, 3.82 * scale, stoneLight, 'plaster');
          // Kemer omuz taşları
          const archL = this.addBox(group, 0.85 * scale, 0.38 * scale, 1.68 * scale, -1.16 * scale, 3.42 * scale, 3.82 * scale, stoneMid, 'plaster');
          archL.rotation.z = 0.45;
          const archR = this.addBox(group, 0.85 * scale, 0.38 * scale, 1.68 * scale, 1.16 * scale, 3.42 * scale, 3.82 * scale, stoneMid, 'plaster');
          archR.rotation.z = -0.45;
          // Açık duran kapı kanatları
          this.addBox(group, 0.14 * scale, 3.1 * scale, 1.25 * scale, -1.35 * scale, 1.55 * scale, 2.55 * scale, timber, 'wood');
          this.addBox(group, 0.14 * scale, 3.1 * scale, 1.25 * scale, 1.35 * scale, 1.55 * scale, 2.55 * scale, timber, 'wood');
          // Kaldırılmış demir parmaklık dişleri
          for (const px of [-0.95, -0.48, 0, 0.48, 0.95]) {
            this.addBox(group, 0.08 * scale, 0.58 * scale, 0.08 * scale, px * scale, 3.24 * scale, 3.95 * scale, iron, 'metal');
          }
          // Kapı üstü takım arması / sancağı
          const gateBanner = this.addBox(group, 1.85 * scale, 0.88 * scale, 0.06 * scale, 0, 4.92 * scale, 4.52 * scale, teamTint, 'fabric');
          gateBanner.castShadow = false;
          this.addBox(group, 2.08 * scale, 0.1 * scale, 0.1 * scale, 0, 5.38 * scale, 4.52 * scale, iron, 'metal');

          // 4 yuvarlak köşe kulesi (arka ikisi yüksek külahlı, ön ikisi mazgallı burç)
          const turrets = [
            { x: -4.5, z: -3.8, h: 6.4, roof: true },
            { x: 4.5, z: -3.8, h: 6.4, roof: true },
            { x: -4.5, z: 3.8, h: 5.2, roof: false },
            { x: 4.5, z: 3.8, h: 5.2, roof: false },
          ];
          for (const t of turrets) {
            const totalH = t.h + 1.3;
            this.addCyl(group, 1.54 * scale, 1.82 * scale, totalH * scale, 12, t.x * scale, (totalH * 0.5 - 1.3) * scale, t.z * scale, stoneLight, 'plaster');
            this.addCyl(group, 1.86 * scale, 1.94 * scale, 0.9 * scale, 12, t.x * scale, 0.1 * scale, t.z * scale, stoneDark, 'plaster');
            this.addCyl(group, 1.72 * scale, 1.58 * scale, 0.42 * scale, 12, t.x * scale, (t.h - 0.18) * scale, t.z * scale, stoneDark, 'plaster');
            // Ok mazgalı yarıkları
            const signZ = t.z >= 0 ? 1 : -1;
            const signX = t.x >= 0 ? 1 : -1;
            this.addBox(group, 0.18 * scale, 0.95 * scale, 0.12 * scale, t.x * scale, 3.6 * scale, (t.z + signZ * 1.62) * scale, 0x1e2226);
            this.addBox(group, 0.12 * scale, 0.95 * scale, 0.18 * scale, (t.x + signX * 1.62) * scale, 3.6 * scale, t.z * scale, 0x1e2226);

            if (t.roof) {
              // Yüksek konik arduvaz kale çatısı + dalgalanan uzun bayrak
              this.addCone(group, 2.08 * scale, 2.85 * scale, 12, t.x * scale, (t.h + 1.42) * scale, t.z * scale, slate, 'roof');
              this.addCyl(group, 0.06 * scale, 0.09 * scale, 2.9 * scale, 6, t.x * scale, (t.h + 3.95) * scale, t.z * scale, iron, 'metal');
              const pennant = this.addBox(group, 2.35 * scale, 0.68 * scale, 0.04 * scale, (t.x + 1.18) * scale, (t.h + 4.92) * scale, t.z * scale, teamTint, 'fabric');
              pennant.castShadow = false;
            } else {
              // Ön burç üstü taş siper dişleri + asılı dikey duvar sancağı
              for (let i = 0; i < 6; i++) {
                const a = (i / 6) * Math.PI * 2;
                this.addBox(
                  group,
                  0.62 * scale,
                  0.78 * scale,
                  0.38 * scale,
                  (t.x + Math.cos(a) * 1.54) * scale,
                  (t.h + 0.4) * scale,
                  (t.z + Math.sin(a) * 1.54) * scale,
                  stoneMid,
                  'plaster',
                  -a + Math.PI / 2,
                );
              }
              const frontTapestry = this.addBox(group, 0.95 * scale, 2.3 * scale, 0.05 * scale, t.x * scale, 3.15 * scale, (t.z + 1.72) * scale, teamTint, 'fabric');
              frontTapestry.castShadow = false;
              this.addBox(group, 1.12 * scale, 0.09 * scale, 0.09 * scale, t.x * scale, 4.32 * scale, (t.z + 1.72) * scale, iron, 'metal');
            }
          }
          break;
        }
        case 'bunker': {
          // Tahkimatlı askeri beton korugan & komuta binası
          this.addBox(group, 7.4 * scale, 3.2 * scale, 6.2 * scale, 0, 1.6 * scale, 0, 0x8a8a80, 'plaster');
          this.addBox(group, 7.7 * scale, 0.5 * scale, 6.5 * scale, 0, 0.25 * scale, 0, 0x6f6f66, 'plaster');
          this.addBox(group, 8.0 * scale, 0.45 * scale, 6.8 * scale, 0, 3.35 * scale, 0, 0x5f635d, 'metal');
          // Takım rengi şerit
          this.addBox(group, 7.46 * scale, 0.3 * scale, 6.26 * scale, 0, 2.78 * scale, 0, teamTint);
          // Korugan mazgalları: koyu iç + beton lento ve denizlik
          for (const sx of [-1.65, 1.65]) {
            this.addBox(group, 2.25 * scale, 0.58 * scale, 0.12 * scale, sx * scale, 1.86 * scale, 3.12 * scale, 0x20262a);
            this.addBox(group, 2.55 * scale, 0.16 * scale, 0.18 * scale, sx * scale, 2.24 * scale, 3.12 * scale, 0x9c9c92, 'plaster');
            this.addBox(group, 2.62 * scale, 0.14 * scale, 0.22 * scale, sx * scale, 1.49 * scale, 3.14 * scale, 0x9c9c92, 'plaster');
          }
          // Arka çelik kapı
          this.addBox(group, 1.5 * scale, 2.3 * scale, 0.18 * scale, 0, 1.15 * scale, -3.12 * scale, 0x3f474a, 'metal');
          this.addBox(group, 1.82 * scale, 0.16 * scale, 0.24 * scale, 0, 2.38 * scale, -3.14 * scale, 0x6c6f68, 'metal');
          // Çatı kum torbası siperi (iki sıra) + anten + havalandırma bacaları
          this.addBox(group, 7.2 * scale, 0.42 * scale, 0.5 * scale, 0, 3.78 * scale, 2.9 * scale, 0xa8986b, 'sand');
          this.addBox(group, 6.2 * scale, 0.4 * scale, 0.48 * scale, 0.4 * scale, 4.18 * scale, 2.9 * scale, 0x9c8d64, 'sand');
          this.addCyl(group, 0.06, 0.09, 3.2, 6, -2.6 * scale, 5.1 * scale, -2.1 * scale, 0x3b4042, 'metal');
          this.addCyl(group, 0.24, 0.28, 0.55, 8, 1.9 * scale, 3.85 * scale, -1.6 * scale, 0x5f635d, 'metal');
          this.addCyl(group, 0.24, 0.28, 0.55, 8, 2.7 * scale, 3.85 * scale, -1.6 * scale, 0x5f635d, 'metal');
          break;
        }
        case 'hesco': {
          // Askeri HESCO tahkimat siper duvarı (3 hücreli): kum-jeotekstil gövde, çelik kafes
          for (const ox of [-2.0, 0, 2.0]) {
            this.addBox(group, 1.85, 2.0, 1.65, ox, 1.0, 0, 0xa3936c, 'sand');
            this.addBox(group, 1.92, 0.14, 1.72, ox, 1.92, 0, 0x5f665c, 'metal');
            this.addBox(group, 1.92, 0.14, 1.72, ox, 1.0, 0, 0x5f665c, 'metal');
            this.addBox(group, 1.93, 0.12, 1.73, ox, 0.06, 0, 0x5f665c, 'metal');
          }
          for (const ox of [-2.95, -1.02, 1.02, 2.95]) {
            for (const oz of [-0.84, 0.84]) {
              this.addBox(group, 0.07, 2.04, 0.07, ox, 1.02, oz, 0x5f665c, 'metal');
            }
          }
          this.addBox(group, 5.6, 0.24, 0.08, 0, 1.45, 0.87, teamTint, 'fabric');
          break;
        }
        default:
          break;
      }
      structureRoot.add(group);
    }
    this._structureRoot = structureRoot;
  }

  buildDock() {
    const group = new THREE.Group();
    // İskele en yüksek kıyı kenarından (+0.22 m) üstte kesintisiz eğimli olarak uzanır.
    const dockY = (z) => Math.max(2.1, heightAt(25.8, z), heightAt(30, z), heightAt(34.2, z)) + 0.22;
    for (let z = 516; z < 612; z += 4) {
      const z2 = Math.min(614, z + 4);
      const dz = z2 - z;
      const y1 = z === 516 ? Math.max(2.1, heightAt(30, z)) + 0.04 : dockY(z);
      const y2 = dockY(z2);
      const dy = y2 - y1;
      const len = Math.hypot(dz, dy);
      const deck = this.addBox(group, 9, 0.22, len + 0.14, 30, (y1 + y2) * 0.5, (z + z2) * 0.5, 0xa9885c, 'wood');
      deck.rotation.x = -Math.atan2(dy, dz);
      // Kirişler ve kazıklar (iskele altı boydan boya)
      if ((z - 520) % 8 === 0 && z >= 520) {
        const by = dockY(z);
        this.addBox(group, 0.24, 0.3, 4.0, 26.2, by - 0.24, z, 0x6b5035, 'wood');
        this.addBox(group, 0.24, 0.3, 4.0, 33.8, by - 0.24, z, 0x6b5035, 'wood');
        for (const x of [26.4, 33.6]) {
          const ground = heightAt(x, z);
          const postH = Math.max(2, by - ground + 2.2);
          this.addCyl(group, 0.22, 0.27, postH, 8, x, by - postH / 2 + 0.1, z, 0x6b4d31, 'wood');
        }
      }
    }
    // Korkuluk direkleri ve iskele eğimini takip eden segmentli küpeşte
    const railZs = [];
    for (let z = 526; z <= 610; z += 12) railZs.push(z);
    for (const x of [25.8, 34.2]) {
      for (let i = 0; i < railZs.length; i++) {
        const z = railZs[i];
        const y = dockY(z);
        this.addBox(group, 0.13, 1.15, 0.13, x, y + 0.58, z, 0x74543a, 'wood');
        if (i < railZs.length - 1) {
          const z2 = railZs[i + 1];
          const y2 = dockY(z2);
          const dz = z2 - z;
          const dy = y2 - y;
          const len = Math.hypot(dz, dy);
          const rail = this.addBox(group, 0.09, 0.09, len + 0.06, x, (y + y2) * 0.5 + 1.02, (z + z2) * 0.5, 0x7e5d40, 'wood');
          rail.rotation.x = -Math.atan2(dy, dz);
        }
      }
    }
    // İskele sonunda fener ve sandık
    const endY = dockY(606) + 0.11;
    this.addBox(group, 0.13, 3.2, 0.13, 33.2, endY + 1.6, 606, 0x3d3d3d, 'metal');
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.28, 8, 6), this.material(0xffd28a, null, { emissive: 0xffd28a, emissiveIntensity: 1.8 }));
    lamp.position.set(33.2, endY + 3.3, 606);
    group.add(lamp);
    const lampLight = new THREE.PointLight(0xffc46a, 3, 22, 2);
    lampLight.position.set(33.2, endY + 3.2, 606);
    lampLight.userData.baseIntensity = 3;
    group.add(lampLight);
    this.pointLights.push(lampLight);
    this.addBox(group, 1.4, 1.1, 1.4, 27, endY + 0.55, 604, 0x93703f, 'wood');
    this.addBox(group, 1.46, 0.12, 1.46, 27, endY + 1.12, 604, 0x62492c, 'wood');
    this.bakeStaticGroups([this._structureRoot, group]);
    this._structureRoot = null;
  }

  buildZoneVisuals() {
    const stonePostGeo = scaleGeometryUv(new THREE.CylinderGeometry(0.28, 0.36, 2.2, 8), 1.4, 1.3);
    const stoneCapGeo = scaleGeometryUv(new THREE.BoxGeometry(0.84, 0.24, 0.84), 0.8, 0.8);
    const postMat = this.material(0x9a9282, 'plaster');
    const padGeo = new THREE.CylinderGeometry(4.2, 4.9, 0.46, 8);
    const padTopGeo = new THREE.CylinderGeometry(3.4, 3.7, 0.22, 8);
    for (const pg of [padGeo, padTopGeo]) {
      const p = pg.attributes.position;
      const u = pg.attributes.uv;
      for (let i = 0; i < p.count; i++) u.setXY(i, p.getX(i) / 2.2 + 0.5, p.getZ(i) / 2.2 + 0.5);
    }
    const stoneBaseMat = this.material(0x7c7568, 'plaster');
    const stoneRimMat = this.material(0xa49b8b, 'plaster');
    const poleMat = this.material(0x4b3b2c, 'wood');
    const finialMat = this.material(0xe8be5a, null, { metalness: 0.7, roughness: 0.3 });

    for (const zone of ZONES) {
      const group = new THREE.Group();
      group.position.set(zone.x, zone.y, zone.z);
      const ownerColor = zone.team ? TEAMS[zone.team].color : 0xd7dee2;
      const flagColor = zone.team ? TEAMS[zone.team].color : 0xe6dfd0;

      // Kale tipi kademeli taş bayrak kaidesi + takım halkası
      const pad = new THREE.Mesh(padGeo, stoneBaseMat);
      pad.position.y = 0.2;
      pad.receiveShadow = true;
      pad.castShadow = true;
      group.add(pad);
      const padTop = new THREE.Mesh(padTopGeo, stoneRimMat);
      padTop.position.y = 0.52;
      padTop.receiveShadow = true;
      padTop.castShadow = true;
      group.add(padTop);

      const padRingMat = new THREE.MeshBasicMaterial({
        color: ownerColor,
        side: THREE.DoubleSide,
      });
      const padRing = new THREE.Mesh(new THREE.RingGeometry(2.65, 3.25, 32), padRingMat);
      padRing.rotation.x = -Math.PI / 2;
      padRing.position.y = 0.64;
      group.add(padRing);

      // Ele geçirme sınırı halkası
      const ringMat = new THREE.MeshBasicMaterial({
        color: ownerColor,
        transparent: true,
        opacity: 0.66,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const ring = new THREE.Mesh(new THREE.RingGeometry(zone.captureRadius - 1.45, zone.captureRadius, 80), ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.14;
      ring.renderOrder = 3;
      group.add(ring);

      const innerMat = new THREE.MeshBasicMaterial({
        color: ownerColor,
        transparent: true,
        opacity: 0.085,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const inner = new THREE.Mesh(new THREE.CircleGeometry(zone.captureRadius - 1.5, 64), innerMat);
      inner.rotation.x = -Math.PI / 2;
      inner.position.y = 0.09;
      inner.renderOrder = 3;
      group.add(inner);

      // 8 kale stili taş sınır babası + tepe takım işareti (bölge başına 2 birleştirilmiş mesh)
      const postParts = [];
      const beaconParts = [];
      const beaconBaseGeo = new THREE.BoxGeometry(0.48, 0.52, 0.48);
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        const px = Math.cos(a) * zone.captureRadius;
        const pz = Math.sin(a) * zone.captureRadius;
        const py = heightAt(zone.x + px, zone.z + pz) - zone.y;
        const pg = stonePostGeo.clone();
        pg.translate(px, py + 1.0, pz);
        postParts.push(pg);
        const cg = stoneCapGeo.clone();
        cg.translate(px, py + 2.18, pz);
        postParts.push(cg);
        const bg = beaconBaseGeo.clone();
        bg.translate(px, py + 2.58, pz);
        beaconParts.push(bg);
      }
      beaconBaseGeo.dispose();
      const postsMesh = new THREE.Mesh(mergeNonIndexedGeometries(postParts), postMat);
      postsMesh.castShadow = true;
      postsMesh.receiveShadow = true;
      group.add(postsMesh);
      const beaconsMesh = new THREE.Mesh(mergeNonIndexedGeometries(beaconParts), padRingMat);
      group.add(beaconsMesh);
      for (const g of postParts) g.dispose();
      for (const g of beaconParts) g.dispose();

      // Görkemli 16m bayrak direği (uzaktan kolayca okunan savaş sancağı direği)
      const pole = new THREE.Mesh(
        new THREE.CylinderGeometry(0.14, 0.24, 16.0, 10),
        poleMat,
      );
      pole.position.y = 8.4;
      pole.castShadow = true;
      group.add(pole);
      const knob = new THREE.Mesh(new THREE.SphereGeometry(0.36, 10, 8), finialMat);
      knob.position.y = 16.55;
      knob.castShadow = true;
      group.add(knob);

      // Dev Yüksek Görünürlüklü Savaş Sancağı (6.6m x 3.5m) — 300m+ mesafeden okunur
      const flagMat = this.pbrMaterial('fabric', { color: flagColor, side: THREE.DoubleSide, uniqueKey: `zone:${zone.id}` });
      const flagGeo = new THREE.PlaneGeometry(6.6, 3.5, 14, 6);
      scaleGeometryUv(flagGeo, 9, 4.8);
      const flag = new THREE.Mesh(flagGeo, flagMat);
      flag.position.set(3.3, 14.3, 0);
      flag.castShadow = true;
      const flagBase = new Float32Array(flagGeo.attributes.position.array);
      const flagGroup = new THREE.Group();
      flagGroup.rotation.y = zone.angle || 0;
      flagGroup.add(flag);
      group.add(flagGroup);

      // Işık sütunu
      const beamMat = new THREE.MeshBasicMaterial({
        color: ownerColor,
        transparent: true,
        opacity: 0.075,
        side: THREE.DoubleSide,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const beam = new THREE.Mesh(new THREE.CylinderGeometry(1.6, 5.6, 46, 16, 1, true), beamMat);
      beam.position.y = 23;
      beam.renderOrder = 3;
      group.add(beam);

      // Yüksek Kontrastlı Üs İsim Tabelası
      const canvas = document.createElement('canvas');
      canvas.width = 512;
      canvas.height = 144;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = 'rgba(6, 11, 15, 0.86)';
      ctx.fillRect(8, 22, 496, 96);
      ctx.strokeStyle = 'rgba(240, 178, 74, 0.55)';
      ctx.lineWidth = 3;
      ctx.strokeRect(8, 22, 496, 96);
      ctx.fillStyle = zone.team ? TEAMS[zone.team].css : '#f0b24a';
      ctx.fillRect(8, 22, 10, 96);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 38px Segoe UI, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(zone.name.toLocaleUpperCase('tr-TR'), 260, 56);
      ctx.fillStyle = '#f0b24a';
      ctx.font = 'bold 20px Segoe UI, sans-serif';
      ctx.fillText(`★ ${zone.label.toLocaleUpperCase('tr-TR')} ★`, 260, 94);
      const tex = new THREE.CanvasTexture(canvas);
      tex.colorSpace = THREE.SRGBColorSpace;
      const spriteMat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false });
      const sprite = new THREE.Sprite(spriteMat);
      sprite.position.y = 18.4;
      sprite.scale.set(9.6, 2.7, 1);
      sprite.renderOrder = 3;
      group.add(sprite);

      this.scene.add(group);
      this.zoneVisuals.set(zone.id, {
        group, ringMat, innerMat, beamMat, flagMat, padRingMat, flag, flagGeo, flagBase, beam,
        sprite, spriteMat,
        phase: Math.random() * Math.PI * 2,
      });
      this.zoneOwners.set(zone.id, zone.team);
    }
    stonePostGeo.dispose();
    stoneCapGeo.dispose();
    padGeo.dispose();
    padTopGeo.dispose();
  }

  setZoneOwner(id, owner) {
    if (this.zoneOwners.get(id) === owner) return;
    this.zoneOwners.set(id, owner);
    const v = this.zoneVisuals.get(id);
    if (!v) return;
    const base = owner ? TEAMS[owner].color : 0xd7dee2;
    const c = new THREE.Color(base);
    v.ringMat.color.copy(c);
    v.innerMat.color.copy(c);
    v.beamMat.color.copy(c);
    v.flagMat.color.copy(c);
    if (v.padRingMat) v.padRingMat.color.copy(c);
  }

  setCascadedShadowsEnabled(enabled) {
    if (!this.csm) return;
    this.csmEnabled = enabled;
    for (const l of this.csm.lights) {
      l.visible = enabled;
      l.castShadow = enabled;
    }
    if (this.sun) {
      this.sun.visible = !enabled;
      this.sun.castShadow = enabled || this.quality !== 'lowest';
    }
    if (this.fill) this.fill.visible = !enabled;
    this._sunHasFocus = false;
  }

  setQuality(level = 'normal') {
    this.quality = level;
    const csmOn = this.isCsmQuality(level);
    const shadowsOn = level !== 'lowest';
    const ultra = level === 'ultra';
    if (this.csm) {
      this.setCascadedShadowsEnabled(csmOn);
    } else if (this.sun) {
      this.sun.castShadow = shadowsOn;
    }
    if (this.sun) {
      const shadowSize = ultra ? 2048 : 1024;
      if (this.sun.shadow.mapSize.x !== shadowSize || this.sun.shadow.mapSize.y !== shadowSize) {
        this.sun.shadow.mapSize.set(shadowSize, shadowSize);
        if (this.sun.shadow.map) {
          this.sun.shadow.map.dispose();
          this.sun.shadow.map = null;
        }
      }
      this.sun.castShadow = shadowsOn;
    }
    for (const m of this.treeMeshes) m.castShadow = shadowsOn;
    for (const m of this.palmMeshes) {
      m.visible = level !== 'lowest';
      m.castShadow = shadowsOn;
    }
    for (const m of this.bushMeshes) {
      m.visible = level !== 'lowest';
      m.castShadow = false;
      m.count = level === 'low' ? Math.ceil(m.userData.fullCount * 0.5) : m.userData.fullCount;
    }
    if (this.grassMesh) {
      this.grassMesh.visible = level !== 'lowest';
      this.grassMesh.castShadow = false;
      this.grassMesh.count = level === 'low' ? Math.min(450, this.grassMesh.userData.fullCount) : this.grassMesh.userData.fullCount;
    }
    if (this.nearGrass) {
      const limit = this.nearGrassLimit(level);
      this.nearGrass.visible = limit > 0;
      this.nearGrass.castShadow = false;
      this.nearGrass.userData.fullCount = limit;
      if (limit <= 0) this.nearGrass.count = 0;
      this.nearGrassCenter.x = 1e9;
      this.nearGrassCenter.z = 1e9;
      this.nearGrassTimer = 0;
      this._nearJob = null;
    }
    for (const l of this.pointLights) {
      l.intensity = l.userData.baseIntensity || 3;
      l.visible = ultra;
    }
    for (const v of this.zoneVisuals.values()) {
      v.beam.visible = level !== 'lowest';
      v.flag.castShadow = shadowsOn;
    }
    if (this.leafCards) {
      this.leafCards.visible = level !== 'lowest';
      this.leafCards.castShadow = false;
      this.leafCards.count = level === 'low'
        ? Math.ceil(this.leafCards.userData.fullCount * 0.55)
        : this.leafCards.userData.fullCount;
    }
    if (this.skyMat) {
      const octaves = this.skyCloudOctaves(level);
      if (this.skyMat.defines.CLOUD_OCTAVES !== octaves) {
        this.skyMat.defines.CLOUD_OCTAVES = octaves;
        this.skyMat.needsUpdate = true;
      }
    }
  }

  setCameraUnderwater(under) {
    const flag = !!under;
    if (flag === this._isUnderwater) return;
    this._isUnderwater = flag;
    this.scene.fog = flag ? this.underFog : this.aboveFog;
    this.scene.background = flag ? this.underBg : this.aboveBg;
    if (this.sky) this.sky.visible = !flag;
  }

  update(dt, camera, focusPos) {
    this.time += dt;
    if (camera) this.setCameraUnderwater(camera.position.y < WORLD.waterLevel);
    if (this.waterMat) {
      this.waterMat.uniforms.uTime.value = this.time;
      this.waterMat.uniforms.uCamPos.value.copy(camera.position);
    }
    if (this.sky) this.sky.material.uniforms.uTime.value = this.time;
    if (this.grassWind) this.grassWind.value = this.time;
    if (this.leafWind) this.leafWind.value = this.time;
    if (this.nearGrass) {
      this.nearGrassTimer -= dt;
      if (this.nearGrass.visible && this.nearGrassTimer <= 0) {
        const dx = camera.position.x - this.nearGrassCenter.x;
        const dz = camera.position.z - this.nearGrassCenter.z;
        if (dx * dx + dz * dz > 9) {
          this.nearGrassCenter.x = camera.position.x;
          this.nearGrassCenter.z = camera.position.z;
          this.rebuildNearGrass(camera.position.x, camera.position.z);
          this.nearGrassTimer = 0.2;
        }
      }
    }
    // Bayraklar dalgalansın (20 Hz CPU/GPU güncellemesi) ve üs içindeyken 3B tabela/ışık sütunu HUD'u bozmasın.
    this.flagTimer = (this.flagTimer || 0) + dt;
    const animateFlags = this.flagTimer >= 0.05;
    if (animateFlags) this.flagTimer = 0;
    const maxFlagDistSq = this.quality === 'low' ? 160 * 160 : 280 * 280;
    for (const v of this.zoneVisuals.values()) {
      const dx = v.group.position.x - camera.position.x;
      const dz = v.group.position.z - camera.position.z;
      const distSq = dx * dx + dz * dz;
      const dist = Math.sqrt(distSq);
      // Üs içindeyken üst skor tablosu ve gökyüzünü bozan 3B tabela + konik ışığı yumuşakça gizle.
      const fade = clamp((dist - 14) / 14, 0, 1);
      if (v.spriteMat) {
        v.spriteMat.opacity = fade;
        v.sprite.visible = fade > 0.02;
      }
      if (v.beamMat) {
        const beamOp = 0.075 * clamp((dist - 16) / 16, 0, 1);
        v.beamMat.opacity = beamOp;
        v.beam.visible = beamOp > 0.002;
      }
      if (!animateFlags || this.quality === 'lowest' || distSq > maxFlagDistSq) continue;
      const pos = v.flagGeo.attributes.position;
      const phase = v.phase || 0;
      for (let i = 0; i < pos.count; i++) {
        const bx = v.flagBase[i * 3];
        const by = v.flagBase[i * 3 + 1];
        const t = (bx + 3.3) / 6.6;
        pos.setZ(i, Math.sin(bx * 2.1 + this.time * 4.4 + by * 0.6 + phase) * 0.36 * t);
        pos.setY(i, by + Math.sin(bx * 1.1 + this.time * 2.1 + phase * 0.6) * 0.1 * t);
      }
      pos.needsUpdate = true;
    }
    // Gölge kamerası: oyunda oyuncuyu takip eder (dar, keskin alan); menüde
    // tüm adayı kapsayacak şekilde genişler. Işık yönü sabit kaldığı için
    // gölgeler gökyüzündeki güneş lekesiyle aynı taraftan düşer.
    if (this.sun) {
      if (focusPos) {
        this.setShadowExtent(75);
        this.sun.position.copy(focusPos).add(SUN_OFFSET);
        this.sun.target.position.copy(focusPos);
      } else {
        this.setShadowExtent(620);
        this.sun.position.copy(SUN_OFFSET);
        this.sun.target.position.set(0, 20, 0);
      }
      this.sun.target.updateMatrixWorld();
    }
    if (this.csm && this.csmEnabled) {
      camera.updateMatrixWorld();
      this.csm.update();
      this.csm.updateUniforms();
      if (this._appliedCascades !== this.csm.cascades) {
        this._appliedCascades = this.csm.cascades;
        this.applyCascadedMaterials(this.scene);
      }
    }
  }
}
