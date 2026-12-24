// Birinci şahıs silah modelleri, geri tepme, iz ve isabet efektleri.
import * as THREE from '/vendor/three.module.js';
import { weaponFor } from '/shared/weapons.js';
import { heightAt, terrainRay, rayObstacle } from '/shared/map.js';
import { clamp } from '/shared/config.js';
import { markReflective } from './ssr-lite.js';

const _tmpOrigin = new THREE.Vector3();
const _tmpEnd = new THREE.Vector3();
const _tmpMuzzle = new THREE.Vector3();
const _tmpDir = new THREE.Vector3();
const _tmpShort = new THREE.Vector3();
const _tmpLookTarget = new THREE.Vector3();

const PROJ_TRAIL_VERTS = 5;
const PROJ_POOL_SIZE = 48;
const LOCAL_MAX_ARRIVAL = 0.14;
const SHOTGUN_AIR_DIST = 22;

const SPARK_COLORS = [
  [1.0, 0.94, 0.62],
  [1.0, 0.72, 0.24],
  [1.0, 0.52, 0.12],
];

const BLOOD_COLORS = [
  [0.88, 0.018, 0.016],
  [0.54, 0.008, 0.009],
  [1.0, 0.055, 0.035],
  [0.72, 0.012, 0.014],
];
const BLOOD_HEAD_COLORS = [
  [1.0, 0.08, 0.045],
  [0.95, 0.02, 0.018],
  [0.68, 0.009, 0.01],
];
const DUST_COLORS = [
  [0.72, 0.65, 0.50],
  [0.56, 0.50, 0.39],
  [0.42, 0.38, 0.31],
  [0.80, 0.74, 0.60],
];
const DEBRIS_COLORS = [
  [0.24, 0.20, 0.18],
  [0.36, 0.16, 0.14],
  [0.18, 0.17, 0.16],
];
const SMOKE_COLORS = [
  [0.76, 0.78, 0.80],
  [0.60, 0.62, 0.64],
];

function createParticlePool(scene, capacity, size, opacity, map, blending = THREE.NormalBlending) {
  const geo = new THREE.BufferGeometry();
  const positions = new Float32Array(capacity * 3);
  const colors = new Float32Array(capacity * 3);
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.setDrawRange(0, 0);
  const mat = new THREE.PointsMaterial({
    size,
    map,
    vertexColors: true,
    transparent: true,
    opacity,
    blending,
    depthWrite: false,
    sizeAttenuation: true,
  });
  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  points.renderOrder = blending === THREE.AdditiveBlending ? 6 : 4;
  scene.add(points);
  return {
    capacity,
    count: 0,
    hadCount: false,
    geo,
    points,
    positions,
    colors,
    x: new Float32Array(capacity),
    y: new Float32Array(capacity),
    z: new Float32Array(capacity),
    vx: new Float32Array(capacity),
    vy: new Float32Array(capacity),
    vz: new Float32Array(capacity),
    life: new Float32Array(capacity),
    max: new Float32Array(capacity),
    grav: new Float32Array(capacity),
    r: new Float32Array(capacity),
    g: new Float32Array(capacity),
    b: new Float32Array(capacity),
  };
}

function closestDistToSegment(cx, cy, cz, ax, ay, az, bx, by, bz, minT = 0.02) {
  const vx = bx - ax;
  const vy = by - ay;
  const vz = bz - az;
  const lenSq = vx * vx + vy * vy + vz * vz;
  if (lenSq < 1e-4) return Infinity;
  const t = ((cx - ax) * vx + (cy - ay) * vy + (cz - az) * vz) / lenSq;
  // Mermi atıcının namlusunda (t<=minT) kameranın arkasında/yanındaysa vızıltı çalma.
  if (t <= minT) return Infinity;
  const tc = t > 1 ? 1 : t;
  const px = ax + vx * tc;
  const py = ay + vy * tc;
  const pz = az + vz * tc;
  return Math.hypot(cx - px, cy - py, cz - pz);
}

const GUN_MAT = {
  metal: new THREE.MeshStandardMaterial({ color: 0x7c878e, roughness: 0.38, metalness: 0.55, flatShading: true, emissive: 0x20272b, emissiveIntensity: 0.45 }),
  dark: new THREE.MeshStandardMaterial({ color: 0x2f363a, roughness: 0.62, metalness: 0.28, flatShading: true, emissive: 0x121618, emissiveIntensity: 0.4 }),
  blade: new THREE.MeshStandardMaterial({ color: 0xe4edf2, roughness: 0.18, metalness: 0.88, flatShading: true, emissive: 0x35424a, emissiveIntensity: 0.45 }),
  wood: new THREE.MeshStandardMaterial({ color: 0x7a5636, roughness: 0.82, flatShading: true, emissive: 0x241609, emissiveIntensity: 0.35 }),
  tan: new THREE.MeshStandardMaterial({ color: 0xa68e63, roughness: 0.68, metalness: 0.15, flatShading: true, emissive: 0x2a2214, emissiveIntensity: 0.38 }),
  accent: new THREE.MeshStandardMaterial({ color: 0xe8b858, roughness: 0.4, metalness: 0.35, flatShading: true, emissive: 0x4a2e08, emissiveIntensity: 0.6 }),
  tritium: new THREE.MeshStandardMaterial({ color: 0x46ff88, emissive: 0x28e066, emissiveIntensity: 1.6 }),
  glove: new THREE.MeshStandardMaterial({ color: 0x302b25, roughness: 0.88, flatShading: true, emissive: 0x120f0c, emissiveIntensity: 0.35 }),
  sleeve: new THREE.MeshStandardMaterial({ color: 0x4b5340, roughness: 0.9, flatShading: true, emissive: 0x151811, emissiveIntensity: 0.35 }),
};

// Silahı kavrayan eldivenli elleri ve kolu ekler; birinci şahıs görünümünü tamamlar.
function addHands(g, gripZ, supportZ, supportX = 0) {
  part(0.105, 0.125, 0.14, 0.015, -0.17, gripZ + 0.03, GUN_MAT.glove, g, [0.18, 0, 0.05]);
  part(0.045, 0.085, 0.07, -0.045, -0.15, gripZ + 0.005, GUN_MAT.glove, g, [0.1, 0, 0.35]);
  part(0.125, 0.13, 0.34, 0.035, -0.21, gripZ + 0.23, GUN_MAT.sleeve, g, [0.22, 0, 0.03]);

  part(0.1, 0.105, 0.16, supportX, -0.13, supportZ, GUN_MAT.glove, g, [0.06, 0, -0.04]);
  part(0.04, 0.075, 0.06, supportX + 0.05, -0.1, supportZ - 0.04, GUN_MAT.glove, g, [0, 0, -0.3]);
  part(0.12, 0.125, 0.32, supportX - 0.02, -0.17, supportZ + 0.21, GUN_MAT.sleeve, g, [0.16, 0, -0.05]);
}

function part(w, h, d, x, y, z, mat, parent, rot = null) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  m.position.set(x, y, z);
  if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
  m.castShadow = false;
  m.receiveShadow = false;
  parent.add(m);
  return m;
}

function cyl(r1, r2, h, x, y, z, mat, parent, rot = null, seg = 8) {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(r1, r2, h, seg), mat);
  m.position.set(x, y, z);
  if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
  parent.add(m);
  return m;
}

function buildPistol() {
  const g = new THREE.Group();
  part(0.075, 0.085, 0.34, 0, 0.02, -0.08, GUN_MAT.metal, g);
  part(0.07, 0.06, 0.3, 0, -0.04, -0.1, GUN_MAT.dark, g);
  part(0.075, 0.2, 0.11, 0, -0.13, 0.02, GUN_MAT.dark, g, [0.22, 0, 0]);
  part(0.05, 0.05, 0.14, 0, -0.1, -0.12, GUN_MAT.dark, g);
  part(0.02, 0.03, 0.02, 0, 0.08, -0.2, GUN_MAT.accent, g);
  addHands(g, 0.02, -0.03, 0.055);
  const muzzle = new THREE.Object3D();
  muzzle.position.set(0, 0.02, -0.27);
  g.add(muzzle);
  return { group: g, muzzle, hip: new THREE.Vector3(0.16, -0.18, -0.49), ads: new THREE.Vector3(0.0, -0.095, -0.36) };
}

function buildShotgun() {
  const g = new THREE.Group();
  part(0.09, 0.12, 0.55, 0, 0, -0.18, GUN_MAT.dark, g);
  cyl(0.035, 0.035, 0.75, 0, 0.045, -0.5, GUN_MAT.metal, g, [Math.PI / 2, 0, 0]);
  cyl(0.05, 0.05, 0.42, 0, -0.045, -0.42, GUN_MAT.metal, g, [Math.PI / 2, 0, 0]);
  part(0.095, 0.07, 0.3, 0, -0.02, 0.16, GUN_MAT.wood, g);
  part(0.1, 0.11, 0.18, 0, -0.01, -0.3, GUN_MAT.tan, g);
  part(0.03, 0.02, 0.3, 0, 0.1, -0.3, GUN_MAT.dark, g);
  part(0.014, 0.016, 0.02, 0, 0.115, -0.44, GUN_MAT.accent, g);
  addHands(g, 0.08, -0.42);
  const muzzle = new THREE.Object3D();
  muzzle.position.set(0, 0.045, -0.88);
  g.add(muzzle);
  return { group: g, muzzle, hip: new THREE.Vector3(0.22, -0.21, -0.54), ads: new THREE.Vector3(0.0, -0.058, -0.42) };
}

function buildSniper() {
  const g = new THREE.Group();
  part(0.085, 0.11, 0.85, 0, 0, -0.3, GUN_MAT.dark, g);
  cyl(0.028, 0.028, 1.0, 0, 0.045, -0.62, GUN_MAT.metal, g, [Math.PI / 2, 0, 0]);
  cyl(0.055, 0.055, 0.42, 0, 0.13, -0.26, GUN_MAT.metal, g, [Math.PI / 2, 0, 0]);
  cyl(0.065, 0.065, 0.06, 0, 0.13, -0.48, GUN_MAT.dark, g, [Math.PI / 2, 0, 0]);
  cyl(0.05, 0.05, 0.06, 0, 0.13, -0.04, GUN_MAT.dark, g, [Math.PI / 2, 0, 0]);
  part(0.09, 0.16, 0.42, 0, -0.06, 0.24, GUN_MAT.wood, g);
  part(0.1, 0.07, 0.22, 0, -0.02, -0.05, GUN_MAT.tan, g);
  part(0.04, 0.22, 0.04, -0.05, -0.16, -0.45, GUN_MAT.metal, g, [0, 0, 0.3]);
  part(0.04, 0.22, 0.04, 0.05, -0.16, -0.45, GUN_MAT.metal, g, [0, 0, -0.3]);
  addHands(g, 0.08, -0.18);
  const muzzle = new THREE.Object3D();
  muzzle.position.set(0, 0.045, -1.14);
  g.add(muzzle);
  return { group: g, muzzle, hip: new THREE.Vector3(0.23, -0.21, -0.56), ads: new THREE.Vector3(0.0, -0.10, -0.38) };
}

function buildLmg() {
  const g = new THREE.Group();
  part(0.14, 0.16, 0.7, 0, 0, -0.16, GUN_MAT.dark, g);
  cyl(0.045, 0.045, 0.7, 0, 0.04, -0.62, GUN_MAT.metal, g, [Math.PI / 2, 0, 0]);
  cyl(0.075, 0.075, 0.32, 0, 0.04, -0.42, GUN_MAT.metal, g, [Math.PI / 2, 0, 0], 10);
  const drum = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.14, 12), GUN_MAT.dark);
  drum.rotation.z = Math.PI / 2;
  drum.position.set(0, -0.19, 0.02);
  g.add(drum);
  part(0.1, 0.18, 0.3, 0, -0.08, 0.24, GUN_MAT.dark, g, [0.1, 0, 0]);
  part(0.06, 0.06, 0.5, 0, 0.11, -0.3, GUN_MAT.dark, g);
  part(0.035, 0.28, 0.035, -0.08, -0.2, -0.62, GUN_MAT.metal, g, [0, 0, 0.25]);
  part(0.035, 0.28, 0.035, 0.08, -0.2, -0.62, GUN_MAT.metal, g, [0, 0, -0.25]);
  addHands(g, 0.08, -0.38);
  const muzzle = new THREE.Object3D();
  muzzle.position.set(0, 0.04, -1.0);
  g.add(muzzle);
  return { group: g, muzzle, hip: new THREE.Vector3(0.22, -0.20, -0.54), ads: new THREE.Vector3(0.0, -0.12, -0.42) };
}

function buildKnife() {
  const g = new THREE.Group();
  // Kabza ve pommel halkası
  cyl(0.034, 0.038, 0.24, 0, -0.08, 0.04, GUN_MAT.dark, g, [0.35, 0, 0], 10);
  part(0.08, 0.04, 0.07, 0, -0.19, 0.09, GUN_MAT.metal, g, [0.35, 0, 0]);
  // Siperlik (Crossguard)
  part(0.14, 0.035, 0.06, 0, 0.03, -0.01, GUN_MAT.metal, g, [0.35, 0, 0]);
  // Uzun Komando Bıçağı Çelik Namlu (45cm görünüm)
  part(0.026, 0.085, 0.52, 0, 0.14, -0.24, GUN_MAT.blade, g, [0.35, 0, 0]);
  // Oluk (blood groove) ve sırt tırtıkları
  part(0.03, 0.022, 0.36, 0, 0.15, -0.21, GUN_MAT.dark, g, [0.35, 0, 0]);
  part(0.018, 0.05, 0.16, 0, 0.22, -0.52, GUN_MAT.blade, g, [0.52, 0, 0]);
  // Sağ el bıçak kabzasında, sol el bilek ekleminden kola kesintisiz bağlı taktik savunma pozunda
  part(0.11, 0.13, 0.15, 0.01, -0.1, 0.05, GUN_MAT.glove, g, [0.35, 0, 0.05]);
  part(0.13, 0.13, 0.36, 0.04, -0.18, 0.26, GUN_MAT.sleeve, g, [0.25, 0, 0.05]);
  part(0.105, 0.105, 0.16, -0.24, -0.15, -0.05, GUN_MAT.glove, g, [0.18, -0.24, -0.06]);
  part(0.125, 0.125, 0.36, -0.295, -0.19, 0.17, GUN_MAT.sleeve, g, [0.18, -0.24, -0.06]);
  const muzzle = new THREE.Object3D();
  muzzle.position.set(0, 0.22, -0.55);
  g.add(muzzle);
  return { group: g, muzzle, hip: new THREE.Vector3(0.21, -0.19, -0.48), ads: new THREE.Vector3(0.17, -0.16, -0.44) };
}

function flashTexture() {
  const c = document.createElement('canvas');
  c.width = 96;
  c.height = 96;
  const g = c.getContext('2d');
  const cx = 48;
  const cy = 48;
  // Yumuşak sıcak hale.
  const halo = g.createRadialGradient(cx, cy, 0, cx, cy, 46);
  halo.addColorStop(0, 'rgba(255,255,244,1)');
  halo.addColorStop(0.22, 'rgba(255,222,130,0.92)');
  halo.addColorStop(0.55, 'rgba(255,138,32,0.34)');
  halo.addColorStop(1, 'rgba(255,96,12,0)');
  g.fillStyle = halo;
  g.fillRect(0, 0, 96, 96);
  // Katmanlı yıldız patlama kolları (namlu alevi ve kıvılcım için).
  g.save();
  g.translate(cx, cy);
  for (let i = 0; i < 4; i++) {
    g.rotate(Math.PI / 4);
    const len = (i & 1) === 0 ? 44 : 28;
    const wid = (i & 1) === 0 ? 6.5 : 4.2;
    const rg = g.createLinearGradient(-len, 0, len, 0);
    rg.addColorStop(0, 'rgba(255,160,40,0)');
    rg.addColorStop(0.35, 'rgba(255,235,165,0.65)');
    rg.addColorStop(0.5, 'rgba(255,255,250,0.98)');
    rg.addColorStop(0.65, 'rgba(255,235,165,0.65)');
    rg.addColorStop(1, 'rgba(255,160,40,0)');
    g.fillStyle = rg;
    g.beginPath();
    g.ellipse(0, 0, len, wid, 0, 0, Math.PI * 2);
    g.fill();
  }
  g.restore();
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function sparkTexture() {
  const c = document.createElement('canvas');
  c.width = 32;
  c.height = 32;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(16, 16, 0, 16, 16, 15);
  grad.addColorStop(0, 'rgba(255,255,250,1)');
  grad.addColorStop(0.35, 'rgba(255,214,105,0.92)');
  grad.addColorStop(0.7, 'rgba(255,120,24,0.32)');
  grad.addColorStop(1, 'rgba(255,80,0,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 32, 32);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function puffTexture() {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 2, 32, 32, 31);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.38, 'rgba(255,255,255,0.82)');
  grad.addColorStop(0.72, 'rgba(255,255,255,0.28)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export class WeaponSystem {
  constructor(scene, camera, audio) {
    this.scene = scene;
    this.camera = camera;
    this.audio = audio;
    this.root = new THREE.Group();
    camera.add(this.root);
    this.viewLight = new THREE.PointLight(0xfff0d6, 2.4, 4.5, 1.1);
    this.viewLight.position.set(0.2, 0.3, 0.05);
    camera.add(this.viewLight);
    this.models = {
      pistol: buildPistol(),
      shotgun: buildShotgun(),
      sniper: buildSniper(),
      lmg: buildLmg(),
      knife: buildKnife(),
    };
    for (const [k, m] of Object.entries(this.models)) {
      m.group.scale.setScalar(k === 'pistol' ? 0.48 : 0.46);
      m.group.position.copy(m.hip);
      m.group.visible = false;
      // Yalnızca metal ve çelik namlu yüzeyleri SSR maskesine girer (eldiven/ahşap değil).
      m.group.traverse((o) => {
        if (o.isMesh && (o.material === GUN_MAT.metal || o.material === GUN_MAT.blade)) markReflective(o);
      });
      this.root.add(m.group);
    }
    this.current = 'pistol';
    this.models.pistol.group.visible = true;
    this.recoil = 0;
    this.slashAnim = 0;
    this.kickPitch = 0;
    this.reloadUntil = 0;
    this.reloadStart = 0;
    this.aiming = false;
    this.scoped = false;
    this.time = 0;
    this.lastShot = 0;

    this.flashTex = flashTexture();
    this.sparkTex = sparkTexture();
    this.flash = new THREE.Sprite(new THREE.SpriteMaterial({
      map: this.flashTex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, depthTest: true,
    }));
    this.flash.scale.set(0.55, 0.55, 1);
    this.flash.visible = false;
    this.flash.renderOrder = 5;
    this.scene.add(this.flash);

    this.flashCore = new THREE.Sprite(new THREE.SpriteMaterial({
      map: this.sparkTex, color: 0xfff8dc, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, depthTest: true,
    }));
    this.flashCore.scale.set(0.22, 0.22, 1);
    this.flashCore.visible = false;
    this.flashCore.renderOrder = 6;
    this.scene.add(this.flashCore);
    this.flashLife = 0;

    this.flashLight = new THREE.PointLight(0xffc46a, 0, 11, 2);
    this.scene.add(this.flashLight);

    this.tracers = [];
    for (let i = 0; i < 36; i++) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
      const mat = new THREE.LineBasicMaterial({
        color: 0xf7f0dc, transparent: true, opacity: 0, blending: THREE.NormalBlending, depthWrite: false,
      });
      const line = new THREE.Line(geo, mat);
      line.visible = false;
      line.frustumCulled = false;
      line.renderOrder = 4;
      this.scene.add(line);
      this.tracers.push({ line, life: 0, max: 0.35, baseOpacity: 0.38 });
    }

    // Havuzlanmış, sıfır-tahsisli fiziksel balistik mermi sistemi (çekirdek + parabolik buhar/iz şeridi).
    this.projCoreGeo = new THREE.CylinderGeometry(0.014, 0.022, 1, 5);
    this.projCoreGeo.rotateX(Math.PI / 2);
    this.projectiles = [];
    for (let i = 0; i < PROJ_POOL_SIZE; i++) {
      const coreMat = new THREE.MeshBasicMaterial({
        color: 0xfff3c8,
        transparent: true,
        opacity: 0.95,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const core = new THREE.Mesh(this.projCoreGeo, coreMat);
      core.visible = false;
      core.frustumCulled = false;
      core.renderOrder = 5;
      this.scene.add(core);

      const trailGeo = new THREE.BufferGeometry();
      const trailPos = new Float32Array(PROJ_TRAIL_VERTS * 3);
      const trailCol = new Float32Array(PROJ_TRAIL_VERTS * 3);
      trailGeo.setAttribute('position', new THREE.BufferAttribute(trailPos, 3));
      trailGeo.setAttribute('color', new THREE.BufferAttribute(trailCol, 3));
      const trailMat = new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.85,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const trail = new THREE.Line(trailGeo, trailMat);
      trail.visible = false;
      trail.frustumCulled = false;
      trail.renderOrder = 4;
      this.scene.add(trail);

      this.projectiles.push({
        core,
        trail,
        trailPos,
        trailCol,
        active: false,
        impacted: false,
        age: 0,
        travelTime: 0.1,
        fadeTime: 0.06,
        sx: 0, sy: 0, sz: 0,
        ex: 0, ey: 0, ez: 0,
        px: 0, py: 0, pz: 0,
        arcLift: 0,
        tailFrac: 0.35,
        coreRadius: 1,
        coreLen: 1,
        coreR: 1, coreG: 0.94, coreB: 0.78,
        trailOpacity: 0.85,
        impactType: '',
        impactScale: 1,
        playImpactAudio: false,
        canFlyby: false,
        flybyPlayed: false,
      });
    }

    this.maxParticles = 350;
    this.puffTex = puffTexture();
    this.bloodPool = createParticlePool(scene, 350, 0.36, 0.95, this.puffTex, THREE.NormalBlending);
    this.dustPool = createParticlePool(scene, 350, 0.52, 0.58, this.puffTex, THREE.NormalBlending);
    this.sparkPool = createParticlePool(scene, 180, 0.22, 1.0, this.sparkTex, THREE.AdditiveBlending);

    // Genişleyen kısa ömürlü kan/toz/duman bulutu sprite havuzu (kare başına tahsis yok).
    this.puffs = [];
    for (let i = 0; i < 28; i++) {
      const mat = new THREE.SpriteMaterial({
        map: this.puffTex,
        color: 0xffffff,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        depthTest: true,
      });
      const sprite = new THREE.Sprite(mat);
      sprite.visible = false;
      sprite.frustumCulled = false;
      sprite.renderOrder = 5;
      this.scene.add(sprite);
      this.puffs.push({
        sprite,
        active: false,
        age: 0,
        life: 0.3,
        startScale: 0.3,
        endScale: 1.0,
        baseOpacity: 0.7,
        vx: 0,
        vy: 0,
        vz: 0,
      });
    }
    // Parlak sıcak kehribar kıvılcım parlaması ve miğfer çakma havuzu (additive).
    this.flashPuffs = [];
    for (let i = 0; i < 8; i++) {
      const mat = new THREE.SpriteMaterial({
        map: this.flashTex,
        color: 0xffd27a,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        depthTest: true,
      });
      const sprite = new THREE.Sprite(mat);
      sprite.visible = false;
      sprite.frustumCulled = false;
      sprite.renderOrder = 6;
      this.scene.add(sprite);
      this.flashPuffs.push({
        sprite,
        active: false,
        age: 0,
        life: 0.09,
        startScale: 0.2,
        endScale: 0.6,
        baseOpacity: 0.95,
        vx: 0,
        vy: 0,
        vz: 0,
      });
    }
    this._lastKillVictimId = null;
    this._lastKillBurstAt = 0;
  }

  setWeapon(id) {
    if (!this.models[id]) return;
    for (const [key, m] of Object.entries(this.models)) {
      m.group.visible = key === id && !this.scoped;
    }
    this.current = id;
    this.recoil = 0;
  }

  setAiming(aiming, scoped) {
    if (this.aiming === aiming && this.scoped === scoped) return;
    this.aiming = aiming;
    this.scoped = scoped;
    if (scoped) {
      for (const m of Object.values(this.models)) m.group.visible = false;
    } else {
      this.setWeapon(this.current);
    }
  }

  startReload(duration) {
    this.reloadStart = performance.now();
    this.reloadUntil = this.reloadStart + duration * 1000;
    this.audio.reloadStart();
  }

  finishReload() {
    this.reloadUntil = 0;
    this.audio.reloadDone();
  }

  muzzleWorld() {
    const m = this.models[this.current];
    if (!m) return _tmpMuzzle.copy(this.camera.position);
    return m.muzzle.getWorldPosition(_tmpMuzzle);
  }

  localShot(weaponId, dir, origin, hitPoints, hitType = 'world') {
    const w = weaponFor(weaponId);
    const isShotgun = w.pellets > 1;
    this.audio.shot(w.audio, 0);
    if (w.melee) {
      this.slashAnim = 1.0;
      const list = Array.isArray(hitPoints) ? hitPoints : [hitPoints];
      let worldTicked = false;
      for (const item of list) {
        if (!item) continue;
        const end = item.isVector3 ? item : item.point;
        const type = item.type || hitType;
        if (end && (type === 'player' || type === 'world')) {
          this.spawnImpact(end, type);
          if (type === 'world' && !worldTicked) {
            worldTicked = true;
            this.audio.groundImpact(this.camera.position.distanceTo(end));
          }
        }
      }
      return list[0];
    }
    this.recoil = Math.min(1.5, this.recoil + w.recoil * 18);
    // 3. şahıs / dürbünde gizli 1. şahıs namlusunu kullanma (kamera önünde dev beyaz top oluşmasın).
    const muzzle = this.root.visible && !this.scoped
      ? this.muzzleWorld()
      : _tmpMuzzle.set(origin.x + dir.x * 0.75, origin.y + dir.y * 0.75 - 0.14, origin.z + dir.z * 0.75);
    if (!this.scoped) {
      this.showFlash(muzzle, w);
      this.spawnMuzzleSmoke(muzzle, dir, w.id);
    }
    const list = Array.isArray(hitPoints) ? hitPoints : [hitPoints || { point: this.traceVisual(origin, dir, w.range), type: hitType }];
    let playerBursts = 0;
    let worldBursts = 0;
    let worldAudioQueued = false;
    const maxPlayerBursts = isShotgun ? 2 : 1;
    const maxWorldBursts = isShotgun ? 3 : 1;

    for (const item of list) {
      const end = item && item.isVector3 ? item : (item && item.point ? item.point : this.traceVisual(origin, dir, w.range));
      const type = item && item.type ? item.type : hitType;
      let targetX = end.x;
      let targetY = end.y;
      let targetZ = end.z;
      if (isShotgun && type === 'air') {
        const segLen = muzzle.distanceTo(end);
        if (segLen > SHOTGUN_AIR_DIST) {
          _tmpShort.copy(end).sub(muzzle).multiplyScalar(SHOTGUN_AIR_DIST / segLen).add(muzzle);
          targetX = _tmpShort.x;
          targetY = _tmpShort.y;
          targetZ = _tmpShort.z;
        }
      }
      let burstType = '';
      let playAudio = false;
      if (type === 'player' && playerBursts < maxPlayerBursts) {
        playerBursts++;
        burstType = 'player';
      } else if (type === 'world') {
        if (worldBursts < maxWorldBursts) {
          worldBursts++;
          burstType = 'world';
        }
        if (!worldAudioQueued) {
          worldAudioQueued = true;
          playAudio = true;
        }
      }
      if (w.scope) {
        // Keskin nişancı (SR-7): ~0.35 sn sönümlenen beyaz-altın süpersonik buhar izi.
        _tmpEnd.set(targetX, targetY, targetZ);
        this.spawnTracer(muzzle, _tmpEnd, 0.42, 0.35, 0xfaf0d2);
      }
      this.spawnProjectile(
        muzzle.x, muzzle.y, muzzle.z,
        targetX, targetY, targetZ,
        w,
        burstType,
        isShotgun ? 0.78 : 1,
        playAudio,
        true,
        false,
      );
    }
    return list[0];
  }

  remoteShot(msg) {
    const w = weaponFor(msg.w);
    const isShotgun = w.pellets > 1;
    _tmpOrigin.set(msg.o[0], msg.o[1], msg.o[2]);
    const camPos = this.camera.position;
    const dist = camPos.distanceTo(_tmpOrigin);
    this.audio.shot(w.audio, dist);
    const endpoints = msg.e || [];
    if (w.melee) {
      for (const e of endpoints) {
        _tmpEnd.set(e[0], e[1], e[2]);
        if (msg.hit === 'player' || msg.hit === 'world') {
          this.spawnImpact(_tmpEnd, msg.hit === 'player' ? 'player' : 'world');
        }
      }
      return;
    }

    if (dist < 80) {
      this.showFlash(_tmpOrigin, w);
      const smokeRange = (isShotgun || w.scope) ? 55 : 28;
      if (dist < smokeRange && endpoints.length > 0) {
        _tmpDir.set(endpoints[0][0] - _tmpOrigin.x, endpoints[0][1] - _tmpOrigin.y, endpoints[0][2] - _tmpOrigin.z);
        const len = _tmpDir.length();
        if (len > 0.01) {
          _tmpDir.multiplyScalar(1 / len);
          this.spawnMuzzleSmoke(_tmpOrigin, _tmpDir, w.id);
        }
      }
    }

    const airCutoff = w.range - 0.5;
    let impactCount = 0;
    const maxImpacts = isShotgun ? 2 : 1;
    let worldAudioQueued = false;
    const allowFlyby = dist > 3.0;

    for (let i = 0; i < endpoints.length; i++) {
      const e = endpoints[i];
      _tmpEnd.set(e[0], e[1], e[2]);
      const segLen = _tmpOrigin.distanceTo(_tmpEnd);
      const isAirMiss = segLen >= airCutoff;
      let targetX = e[0];
      let targetY = e[1];
      let targetZ = e[2];
      if (isShotgun && isAirMiss && segLen > SHOTGUN_AIR_DIST) {
        _tmpShort.copy(_tmpEnd).sub(_tmpOrigin).multiplyScalar(SHOTGUN_AIR_DIST / segLen).add(_tmpOrigin);
        targetX = _tmpShort.x;
        targetY = _tmpShort.y;
        targetZ = _tmpShort.z;
      }
      // Sunucu hit tipi tüm atışı temsil eder; menzil sonundaki hava ıskalarına kan/toz çizme.
      let burstType = '';
      let playAudio = false;
      if (!isAirMiss && (msg.hit === 'player' || msg.hit === 'world')) {
        if (impactCount < maxImpacts) {
          impactCount++;
          burstType = msg.hit === 'player' ? 'player' : 'world';
        }
        if (msg.hit === 'world' && !worldAudioQueued && camPos.distanceTo(_tmpEnd) < 42) {
          worldAudioQueued = true;
          playAudio = true;
        }
      }
      if (w.scope) {
        _tmpEnd.set(targetX, targetY, targetZ);
        this.spawnTracer(_tmpOrigin, _tmpEnd, 0.36, 0.35, 0xfaf0d2);
      }
      this.spawnProjectile(
        _tmpOrigin.x, _tmpOrigin.y, _tmpOrigin.z,
        targetX, targetY, targetZ,
        w,
        burstType,
        isShotgun ? 0.78 : 1,
        playAudio,
        false,
        allowFlyby && (!isShotgun || i === 0),
      );
    }
  }

  spawnProjectile(
    sx, sy, sz, ex, ey, ez, w,
    impactType = '', impactScale = 1, playImpactAudio = false,
    isLocal = false, canFlyby = false,
  ) {
    let slot = null;
    let bestScore = -1;
    for (let i = 0; i < this.projectiles.length; i++) {
      const cand = this.projectiles[i];
      if (!cand.active) { slot = cand; break; }
      const score = cand.age / (cand.travelTime + cand.fadeTime);
      if (score > bestScore) { bestScore = score; slot = cand; }
    }
    const p = slot;
    const dx = ex - sx;
    const dy = ey - sy;
    const dz = ez - sz;
    const dist = Math.hypot(dx, dy, dz);
    const speed = w.projSpeed || 180;
    const grav = w.projGravity || 4.0;
    const physTime = Math.max(0.012, dist / speed);
    const travelTime = isLocal ? Math.min(LOCAL_MAX_ARRIVAL, physTime) : physTime;
    const isShotgun = w.pellets > 1;
    const isSniper = !!w.scope;

    p.active = true;
    p.impacted = false;
    p.age = 0;
    p.travelTime = travelTime;
    p.fadeTime = isSniper ? 0.34 : (isShotgun ? 0.045 : 0.07);
    p.sx = sx; p.sy = sy; p.sz = sz;
    p.ex = ex; p.ey = ey; p.ez = ez;
    p.px = sx; p.py = sy; p.pz = sz;
    p.arcLift = Math.min(2.2, 0.5 * grav * physTime * physTime);
    p.tailFrac = isSniper ? 0.55 : (isShotgun ? 0.24 : 0.36);
    p.coreRadius = isShotgun ? 0.72 : (isSniper ? 1.25 : 1.0);
    p.coreLen = isShotgun ? 0.48 : (isSniper ? 2.5 : (w.id === 'lmg' ? 1.25 : 0.95));
    if (isSniper) {
      p.coreR = 1.0; p.coreG = 0.96; p.coreB = 0.84;
      p.trailOpacity = 0.90;
      p.core.material.color.setHex(0xfff7dd);
    } else if (isShotgun) {
      p.coreR = 1.0; p.coreG = 0.78; p.coreB = 0.42;
      p.trailOpacity = 0.62;
      p.core.material.color.setHex(0xffd080);
    } else {
      p.coreR = 1.0; p.coreG = 0.90; p.coreB = 0.62;
      p.trailOpacity = 0.78;
      p.core.material.color.setHex(0xffeba8);
    }
    p.impactType = impactType;
    p.impactScale = impactScale;
    p.playImpactAudio = playImpactAudio;
    p.canFlyby = canFlyby;
    p.flybyPlayed = false;

    p.core.position.set(sx, sy, sz);
    p.core.material.opacity = 0.96;
    p.core.visible = true;
    p.trail.material.opacity = p.trailOpacity;
    p.trail.visible = true;
    // İlk karede başlangıç konumuna sıfırla (eski atış kalıntısını gizle).
    for (let j = 0; j < PROJ_TRAIL_VERTS; j++) {
      const j3 = j * 3;
      p.trailPos[j3] = sx;
      p.trailPos[j3 + 1] = sy;
      p.trailPos[j3 + 2] = sz;
      p.trailCol[j3] = 0;
      p.trailCol[j3 + 1] = 0;
      p.trailCol[j3 + 2] = 0;
    }
    p.trail.geometry.attributes.position.needsUpdate = true;
    p.trail.geometry.attributes.color.needsUpdate = true;
  }

  showFlash(pos, weaponOrShotgun = false) {
    const wid = typeof weaponOrShotgun === 'object' && weaponOrShotgun ? weaponOrShotgun.id : (weaponOrShotgun ? 'shotgun' : 'pistol');
    const isBig = wid === 'shotgun' || wid === 'sniper';
    const isMed = wid === 'lmg';
    this.flash.position.copy(pos);
    this.flash.material.opacity = 1;
    this.flash.material.rotation = Math.random() * Math.PI;
    const s = isBig ? (0.44 + Math.random() * 0.14) : isMed ? (0.28 + Math.random() * 0.10) : (0.22 + Math.random() * 0.08);
    this.flash.scale.set(s, s, 1);
    this.flash.visible = true;

    this.flashCore.position.copy(pos);
    this.flashCore.material.opacity = 0.96;
    const cs = s * 0.48;
    this.flashCore.scale.set(cs, cs, 1);
    this.flashCore.visible = true;

    this.flashLife = isBig ? 0.068 : 0.048;
    this.flashMaxLife = this.flashLife;
    this.flashLight.position.copy(pos);
    this.flashLight.intensity = isBig ? 6.8 : isMed ? 4.4 : 3.6;
  }

  spawnTracer(a, b, opacity = 0.65, maxLife = 0.09, colorHex = 0xffdd9a) {
    let slot = null;
    let oldest = this.tracers[0];
    for (let i = 0; i < this.tracers.length; i++) {
      const x = this.tracers[i];
      if (x.life <= 0) { slot = x; break; }
      if (x.life < oldest.life) oldest = x;
    }
    const t = slot || oldest;
    const pos = t.line.geometry.attributes.position;
    pos.setXYZ(0, a.x, a.y, a.z);
    pos.setXYZ(1, b.x, b.y, b.z);
    pos.needsUpdate = true;
    t.line.material.color.setHex(colorHex);
    t.line.material.opacity = opacity;
    t.baseOpacity = opacity;
    t.max = maxLife;
    t.life = maxLife;
    t.line.visible = true;
  }

  spawnPuff(x, y, z, colorHex, startScale, endScale, life, opacity, vx = 0, vy = 0, vz = 0) {
    let slot = null;
    let oldest = this.puffs[0];
    for (let i = 0; i < this.puffs.length; i++) {
      const p = this.puffs[i];
      if (!p.active) { slot = p; break; }
      if (p.age > oldest.age) oldest = p;
    }
    const p = slot || oldest;
    p.active = true;
    p.age = 0;
    p.life = life;
    p.startScale = startScale;
    p.endScale = endScale;
    p.baseOpacity = opacity;
    p.vx = vx;
    p.vy = vy;
    p.vz = vz;
    p.sprite.material.color.setHex(colorHex);
    p.sprite.material.opacity = opacity;
    p.sprite.position.set(x, y, z);
    p.sprite.scale.set(startScale, startScale, 1);
    p.sprite.visible = true;
  }

  spawnFlashPuff(x, y, z, colorHex, startScale, endScale, life, opacity = 0.95) {
    let slot = null;
    let oldest = this.flashPuffs[0];
    for (let i = 0; i < this.flashPuffs.length; i++) {
      const p = this.flashPuffs[i];
      if (!p.active) { slot = p; break; }
      if (p.age > oldest.age) oldest = p;
    }
    const p = slot || oldest;
    p.active = true;
    p.age = 0;
    p.life = life;
    p.startScale = startScale;
    p.endScale = endScale;
    p.baseOpacity = opacity;
    p.vx = 0; p.vy = 0; p.vz = 0;
    p.sprite.material.color.setHex(colorHex);
    p.sprite.material.opacity = opacity;
    p.sprite.material.rotation = Math.random() * Math.PI;
    p.sprite.position.set(x, y, z);
    p.sprite.scale.set(startScale, startScale, 1);
    p.sprite.visible = true;
  }

  pushParticle(pool, x, y, z, vx, vy, vz, life, grav, r, g, b) {
    if (this.bloodPool.count + this.dustPool.count + this.sparkPool.count >= this.maxParticles) return;
    if (pool.count >= pool.capacity) return;
    const i = pool.count++;
    pool.x[i] = x; pool.y[i] = y; pool.z[i] = z;
    pool.vx[i] = vx; pool.vy[i] = vy; pool.vz[i] = vz;
    pool.life[i] = life; pool.max[i] = life;
    pool.grav[i] = grav;
    pool.r[i] = r; pool.g[i] = g; pool.b[i] = b;
  }

  spawnMuzzleSmoke(pos, dir, weaponId = 'shotgun') {
    const isHeavy = weaponId === 'shotgun' || weaponId === 'sniper';
    const isSniper = weaponId === 'sniper';
    const baseOp = isHeavy ? 0.34 : 0.16;
    const endS = isHeavy ? 0.68 : 0.36;
    const life = isHeavy ? 0.34 : 0.18;
    const puffColor = isSniper ? 0xe0e2dc : 0xd6dadc;
    this.spawnPuff(
      pos.x + dir.x * 0.20, pos.y + dir.y * 0.20, pos.z + dir.z * 0.20,
      puffColor, isHeavy ? 0.18 : 0.11, endS, life, baseOp,
      dir.x * (isHeavy ? 1.55 : 0.9), dir.y * 0.45 + 0.55, dir.z * (isHeavy ? 1.55 : 0.9),
    );
    if (isHeavy) {
      this.spawnPuff(
        pos.x + dir.x * 0.42, pos.y + dir.y * 0.42, pos.z + dir.z * 0.42,
        0xbec2c4, 0.22, 0.85, 0.46, 0.22,
        dir.x * 0.85, 0.85, dir.z * 0.85,
      );
    }
    const wispCount = isHeavy ? 5 : 2;
    for (let i = 0; i < wispCount; i++) {
      const c = SMOKE_COLORS[i & 1];
      this.pushParticle(
        this.dustPool,
        pos.x + dir.x * 0.14, pos.y + dir.y * 0.14, pos.z + dir.z * 0.14,
        dir.x * (1.1 + Math.random() * (isHeavy ? 1.6 : 0.9)) + (Math.random() - 0.5) * 0.65,
        dir.y * 0.5 + 0.35 + Math.random() * 0.65,
        dir.z * (1.1 + Math.random() * (isHeavy ? 1.6 : 0.9)) + (Math.random() - 0.5) * 0.65,
        (isHeavy ? 0.24 : 0.14) + Math.random() * 0.18, -0.55,
        c[0], c[1], c[2],
      );
    }
  }

  spawnImpact(point, type, scale = 1, dir = null) {
    const x = Array.isArray(point) ? point[0] : point.x;
    const y = Array.isArray(point) ? point[1] : point.y;
    const z = Array.isArray(point) ? point[2] : point.z;
    const dx = dir ? (Array.isArray(dir) ? dir[0] : dir.x) : 0;
    const dy = dir ? (Array.isArray(dir) ? dir[1] : dir.y) : 0;
    const dz = dir ? (Array.isArray(dir) ? dir[2] : dir.z) : 0;
    const hasDir = !!dir && (dx * dx + dy * dy + dz * dz > 1e-4);

    if (type === 'player') {
      this.spawnPuff(x, y, z, 0xc81210, 0.30 * scale, 1.05 * scale, 0.28, 0.82, hasDir ? dx * 1.1 : 0, 0.38, hasDir ? dz * 1.1 : 0);
      this.spawnPuff(x, y + 0.06, z, 0x7a0808, 0.22 * scale, 0.78 * scale, 0.34, 0.54, hasDir ? dx * 0.5 : 0, 0.18, hasDir ? dz * 0.5 : 0);
      const count = Math.round(12 * scale);
      for (let i = 0; i < count; i++) {
        const c = BLOOD_COLORS[i % BLOOD_COLORS.length];
        const bias = hasDir && i < count * 0.72 ? 2.8 * scale : 0;
        this.pushParticle(
          this.bloodPool, x, y, z,
          dx * bias + (Math.random() - 0.5) * 4.4 * scale,
          dy * bias * 0.5 + (0.65 + Math.random() * 3.0) * scale,
          dz * bias + (Math.random() - 0.5) * 4.4 * scale,
          0.34 + Math.random() * 0.38, 10.2,
          c[0], c[1], c[2],
        );
      }
    } else {
      // Sıcak kehribar kıvılcım parlaması + uçuşan kıvılcımlar + toz bulutu + çakıl döküntüsü.
      if (scale >= 0.72) {
        this.spawnFlashPuff(x, y + 0.05, z, 0xffc65c, 0.18 * scale, 0.56 * scale, 0.095, 0.96);
        const spCount = Math.round(5 * scale);
        for (let i = 0; i < spCount; i++) {
          const s = SPARK_COLORS[i % SPARK_COLORS.length];
          this.pushParticle(
            this.sparkPool, x, y + 0.06, z,
            (hasDir ? -dx * 1.8 : 0) + (Math.random() - 0.5) * 6.2 * scale,
            1.8 + Math.random() * 3.6 * scale,
            (hasDir ? -dz * 1.8 : 0) + (Math.random() - 0.5) * 6.2 * scale,
            0.13 + Math.random() * 0.11, 13.5,
            s[0], s[1], s[2],
          );
        }
      }
      this.spawnPuff(x, y + 0.10, z, 0xbab095, 0.28 * scale, 1.12 * scale, 0.42, 0.54, hasDir ? -dx * 0.35 : 0, 0.95, hasDir ? -dz * 0.35 : 0);
      const count = Math.round(6 * scale);
      for (let i = 0; i < count; i++) {
        const c = DUST_COLORS[i % DUST_COLORS.length];
        this.pushParticle(
          this.dustPool, x, y + 0.04, z,
          (hasDir ? -dx * 1.1 : 0) + (Math.random() - 0.5) * 3.1 * scale,
          (0.95 + Math.random() * 2.5) * scale,
          (hasDir ? -dz * 1.1 : 0) + (Math.random() - 0.5) * 3.1 * scale,
          0.42 + Math.random() * 0.38, 7.2,
          c[0], c[1], c[2],
        );
      }
    }
  }

  spawnBloodConfirm(point, head = false, dir = null) {
    const x = Array.isArray(point) ? point[0] : point.x;
    const y = Array.isArray(point) ? point[1] : point.y;
    const z = Array.isArray(point) ? point[2] : point.z;
    const dx = dir ? (Array.isArray(dir) ? dir[0] : dir.x) : 0;
    const dy = dir ? (Array.isArray(dir) ? dir[1] : dir.y) : 0;
    const dz = dir ? (Array.isArray(dir) ? dir[2] : dir.z) : 0;
    const hasDir = !!dir && (dx * dx + dy * dy + dz * dz > 1e-4);
    const s = head ? 1.38 : 1.05;
    this.spawnPuff(x, y, z, head ? 0xf01c16 : 0xcf1411, 0.32 * s, 1.15 * s, 0.30, head ? 0.88 : 0.80, hasDir ? dx * 1.1 : 0, 0.42, hasDir ? dz * 1.1 : 0);
    if (head) {
      // Kafa vuruşunda miğfer çakması + ekstra parlak kızıl sis.
      this.spawnFlashPuff(x, y, z, 0xffd278, 0.22, 0.62, 0.085, 0.92);
      this.spawnPuff(x, y + 0.08, z, 0x8f0b09, 0.26, 1.05, 0.38, 0.64, hasDir ? dx * 0.6 : 0, 0.72, hasDir ? dz * 0.6 : 0);
      for (let i = 0; i < 4; i++) {
        const sp = SPARK_COLORS[i % SPARK_COLORS.length];
        this.pushParticle(
          this.sparkPool, x, y, z,
          (Math.random() - 0.5) * 6.0,
          1.4 + Math.random() * 3.4,
          (Math.random() - 0.5) * 6.0,
          0.12 + Math.random() * 0.09, 13.0,
          sp[0], sp[1], sp[2],
        );
      }
    }
    const palette = head ? BLOOD_HEAD_COLORS : BLOOD_COLORS;
    const count = head ? 16 : 10;
    for (let i = 0; i < count; i++) {
      const c = palette[i % palette.length];
      const bias = hasDir && i < count * 0.7 ? 2.9 * s : 0;
      this.pushParticle(
        this.bloodPool, x, y, z,
        dx * bias + (Math.random() - 0.5) * 4.8 * s,
        dy * bias * 0.45 + (0.9 + Math.random() * 3.2) * s,
        dz * bias + (Math.random() - 0.5) * 4.8 * s,
        0.36 + Math.random() * 0.38, 10.0,
        c[0], c[1], c[2],
      );
    }
  }

  spawnKillBurst(point, victimKey = null, dir = null) {
    const now = performance.now();
    if (victimKey && victimKey === this._lastKillVictimId && now - this._lastKillBurstAt < 500) return;
    if (victimKey) {
      this._lastKillVictimId = victimKey;
      this._lastKillBurstAt = now;
    }
    const x = Array.isArray(point) ? point[0] : point.x;
    const y = Array.isArray(point) ? point[1] : point.y;
    const z = Array.isArray(point) ? point[2] : point.z;
    const dx = dir ? (Array.isArray(dir) ? dir[0] : dir.x) : 0;
    const dz = dir ? (Array.isArray(dir) ? dir[2] : dir.z) : 0;
    const hasDir = !!dir && (dx * dx + dz * dz > 1e-4);

    // Dramatik Redcoats tarzı kızıl sis patlaması + koyu enkaz + radyal kan yağmuru.
    this.spawnFlashPuff(x, y, z, 0xff5a38, 0.36, 1.15, 0.11, 0.78);
    this.spawnPuff(x, y, z, 0xb80d0a, 0.56, 2.38, 0.48, 0.90, hasDir ? dx * 0.8 : 0, 0.48, hasDir ? dz * 0.8 : 0);
    this.spawnPuff(
      x + (Math.random() - 0.5) * 0.28, y + 0.16, z + (Math.random() - 0.5) * 0.28,
      0xee241c, 0.38, 1.62, 0.34, 0.78, 0, 1.0, 0,
    );
    this.spawnPuff(
      x + (Math.random() - 0.5) * 0.24, y + 0.08, z + (Math.random() - 0.5) * 0.24,
      0x680608, 0.42, 1.88, 0.58, 0.58, hasDir ? dx * 0.4 : 0, 0.32, hasDir ? dz * 0.4 : 0,
    );
    for (let i = 0; i < 28; i++) {
      const c = BLOOD_COLORS[i % BLOOD_COLORS.length];
      const ang = Math.random() * Math.PI * 2;
      const spd = 1.6 + Math.random() * 4.6;
      const bias = hasDir && (i & 1) === 0 ? 1.8 : 0;
      this.pushParticle(
        this.bloodPool, x, y, z,
        Math.cos(ang) * spd + dx * bias,
        1.25 + Math.random() * 4.2,
        Math.sin(ang) * spd + dz * bias,
        0.48 + Math.random() * 0.52, 10.2,
        c[0], c[1], c[2],
      );
    }
    for (let i = 0; i < 6; i++) {
      const d = DEBRIS_COLORS[i % DEBRIS_COLORS.length];
      const ang = Math.random() * Math.PI * 2;
      const spd = 1.8 + Math.random() * 3.8;
      this.pushParticle(
        this.dustPool, x, y, z,
        Math.cos(ang) * spd,
        1.6 + Math.random() * 3.4,
        Math.sin(ang) * spd,
        0.52 + Math.random() * 0.44, 11.5,
        d[0], d[1], d[2],
      );
    }
  }

  updateParticlePool(pool, dt, fadeMode = 0) {
    const had = pool.hadCount;
    let n = 0;
    const count = pool.count;
    for (let i = 0; i < count; i++) {
      const life = pool.life[i] - dt;
      if (life <= 0) continue;
      let vy = pool.vy[i] - pool.grav[i] * dt;
      let vx = pool.vx[i];
      let vz = pool.vz[i];
      let x = pool.x[i] + vx * dt;
      let y = pool.y[i] + vy * dt;
      let z = pool.z[i] + vz * dt;
      const floorY = heightAt(x, z) + 0.05;
      if (y < floorY) {
        y = floorY;
        vy *= -0.22;
        vx *= 0.65;
        vz *= 0.65;
      }
      const maxL = pool.max[i];
      pool.x[n] = x; pool.y[n] = y; pool.z[n] = z;
      pool.vx[n] = vx; pool.vy[n] = vy; pool.vz[n] = vz;
      pool.life[n] = life; pool.max[n] = maxL;
      pool.grav[n] = pool.grav[i];
      const r = pool.r[i]; const g = pool.g[i]; const b = pool.b[i];
      pool.r[n] = r; pool.g[n] = g; pool.b[n] = b;
      let mul = 1;
      if (fadeMode === 1) {
        const frac = life / maxL;
        mul = frac < 0.55 ? frac / 0.55 : 1;
      } else if (fadeMode === 2) {
        const frac = life / maxL;
        mul = frac < 0.35 ? (0.52 + 0.48 * (frac / 0.35)) : 1;
      }
      const i3 = n * 3;
      pool.positions[i3] = x;
      pool.positions[i3 + 1] = y;
      pool.positions[i3 + 2] = z;
      pool.colors[i3] = r * mul;
      pool.colors[i3 + 1] = g * mul;
      pool.colors[i3 + 2] = b * mul;
      n++;
    }
    pool.count = n;
    pool.hadCount = n > 0;
    if (n > 0 || had) {
      pool.geo.setDrawRange(0, n);
      if (n > 0) {
        pool.geo.attributes.position.needsUpdate = true;
        pool.geo.attributes.color.needsUpdate = true;
      }
    }
  }

  traceVisual(origin, dir, range) {
    let t = range;
    const terrain = terrainRay(origin.x, origin.y, origin.z, dir.x, dir.y, dir.z, range);
    if (terrain !== null) t = terrain;
    const obs = rayObstacle(origin.x, origin.y, origin.z, dir.x, dir.y, dir.z, t);
    if (obs !== null && obs < t) t = obs;
    return new THREE.Vector3(origin.x + dir.x * t, origin.y + dir.y * t, origin.z + dir.z * t);
  }

  update(dt, mouse, player, moving, sprint) {
    this.time += dt;
    this.recoil *= Math.exp(-15 * dt);
    if (this.recoil < 0.001) this.recoil = 0;
    this.slashAnim = Math.max(0, this.slashAnim - dt * 4.5);

    const model = this.models[this.current];
    if (!model) return;
    const ads = this.aiming && !this.scoped && this.current !== 'knife';
    const targetPos = ads ? model.ads : model.hip;
    const bobSpeed = sprint ? 13 : 8.5;
    const bobAmount = moving && !ads ? 0.013 : moving ? 0.004 : 0.002;
    const bobX = Math.sin(this.time * bobSpeed) * bobAmount;
    const bobY = Math.abs(Math.cos(this.time * bobSpeed)) * bobAmount * 0.8;
    const swayX = clamp(-mouse.dx * 0.00022, -0.02, 0.02);
    const swayY = clamp(mouse.dy * 0.00018, -0.015, 0.015);

    const reloadT = this.reloadUntil ? clamp((performance.now() - this.reloadStart) / (this.reloadUntil - this.reloadStart), 0, 1) : 0;
    const reloadDip = this.reloadUntil ? Math.sin(reloadT * Math.PI) : 0;
    const slashWave = Math.sin(this.slashAnim * Math.PI);

    model.group.position.lerp(targetPos, 1 - Math.exp(-22 * dt));
    model.group.position.x += bobX + swayX - slashWave * 0.24;
    model.group.position.y += bobY + swayY - reloadDip * 0.18 + this.recoil * 0.008 - slashWave * 0.08;
    model.group.position.z += this.recoil * (ads ? 0.068 : 0.085) - slashWave * 0.22;
    model.group.rotation.x = this.recoil * (ads ? 0.14 : 0.20) + reloadDip * 0.5 - slashWave * 0.85;
    model.group.rotation.z = reloadDip * 0.6 + (ads ? 0 : swayX * 1.2) + slashWave * 0.95;
    model.group.rotation.y = (ads ? 0 : -0.13) + slashWave * 0.7;

    if (this.flashLife > 0) {
      this.flashLife -= dt;
      if (this.flashLife <= 0) {
        this.flash.visible = false;
        this.flashCore.visible = false;
        this.flashLight.intensity = 0;
      } else {
        const fOp = this.flashLife / (this.flashMaxLife || 0.055);
        this.flash.material.opacity = fOp;
        this.flashCore.material.opacity = Math.min(1, fOp * 1.25);
      }
    }

    for (let i = 0; i < this.tracers.length; i++) {
      const t = this.tracers[i];
      if (t.life > 0) {
        t.life -= dt;
        t.line.material.opacity = Math.max(0, t.life / t.max) * t.baseOpacity;
        if (t.life <= 0) t.line.visible = false;
      }
    }

    const camPos = this.camera.position;
    for (let i = 0; i < this.projectiles.length; i++) {
      const p = this.projectiles[i];
      if (!p.active) continue;
      p.age += dt;
      const dx = p.ex - p.sx;
      const dy = p.ey - p.sy;
      const dz = p.ez - p.sz;

      if (!p.impacted) {
        const u = Math.min(1, p.age / p.travelTime);
        const cx = p.sx + dx * u;
        const cy = p.sy + dy * u + p.arcLift * u * (1 - u);
        const cz = p.sz + dz * u;

        if (p.canFlyby && !p.flybyPlayed && u > 0.02) {
          const d = closestDistToSegment(camPos.x, camPos.y, camPos.z, p.px, p.py, p.pz, cx, cy, cz, 0);
          if (d < 5.0) {
            p.flybyPlayed = true;
            this.audio.flyby(d);
          }
        }

        const camDist = Math.hypot(cx - camPos.x, cy - camPos.y, cz - camPos.z);
        const distScale = clamp(1 + camDist * 0.004, 1.0, 2.5);
        p.core.position.set(cx, cy, cz);
        p.core.scale.set(p.coreRadius * distScale, p.coreRadius * distScale, p.coreLen * (0.85 + distScale * 0.2));
        const invT = 1 / p.travelTime;
        const vx = dx * invT;
        const vy = (dy + p.arcLift * (1 - 2 * u)) * invT;
        const vz = dz * invT;
        _tmpLookTarget.set(cx + vx, cy + vy, cz + vz);
        p.core.lookAt(_tmpLookTarget);

        const uStart = Math.max(0, u - p.tailFrac);
        const uSpan = u - uStart;
        for (let j = 0; j < PROJ_TRAIL_VERTS; j++) {
          const k = j / (PROJ_TRAIL_VERTS - 1);
          const uk = uStart + uSpan * k;
          const j3 = j * 3;
          p.trailPos[j3] = p.sx + dx * uk;
          p.trailPos[j3 + 1] = p.sy + dy * uk + p.arcLift * uk * (1 - uk);
          p.trailPos[j3 + 2] = p.sz + dz * uk;
          const fade = k * k;
          p.trailCol[j3] = p.coreR * fade;
          p.trailCol[j3 + 1] = p.coreG * fade;
          p.trailCol[j3 + 2] = p.coreB * fade;
        }
        p.trail.geometry.attributes.position.needsUpdate = true;
        p.trail.geometry.attributes.color.needsUpdate = true;
        p.px = cx; p.py = cy; p.pz = cz;

        if (u >= 1) {
          p.impacted = true;
          p.core.visible = false;
          if (p.impactType) {
            _tmpEnd.set(p.ex, p.ey, p.ez);
            const segLen = Math.hypot(dx, dy, dz);
            if (segLen > 1e-3) {
              _tmpDir.set(dx / segLen, dy / segLen, dz / segLen);
              this.spawnImpact(_tmpEnd, p.impactType, p.impactScale, _tmpDir);
            } else {
              this.spawnImpact(_tmpEnd, p.impactType, p.impactScale);
            }
          }
          if (p.playImpactAudio) {
            this.audio.groundImpact(Math.hypot(camPos.x - p.ex, camPos.y - p.ey, camPos.z - p.ez));
          }
        }
      } else {
        const fadeAge = p.age - p.travelTime;
        if (fadeAge >= p.fadeTime) {
          p.active = false;
          p.core.visible = false;
          p.trail.visible = false;
          continue;
        }
        const rem = 1 - fadeAge / p.fadeTime;
        p.trail.material.opacity = p.trailOpacity * rem * rem;
      }
    }

    for (let i = 0; i < this.puffs.length; i++) {
      const p = this.puffs[i];
      if (!p.active) continue;
      p.age += dt;
      if (p.age >= p.life) {
        p.active = false;
        p.sprite.visible = false;
        continue;
      }
      const k = p.age / p.life;
      const s = p.startScale + (p.endScale - p.startScale) * (1 - (1 - k) * (1 - k));
      p.sprite.scale.set(s, s, 1);
      p.sprite.position.x += p.vx * dt;
      p.sprite.position.y += p.vy * dt;
      p.sprite.position.z += p.vz * dt;
      p.sprite.material.opacity = p.baseOpacity * (1 - k);
    }

    for (let i = 0; i < this.flashPuffs.length; i++) {
      const p = this.flashPuffs[i];
      if (!p.active) continue;
      p.age += dt;
      if (p.age >= p.life) {
        p.active = false;
        p.sprite.visible = false;
        continue;
      }
      const k = p.age / p.life;
      const s = p.startScale + (p.endScale - p.startScale) * (1 - (1 - k) * (1 - k));
      p.sprite.scale.set(s, s, 1);
      p.sprite.material.opacity = p.baseOpacity * (1 - k) * (1 - k);
    }

    this.updateParticlePool(this.bloodPool, dt, 2);
    this.updateParticlePool(this.dustPool, dt, 0);
    this.updateParticlePool(this.sparkPool, dt, 1);
  }
}
