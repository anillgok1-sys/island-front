// Sunucu tarafı bot yapay zekâsı: bölge ele geçirir, düşman görünce çatışır,
// uzak hedeflere scooter/tekne ile gider, düşük canlıyken geri çekilir.
import { WORLD, VEHICLES, MATCH, dist2d, clamp } from '../shared/config.js';
import {
  ZONES, heightAt, terrainHeightAt, lineOfSight, queryObstacles, OBSTACLE_HASH, resolveObstacleCollisions, resolveDockCollision, isBlocked,
} from '../shared/map.js';
import { weaponFor, createLoadout } from '../shared/weapons.js';

const BOT_NAMES = [
  'Poyraz', 'Kaptan', 'Sırtlan', 'Çakal', 'Deli', 'Kılıç', 'Şahin', 'Kartal',
  'Bozkurt', 'Tuna', 'Ege', 'Mert', 'Deniz', 'Barut', 'Pusu', 'Kaya',
  'Rüzgar', 'Yıldız', 'Tolga', 'Cem', 'Sarp', 'Volkan', 'Bora', 'Alp',
  'Kuzey', 'Batı', 'Karam', 'Süvari', 'Nişancı', 'Fırtına',
];

// Takım içi kalıcı rol dağılımı (6 kişilik bot kadrosu): 2 LMG, 2 tabanca,
// 1 av tüfeği, 1 keskin nişancı. Bot her doğuşta aynı rol silahını kullanır.
const ROLE_PATTERN = ['lmg', 'pistol', 'shotgun', 'lmg', 'sniper', 'pistol'];
const LOW_HEALTH = 35;
const COASTAL_ZONES = new Set(['harbor', 'lighthouse']);
// Tekneler adanın çevresinde bu yarıçaptaki su halkasını izleyerek seyreder
// (halkanın her açıda su olduğu doğrulandı); böylece burunlardan kaçar.
const BOAT_SAFE_RADIUS = 660;

const waterPointCache = new Map();

function newTelemetry() {
  return {
    shots: 0,
    hits: 0,
    distance: 0,
    reloads: 0,
    retreats: 0,
    vehicleRides: 0,
    objectiveSwitches: 0,
  };
}

export function pickBotName(game) {
  const used = new Set([...game.players.values()].map((p) => p.name));
  const free = BOT_NAMES.filter((n) => !used.has(n));
  if (free.length) return free[Math.floor(Math.random() * free.length)];
  return 'Asker' + Math.floor(Math.random() * 900 + 100);
}

function roleForNewBot(game, team) {
  // Mevcut takımda ROLE_PATTERN oranına göre en eksik rolü seç (tahliye sonrası rol kaymasını önler).
  const have = { lmg: 0, pistol: 0, shotgun: 0, sniper: 0 };
  let total = 0;
  for (const p of game.players.values()) {
    if (p.bot && p.team === team) {
      total++;
      const r = p.roleWeapon || p.weapon;
      if (have[r] !== undefined) have[r]++;
    }
  }
  const target = { lmg: 0, pistol: 0, shotgun: 0, sniper: 0 };
  for (let i = 0; i <= total; i++) target[ROLE_PATTERN[i % ROLE_PATTERN.length]]++;
  let best = ROLE_PATTERN[total % ROLE_PATTERN.length];
  let bestDeficit = -Infinity;
  for (const r of ['lmg', 'pistol', 'shotgun', 'sniper']) {
    const deficit = target[r] - have[r];
    if (deficit > bestDeficit) {
      bestDeficit = deficit;
      best = r;
    }
  }
  return best;
}

// Takımdaki kalan botlara ROLE_PATTERN sırasına göre rol dağıtır; böylece bot
// tahliyesi sonrası rol kompozisyonu (2 LMG, 2 tabanca, 1 av tüfeği, 1 nişancı)
// korunur ve sonraki bot eklemeleri de aynı desene devam eder.
export function redistributeBotRoles(game, team) {
  const bots = [...game.players.values()].filter((p) => p.bot && p.team === team);
  for (let i = 0; i < bots.length; i++) {
    const p = bots[i];
    const role = ROLE_PATTERN[i % ROLE_PATTERN.length];
    if (p.roleWeapon === role) continue;
    p.roleWeapon = role;
    if (!p.alive) continue;
    // Canlı botun elindeki bıçağa dokunma; ateşli silahtaysa yeni role uygun
    // tutarlı şarjör/yedek ile güncelle (eski silahın mermi sayısı taşınmaz).
    if (p.weapon === 'knife') continue;
    const w = weaponFor(role);
    p.primaryWeapon = role;
    p.weapon = role;
    p.loadout = createLoadout(role);
    p.ammo = w.magSize;
    p.reserve = w.reserve;
    p.reloadingUntil = 0;
  }
}

export function resetBot(p) {
  p.enemyId = null;
  p.targetLockUntil = 0;
  p.enemySeenAt = 0;
  p.nextThink = 0;
  p.nextShotAt = 0;
  p.reactionUntil = 0;
  p.goalZone = null;
  p.goal = null;
  p.goalDefense = false;
  p.objectiveUntil = 0;
  p.wanderAt = 0;
  p.transport = null;
  p.transportCooldownUntil = 0;
  p.retreatUntil = 0;
  p.retreatCooldownUntil = 0;
  p.lowHpRetreated = false;
  p.driveStuckCount = 0;
  p.driveCheckAt = undefined;
  p.driveRefX = undefined;
  p.driveRefZ = undefined;
  p.strafeDir = 1;
  p.strafeSwitch = 0;
  p.burstCount = 0;
  p.stuckAt = 0;
  p.lastX = 0;
  p.lastZ = 0;
  p.detourUntil = 0;
  p.detourAngle = 0;
  p.airVy = 0;
  p.aimSince = 0;
  p.aimSettled = false;
  p.telemetry = newTelemetry();
}

export function createBotPlayer(game, team) {
  const id = 'b' + game.nextPlayerNum++;
  const weapon = roleForNewBot(game, team);
  return {
    id,
    name: pickBotName(game),
    team,
    bot: true,
    ws: null,
    weapon,
    roleWeapon: weapon,
    hp: 100,
    alive: false,
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
    pitch: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    airVy: 0,
    aim: false,
    aimSince: 0,
    aimSettled: false,
    moving: false,
    sprint: false,
    crouch: false,
    swim: false,
    inVehicle: null,
    seat: null,
    ammo: 0,
    reserve: 0,
    reloadingUntil: 0,
    lastShotAt: 0,
    kills: 0,
    deaths: 0,
    score: 0,
    captures: 0,
    streak: 0,
    spawnProtectUntil: 0,
    respawnAt: 0,
    joinedAt: Date.now(),
    lastInputAt: Date.now(),
    enemyId: null,
    targetLockUntil: 0,
    enemySeenAt: 0,
    nextThink: 0,
    nextShotAt: 0,
    reactionUntil: 0,
    goalZone: null,
    goal: null,
    goalDefense: false,
    objectiveUntil: 0,
    wanderAt: 0,
    transport: null,
    transportCooldownUntil: 0,
    retreatUntil: 0,
    retreatCooldownUntil: 0,
    lowHpRetreated: false,
    driveStuckCount: 0,
    driveCheckAt: undefined,
    strafeDir: 1,
    strafeSwitch: 0,
    burstCount: 0,
    stuckAt: 0,
    lastX: 0,
    lastZ: 0,
    detourUntil: 0,
    detourAngle: 0,
    telemetry: newTelemetry(),
  };
}

function normalize(x, y, z) {
  const len = Math.hypot(x, y, z) || 1;
  return { x: x / len, y: y / len, z: z / len };
}

function coneDirection(dir, spread) {
  const upX = Math.abs(dir.y) > 0.98 ? 1 : 0;
  const upY = Math.abs(dir.y) > 0.98 ? 0 : 1;
  let rx = dir.y * 0 - dir.z * upY;
  let ry = dir.z * upX - dir.x * 0;
  let rz = dir.x * upY - dir.y * upX;
  const rl = Math.hypot(rx, ry, rz) || 1;
  rx /= rl;
  ry /= rl;
  rz /= rl;
  const ux = ry * dir.z - rz * dir.y;
  const uy = rz * dir.x - rx * dir.z;
  const uz = rx * dir.y - ry * dir.x;
  const a = Math.random() * Math.PI * 2;
  const r = Math.sqrt(Math.random()) * spread;
  return normalize(
    dir.x + (rx * Math.cos(a) + ux * Math.sin(a)) * r,
    dir.y + (ry * Math.cos(a) + uy * Math.sin(a)) * r,
    dir.z + (rz * Math.cos(a) + uz * Math.sin(a)) * r,
  );
}

function angleDelta(a, b) {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function normalizeAngle(a) {
  if (!Number.isFinite(a)) return 0;
  const t = Math.atan2(Math.sin(a), Math.cos(a));
  return Number.isFinite(t) ? t : 0;
}

function zoneDef(id) {
  return ZONES.find((z) => z.id === id) || null;
}

// Bölge çevresinde su/engel içine düşmeyen rastgele kara noktası seçer.
function randomGroundPoint(cx, cz, maxR, tries = 14) {
  for (let i = 0; i < tries; i++) {
    const a = Math.random() * Math.PI * 2;
    const r = Math.random() * maxR;
    const x = cx + Math.cos(a) * r;
    const z = cz + Math.sin(a) * r;
    if (heightAt(x, z) < WORLD.waterLevel - 1) continue;
    if (isBlocked(x, z, 0.9)) continue;
    return { x, z };
  }
  return { x: cx, z: cz };
}

// --- Hedef seçimi ---------------------------------------------------------

function needsObjective(game, bot, now) {
  if (!bot.goal || !bot.goalZone) return true;
  if (now >= bot.objectiveUntil) return true;
  const def = zoneDef(bot.goalZone);
  const st = game.zones.find((z) => z.id === bot.goalZone);
  if (!def || !st) return true;
  if (bot.goalDefense) {
    const enemyTeam = bot.team === 'red' ? 'blue' : 'red';
    if (st.owner !== bot.team) return true;
    if ((st.counts[enemyTeam] || 0) === 0 && st.capturingTeam !== enemyTeam && st.progress <= 0) return true;
  } else {
    if (st.owner === bot.team && st.progress <= 0) return true;
    if (def.type === 'hq' && def.team !== bot.team && game.ownedNonHq(bot.team) < MATCH.hqCaptureMinZones) return true;
  }
  return false;
}

const FRONTLINE_PRIORITY = {
  hill: 150,     // Merkez tepe taş kalesi: en yoğun kuşatma noktası
  village: 120,  // Balıkçı köyü: yakın mesafe çatışma merkezi
  farm: 115,     // Eski çiftlik: merkez koridoru
  harbor: 85,    // Güney limanı: kıyı çıkarma cephesi
  lighthouse: 30,
};

function chooseObjective(game, bot, now) {
  const zoneState = new Map(game.zones.map((z) => [z.id, z]));
  const defs = ZONES;
  const enemyTeam = bot.team === 'red' ? 'blue' : 'red';
  bot.objectiveUntil = now + 6000 + Math.random() * 2800;
  if (bot.telemetry) bot.telemetry.objectiveSwitches++;

  // Takım içi hedef sayacı: tek başına dağılmak yerine 3-5 kişilik dalgalar halinde cepheye yüklen.
  const allyHeading = Object.create(null);
  for (const other of game.players.values()) {
    if (other.id === bot.id || !other.alive || other.team !== bot.team || !other.goalZone) continue;
    allyHeading[other.goalZone] = (allyHeading[other.goalZone] || 0) + 1;
  }

  // Kendi bölgemiz (özellikle HQ veya merkez tepe kalesi) saldırı altındaysa önce onu savun.
  let defend = null;
  let defendScore = Infinity;
  for (const def of defs) {
    const st = zoneState.get(def.id);
    if (!st || st.owner !== bot.team) continue;
    const threatened = (st.counts[enemyTeam] || 0) > 0 || st.capturingTeam === enemyTeam || st.progress > 0;
    if (!threatened) continue;
    const d = dist2d(bot.x, bot.z, def.x, def.z);
    // İlerlemesi %25'i geçen baskın, merkez kale ve kendi HQ önceliklidir.
    const range = def.type === 'hq' ? 460 : 380;
    let score = d
      - (st.progress > 25 ? 240 : 0)
      - (st.contested ? 180 : 0)
      - (def.type === 'hq' ? 300 : (FRONTLINE_PRIORITY[def.id] || 0) * 0.7);
    if (d < range && score < defendScore) {
      defendScore = score;
      defend = def;
    }
  }
  if (defend && Math.random() < 0.85) {
    bot.goalZone = defend.id;
    bot.goalDefense = true;
    bot.goal = randomGroundPoint(defend.x, defend.z, defend.captureRadius * 0.45);
    return;
  }

  const ownedNonHq = game.ownedNonHq(bot.team);
  const candidates = [];
  for (const def of defs) {
    const st = zoneState.get(def.id);
    if (!st || st.owner === bot.team) continue;
    if (def.type === 'hq' && def.team !== bot.team && ownedNonHq < MATCH.hqCaptureMinZones) continue;
    const d = dist2d(bot.x, bot.z, def.x, def.z);
    const allies = allyHeading[def.id] || 0;
    const progressBonus = st.progress > 0 ? st.progress * 1.9 : 0;
    const contestBonus = st.contested ? 210 : 0;
    const frontBonus = FRONTLINE_PRIORITY[def.id] || 0;
    // 1..4 dostun ilerlediği hedefe katıl (manga uyumu); 5+ bot birikince diğer cepheleri aç ki 2-3 sıcak çatışma aynı anda sürsün.
    const squadBonus = allies > 0 && allies <= 4 ? 95 : allies >= 5 ? -180 - (allies - 5) * 60 : 0;
    let weight = d - progressBonus - contestBonus - frontBonus - squadBonus + Math.random() * 85;
    // Kaybedilmiş kendi HQ'sini geri alma en yüksek ağırlıktır.
    const lostOwnHq = def.type === 'hq' && def.team === bot.team;
    if (lostOwnHq) weight -= 650;
    else if (def.type === 'hq') weight -= 120;
    candidates.push({ def, weight });
  }
  if (candidates.length) {
    candidates.sort((a, b) => a.weight - b.weight);
    const chosen = candidates[0].def;
    bot.goalZone = chosen.id;
    bot.goalDefense = false;
    bot.goal = randomGroundPoint(chosen.x, chosen.z, chosen.captureRadius * 0.55);
  } else {
    const own = defs.filter((d) => zoneState.get(d.id)?.owner === bot.team);
    const chosen = own[Math.floor(Math.random() * own.length)] || defs[0];
    bot.goalZone = chosen.id;
    bot.goalDefense = true;
    bot.goal = randomGroundPoint(chosen.x, chosen.z, chosen.captureRadius * 0.45);
  }
}

// --- Düşman tespiti (hedef kilidi) ----------------------------------------

const BOT_FOV_COS = Math.cos((75 * Math.PI) / 180); // 150° ön görüş konisi
const BOT_CLOSE_AWARE = 22;

function botSightRange(bot) {
  return bot.weapon === 'sniper' ? 240 : 120;
}

function findEnemy(game, bot) {
  let best = null;
  let bestDist = botSightRange(bot);
  const eye = game.eyePos(bot);
  const fwdX = -Math.sin(bot.yaw);
  const fwdZ = -Math.cos(bot.yaw);
  for (const other of game.players.values()) {
    if (!other.alive || other.team === bot.team || other.id === bot.id) continue;
    if (Date.now() < other.spawnProtectUntil) continue;
    const d = dist2d(bot.x, bot.z, other.x, other.z);
    if (d >= bestDist) continue;
    if (d > BOT_CLOSE_AWARE) {
      const invD = 1 / (d || 1);
      const dot = fwdX * (other.x - bot.x) * invD + fwdZ * (other.z - bot.z) * invD;
      if (dot < BOT_FOV_COS) continue;
    }
    if (!lineOfSight(eye.x, eye.y, eye.z, other.x, other.y + 1.1, other.z, d + 4)) continue;
    bestDist = d;
    best = other;
  }
  return best;
}

// Düşman hedefini 6.5-10 sn sabitler; ışın kesilirse kısa süre sonra bırakır.
function updateEnemy(game, bot, now) {
  const cur = bot.enemyId ? game.players.get(bot.enemyId) : null;
  if (cur && cur.alive && now < cur.spawnProtectUntil) {
    // Doğma korumalı hedefe kilit ve ateş sürdürülmez.
    bot.enemyId = null;
    bot.targetLockUntil = 0;
  }
  if (cur && cur.alive && cur.id === bot.enemyId && now < bot.targetLockUntil) {
    if (dist2d(bot.x, bot.z, cur.x, cur.z) <= botSightRange(bot)) return;
  }
  bot.enemyId = null;
  bot.targetLockUntil = 0;
  const found = findEnemy(game, bot);
  if (found) {
    bot.enemyId = found.id;
    bot.targetLockUntil = now + 6500 + Math.random() * 3500;
    bot.reactionUntil = now + 320 + Math.random() * 420;
    bot.enemySeenAt = now;
  }
}

// --- Hareket --------------------------------------------------------------

function steerAroundObstacles(bot, dx, dz) {
  let ax = dx;
  let az = dz;
  const near = queryObstacles(OBSTACLE_HASH, bot.x, bot.z, 5.5);
  for (const o of near) {
    const ox = bot.x - o.x;
    const oz = bot.z - o.z;
    const d = Math.hypot(ox, oz);
    if (d < o.r + 1.35 && d > 0.01) {
      const w = (o.r + 1.35 - d) / (o.r + 1.35);
      ax += (ox / d) * w * 1.9;
      az += (oz / d) * w * 1.9;
    }
  }
  const l = Math.hypot(ax, az) || 1;
  return { x: ax / l, z: az / l };
}

function tryMove(game, bot, dx, dz, speed, dt, opts) {
  const allowWater = !!(opts && opts.allowWater);
  const minAhead = allowWater ? -4.5 : 0.85;
  const step = speed * dt;
  let dir = steerAroundObstacles(bot, dx, dz);

  // Suya girmeden yön değiştir (tekneye binerken derin kıyı suyuna girmeye izin var).
  const check = (vx, vz) => heightAt(bot.x + vx * 4.5, bot.z + vz * 4.5) > minAhead;
  if (!check(dir.x, dir.z)) {
    let found = false;
    for (const angle of [0.8, -0.8, 1.6, -1.6, 2.4, -2.4]) {
      const c = Math.cos(angle);
      const s = Math.sin(angle);
      const rx = dir.x * c - dir.z * s;
      const rz = dir.x * s + dir.z * c;
      if (check(rx, rz)) {
        dir = { x: rx, z: rz };
        found = true;
        break;
      }
    }
    if (!found) return false;
  }

  let nx = bot.x + dir.x * step;
  let nz = bot.z + dir.z * step;

  // Engellerden dışarı it.
  const col = resolveObstacleCollisions(nx, nz, 0.55);
  nx = col.x;
  nz = col.z;

  const ground = heightAt(nx, nz);
  if (ground < (allowWater ? -4.5 : 0.65)) {
    bot.vx = 0;
    bot.vz = 0;
    return false;
  }
  nx = Math.max(-770, Math.min(770, nx));
  nz = Math.max(-770, Math.min(770, nz));
  const prevX = bot.x;
  const prevZ = bot.z;
  bot.x = nx;
  bot.z = nz;
  bot.y = ground < WORLD.waterLevel - 0.55 ? WORLD.waterLevel - 0.55 : ground;
  bot.swim = ground < WORLD.waterLevel - 0.9 && bot.y < WORLD.waterLevel + 0.6;
  const safeDt = Math.max(dt, 0.016);
  bot.vx = (nx - prevX) / safeDt;
  bot.vz = (nz - prevZ) / safeDt;

  const targetYaw = Math.atan2(-dir.x, -dir.z);
  bot.yaw += angleDelta(bot.yaw, targetYaw) * Math.min(1, dt * 10);
  bot.moving = true;
  bot.sprint = speed > 7;
  return true;
}

// --- Taşıt kullanımı ------------------------------------------------------

function waterPointForZone(def) {
  if (!def) return null;
  if (waterPointCache.has(def.id)) return waterPointCache.get(def.id);
  const r = Math.hypot(def.x, def.z) || 1;
  const ox = def.x / r;
  const oz = def.z / r;
  let best = null;
  for (let d = 10; d <= 180; d += 4) {
    const x = def.x + ox * d;
    const z = def.z + oz * d;
    if (terrainHeightAt(x, z) < -1.6) {
      best = { x, z };
      break;
    }
  }
  waterPointCache.set(def.id, best);
  return best;
}

function nearestFreeVehicle(game, bot, type, maxDist) {
  let best = null;
  let bestD = maxDist;
  for (const v of game.vehicles) {
    if (v.type !== type || v.personal) continue;
    if (type === 'boat') {
      if (v.driver && v.passenger && v.passenger2) continue;
      if (v.driver) {
        const driver = game.players.get(v.driver);
        if (driver && driver.team !== bot.team) continue;
      }
    } else if (v.driver || v.passenger || v.passenger2) {
      continue;
    }
    const d = dist2d(bot.x, bot.z, v.x, v.z);
    if (d < bestD) {
      bestD = d;
      best = v;
    }
  }
  return best;
}

function maybeStartTransport(game, bot, now) {
  if (bot.transport || bot.inVehicle || now < bot.transportCooldownUntil) return;
  if (!bot.goal || !bot.goalZone) return;
  if (now < bot.retreatUntil) return;
  const distGoal = dist2d(bot.x, bot.z, bot.goal.x, bot.goal.z);
  if (distGoal < 150) return;
  const def = zoneDef(bot.goalZone);
  // Liman/fener gibi kıyı hedeflerine tekne feribotu (su geçişi kısa olsa bile).
  if (def && COASTAL_ZONES.has(def.type)) {
    const water = waterPointForZone(def);
    if (water && distGoal > 55) {
      const boat = nearestFreeVehicle(game, bot, 'boat', 150);
      if (boat) {
        bot.transport = { phase: 'toVeh', vid: boat.id, kind: 'boat', phaseAt: now, bestDist: null };
        return;
      }
    }
  }
  if (distGoal > 220) {
    const scooter = nearestFreeVehicle(game, bot, 'scooter', 34);
    if (scooter) {
      bot.transport = { phase: 'toVeh', vid: scooter.id, kind: 'scooter', phaseAt: now, bestDist: null };
    }
  }
}

function exitBotVehicle(game, bot, now) {
  bot.transport = null;
  bot.transportCooldownUntil = now + 10000;
  bot.driveStuckCount = 0;
  bot.driveCheckAt = undefined;
  game.onExit(bot);
  bot.objectiveUntil = 0;
}

function headingClear(v, isBoat, hx, hz) {
  const cfg = VEHICLES[v.type];
  for (const look of isBoat ? [8, 18] : [6, 12]) {
    const x = v.x + hx * look;
    const z = v.z + hz * look;
    if (Math.abs(x) > 760 || Math.abs(z) > 760) return false;
    if (isBoat) {
      if (terrainHeightAt(x, z) > -0.8) return false;
      if (resolveDockCollision(x, z, cfg.radius * 0.7).hit) return false;
    } else {
      if (heightAt(x, z) < 0.45) return false;
      const col = resolveObstacleCollisions(x, z, cfg.radius * 0.7);
      if (Math.hypot(col.x - x, col.z - z) > 0.3) return false;
    }
  }
  return true;
}

function boatWaypoint(v, target) {
  const dist = dist2d(v.x, v.z, target.x, target.z);
  if (dist < 30) return target;
  const r0 = Math.hypot(v.x, v.z) || 1;
  const theta0 = Math.atan2(v.z, v.x);
  const thetaT = Math.atan2(target.z, target.x);
  const dTheta = normalizeAngle(thetaT - theta0);
  if (Math.abs(dTheta) < 0.14 && r0 < BOAT_SAFE_RADIUS + 40) return target;
  const stepAngle = theta0 + Math.sign(dTheta) * Math.min(Math.abs(dTheta), 0.42);
  return { x: Math.cos(stepAngle) * BOAT_SAFE_RADIUS, z: Math.sin(stepAngle) * BOAT_SAFE_RADIUS };
}

function botDrive(game, bot, now, dt) {
  const v = game.vehicle(bot.inVehicle);
  if (!v || v.driver !== bot.id) {
    bot.transport = null;
    if (bot.inVehicle) game.onExit(bot);
    return;
  }
  const isBoat = v.type === 'boat';
  const cfg = VEHICLES[v.type];
  if (!bot.transport || bot.transport.phase !== 'drive') {
    bot.transport = { phase: 'drive', vid: v.id, until: now + 110000 };
  }
  const tr = bot.transport;
  tr.until = tr.until || now + 110000;

  const def = zoneDef(bot.goalZone);
  let target = null;
  if (isBoat) {
    target = waterPointForZone(def);
  } else if (bot.goal) {
    target = bot.goal;
  }
  if (!target || now > tr.until) {
    exitBotVehicle(game, bot, now);
    return;
  }

  const distToTarget = dist2d(v.x, v.z, target.x, target.z);
  if (isBoat ? distToTarget < 24 : distToTarget < 26) {
    exitBotVehicle(game, bot, now);
    return;
  }

  const wp = isBoat ? boatWaypoint(v, target) : target;
  const desired = Math.atan2(wp.x - v.x, wp.z - v.z);
  let dirX = Math.sin(v.ry);
  let dirZ = Math.cos(v.ry);
  const clearNow = headingClear(v, isBoat, dirX, dirZ);
  let delta;
  if (!clearNow) {
    let alt = null;
    for (const off of [0.45, -0.45, 0.9, -0.9, 1.4, -1.4, 1.9, -1.9]) {
      const a = v.ry + off;
      if (headingClear(v, isBoat, Math.sin(a), Math.cos(a))) {
        alt = a;
        break;
      }
    }
    if (alt !== null) {
      delta = angleDelta(v.ry, alt);
      v.speed = Math.max(0, v.speed - cfg.brake * 0.5 * dt);
    } else {
      delta = 0;
      v.speed = Math.max(-cfg.reverseSpeed * 0.6, v.speed - cfg.brake * dt);
    }
  } else {
    delta = angleDelta(v.ry, desired);
  }
  const maxTurn = cfg.turnRate * dt;
  v.ry = normalizeAngle(v.ry + clamp(delta, -maxTurn, maxTurn));
  dirX = Math.sin(v.ry);
  dirZ = Math.cos(v.ry);
  const aligned = Math.abs(angleDelta(v.ry, desired)) < 0.7;
  const cruise = cfg.maxSpeed * (aligned && clearNow ? 0.84 : 0.45);
  v.speed = clamp(
    v.speed + clamp(cruise - v.speed, -cfg.brake * dt, cfg.accel * dt),
    -cfg.reverseSpeed * 0.6,
    cfg.maxSpeed + 1,
  );

  let nx = v.x + dirX * v.speed * dt;
  let nz = v.z + dirZ * v.speed * dt;
  if (isBoat) {
    if (terrainHeightAt(nx, nz) > -0.6) {
      nx = v.x;
      nz = v.z;
      v.speed *= 0.25;
    } else {
      const dockCol = resolveDockCollision(nx, nz, cfg.radius * 0.7);
      if (dockCol.hit) {
        nx = dockCol.x;
        nz = dockCol.z;
        v.speed *= 0.35;
      }
    }
  } else {
    if (heightAt(nx, nz) < 0.45) {
      nx = v.x;
      nz = v.z;
      v.speed *= 0.2;
    } else {
      const col = resolveObstacleCollisions(nx, nz, cfg.radius * 0.7);
      if (Math.hypot(col.x - nx, col.z - nz) > 0.4) {
        nx = col.x;
        nz = col.z;
        v.speed *= 0.35;
      }
    }
  }
  nx = clamp(nx, -770, 770);
  nz = clamp(nz, -770, 770);
  const moved = Math.hypot(nx - v.x, nz - v.z);
  v.x = nx;
  v.z = nz;
  if (isBoat) {
    const seabed = terrainHeightAt(v.x, v.z);
    v.y = seabed > 0.2 ? seabed + 0.25 : WORLD.waterLevel + 0.28;
  } else {
    v.y = Math.max(WORLD.waterLevel + 0.3, heightAt(v.x, v.z) + 0.35);
  }
  v.rx = 0;
  v.rz = 0;
  v.lastUpdate = now;
  v.moveBudget = 2.0;

  for (const id of [v.driver, v.passenger, v.passenger2]) {
    if (!id) continue;
    const occ = game.players.get(id);
    if (occ && occ.inVehicle === v.id) {
      game.syncOccupant(occ);
      if (occ.bot) {
        occ.yaw = v.ry;
        occ.pitch = 0;
        occ.aim = false;
        occ.crouching = false;
        occ.crouch = false;
      }
    }
  }
  bot.yaw = v.ry;
  bot.pitch = 0;
  if (bot.telemetry) bot.telemetry.distance += moved;

  if (now >= (bot.driveCheckAt || 0)) {
    const progressed = Math.hypot(v.x - (bot.driveRefX ?? v.x), v.z - (bot.driveRefZ ?? v.z));
    bot.driveRefX = v.x;
    bot.driveRefZ = v.z;
    bot.driveCheckAt = now + 1600;
    if (progressed < 2.5) {
      bot.driveStuckCount = (bot.driveStuckCount || 0) + 1;
      if (bot.driveStuckCount >= 3) {
        exitBotVehicle(game, bot, now);
        return;
      }
    } else {
      bot.driveStuckCount = 0;
    }
  }
  if (now - (v.broadcastAt || 0) > 80) {
    v.broadcastAt = now;
    game.broadcast({ t: 'vehState', vehicle: game.vehicleSnapshot(v) });
  }
}

// --- Çatışma --------------------------------------------------------------

// Hitscan silahlarda gecikme telafisi yoktur; nişan gövde merkezine verilir (kafa lazeri değil).
function aimDir(game, bot, enemy, weapon, extraError) {
  const eye = game.eyePos(bot);
  const target = game.eyePos(enemy);
  const dist = Math.hypot(enemy.x - bot.x, enemy.z - bot.z);
  const aim = normalize(target.x - eye.x, target.y - eye.y - 0.52, target.z - eye.z);
  const error = (weapon.id === 'sniper' ? 0.008 : weapon.id === 'shotgun' ? 0.018 : 0.014)
    + dist * 0.00008 + extraError;
  const dir = coneDirection(aim, error);
  bot.yaw = Math.atan2(-dir.x, -dir.z);
  bot.pitch = Math.asin(Math.max(-1, Math.min(1, dir.y)));
  return { dir, dist };
}

function botCombat(game, bot, enemy, now, dt) {
  const weapon = weaponFor(bot.weapon);
  const { dir, dist } = aimDir(game, bot, enemy, weapon, 0);
  bot.aim = true;
  bot.crouch = !!bot.reloadingUntil || dist > 38;

  // Av tüfeği 45 m menzilli, düşüş 32 m'de biter: 32 m'ye kadar ateş eder,
  // 24 m üstünde yan kaçmak yerine hedefe kapanır. Bıçak da yakın mesafe silahıdır.
  const inRange = weapon.melee ? dist <= 3.0
    : weapon.id === 'shotgun' ? dist <= 32 : weapon.id === 'sniper' ? dist >= 16 : true;
  const hasAmmo = bot.ammo > 0 || bot.reserve > 0;
  const reloading = bot.reloadingUntil && now < bot.reloadingUntil;
  const readyAt = Math.max(bot.reactionUntil, bot.nextShotAt);
  // Atış penceresi yaklaşırken kısa süre sabit dur: hareket saçılması eklenmesin.
  const holdStill = !reloading && hasAmmo && inRange && now + 240 >= readyAt;

  if (reloading) {
    bot.crouch = true;
  } else if (!holdStill) {
    if (now > bot.strafeSwitch) {
      bot.strafeDir *= -1;
      bot.strafeSwitch = now + 900 + Math.random() * 1200;
    }
    const toX = (enemy.x - bot.x) / (dist || 1);
    const toZ = (enemy.z - bot.z) / (dist || 1);
    if (weapon.melee && dist > 2.4) {
      tryMove(game, bot, toX, toZ, 6.8, dt);
    } else if (weapon.id === 'shotgun' && dist > 24) {
      // Av tüfeği ancak yakın mesafede etkili: doğrudan hedefe kapan.
      tryMove(game, bot, toX, toZ, dist > 30 ? 6.8 : 6.0, dt);
    } else {
      let mx = -toZ * bot.strafeDir;
      let mz = toX * bot.strafeDir;
      if (dist < 11) {
        mx -= toX * 0.9;
        mz -= toZ * 0.9;
      } else if (weapon.id === 'sniper') {
        if (dist < 24) {
          mx -= toX * 1.1;
          mz -= toZ * 1.1;
        }
      } else if (dist > 44) {
        // Tabanca/LMG saçılması uzakta büyük: yan kaçışı azaltıp mesafeyi kapat.
        mx = mx * 0.55 + toX * 1.1;
        mz = mz * 0.55 + toZ * 1.1;
      }
      const ml = Math.hypot(mx, mz) || 1;
      tryMove(game, bot, mx / ml, mz / ml, 4.2, dt);
    }
    bot.yaw = Math.atan2(-dir.x, -dir.z);
    bot.pitch = Math.asin(Math.max(-1, Math.min(1, dir.y)));
  } else {
    bot.moving = false;
    bot.sprint = false;
    bot.vx = 0;
    bot.vz = 0;
  }

  if (reloading || now < bot.reactionUntil || now < bot.nextShotAt) return;
  if (!inRange) return;
  if (bot.ammo <= 0) {
    // Sınırsız yedek mermi yok: yedek bittiyse şarjör doldurma döngüsüne girilmez.
    if (bot.reserve > 0) {
      game.startReload(bot);
      if (bot.telemetry) bot.telemetry.reloads++;
    }
    bot.crouch = true;
    bot.nextShotAt = now + 900;
    return;
  }
  game.fireWeapon(bot, dir);
  if (weapon.auto) {
    bot.burstCount++;
    if (bot.burstCount > 9 + Math.random() * 7) {
      bot.burstCount = 0;
      bot.nextShotAt = now + 450 + Math.random() * 550;
    } else {
      bot.nextShotAt = now + (60 / weapon.rpm) * 1000 + 20;
    }
  } else {
    bot.nextShotAt = now + (60 / weapon.rpm) * 1000 + 180 + Math.random() * 280;
  }
}

// --- Geri çekilme ---------------------------------------------------------

function botRetreat(game, bot, enemy, weapon, now, dt) {
  let target = null;
  let bestD = Infinity;
  for (const def of ZONES) {
    const st = game.zones.find((z) => z.id === def.id);
    if (!st || st.owner !== bot.team) continue;
    const d = dist2d(bot.x, bot.z, def.x, def.z);
    if (d < bestD) {
      bestD = d;
      target = def;
    }
  }
  if (!target) target = zoneDef(bot.team === 'red' ? 'red_hq' : 'blue_hq') || ZONES[0];
  let dx = target.x - bot.x;
  let dz = target.z - bot.z;
  if (enemy) {
    const ex = bot.x - enemy.x;
    const ez = bot.z - enemy.z;
    const el = Math.hypot(ex, ez) || 1;
    dx += (ex / el) * 30;
    dz += (ez / el) * 30;
  }
  const dl = Math.hypot(dx, dz) || 1;

  // Geri çekilirken şarjörü doldur.
  if (!weapon.melee && bot.reloadingUntil === 0 && bot.ammo < weapon.magSize && bot.reserve > 0) {
    game.startReload(bot);
    if (bot.telemetry) bot.telemetry.reloads++;
  }

  // Köşeye sıkışınca ateş et.
  if (enemy && enemy.alive && Date.now() >= (enemy.spawnProtectUntil || 0)) {
    const d = dist2d(bot.x, bot.z, enemy.x, enemy.z);
    if (d < 20) {
      const { dir } = aimDir(game, bot, enemy, weapon, 0.004);
      bot.aim = true;
      const reloading = bot.reloadingUntil && now < bot.reloadingUntil;
      if (!reloading && now >= bot.reactionUntil && now >= bot.nextShotAt && bot.ammo > 0) {
        game.fireWeapon(bot, dir);
        bot.nextShotAt = now + Math.max((60 / weapon.rpm) * 1000 * 1.4, 260);
      }
    }
  }
  const stepX = dx / dl;
  const stepZ = dz / dl;
  const moved = tryMove(game, bot, stepX, stepZ, 8.4, dt);
  if (moved) return true;
  // Geri çekilme yolu kapalıysa yan/ters yönleri dene; hiçbiri açık değilse bu tur bitir.
  for (const ang of [0.8, -0.8, 1.6, -1.6, 2.4, -2.4]) {
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    const rx = stepX * c - stepZ * s;
    const rz = stepX * s + stepZ * c;
    if (tryMove(game, bot, rx, rz, 8.4, dt)) return true;
  }
  return false;
}

// --- Hedefe yürüme --------------------------------------------------------

function botWalkObjective(game, bot, weapon, now, dt) {
  // Şarjör planı: sakin anda düşük şarjörü doldur.
  if (!weapon.melee && bot.reloadingUntil === 0 && bot.ammo < Math.floor(weapon.magSize * 0.35) && bot.reserve > 0) {
    game.startReload(bot);
    if (bot.telemetry) bot.telemetry.reloads++;
  }
  if (!bot.goal && !bot.transport) return;

  let goal = bot.goal;
  let transportApproach = false;
  let allowWater = false;

  if (bot.transport && bot.transport.phase === 'toVeh') {
    const v = game.vehicle(bot.transport.vid);
    // Ulaşılamayan araca sonsuz yaklaşma döngüsünü kes; teknede boş yolcu koltuğuna binilebilir.
    const approachTimedOut = now - (bot.transport.phaseAt || now) > 20000;
    const isBoatApproach = bot.transport.kind === 'boat';
    const enemyDriver = v && v.driver ? game.players.get(v.driver) : null;
    const full = !v || (isBoatApproach
      ? !!(v.driver && v.passenger && v.passenger2) || (enemyDriver && enemyDriver.team !== bot.team)
      : !!(v.driver || v.passenger || v.passenger2));
    if (approachTimedOut || !v || v.type !== bot.transport.kind || full) {
      bot.transport = null;
      bot.transportCooldownUntil = now + 4000;
    } else {
      const dv = dist2d(bot.x, bot.z, v.x, v.z);
      const enterDist = VEHICLES[v.type].enterRadius + 2.5;
      if (dv <= enterDist && bot.alive) {
        game.onEnter(bot, { vid: v.id });
        if (bot.inVehicle === v.id) {
          if (v.driver === bot.id) {
            bot.transport.phase = 'drive';
            bot.transport.until = now + 110000;
            bot.driveCheckAt = now + 1600;
            bot.driveRefX = v.x;
            bot.driveRefZ = v.z;
            bot.driveStuckCount = 0;
            if (v.type === 'boat') {
              bot.goal = null;
              bot.objectiveUntil = 0;
            }
          } else {
            bot.transport.phase = 'ride';
            bot.transport.until = now + 90000;
          }
          if (bot.telemetry) bot.telemetry.vehicleRides++;
          return;
        }
        bot.transport = null;
        bot.transportCooldownUntil = now + 4000;
      } else {
        goal = { x: v.x, z: v.z };
        transportApproach = true;
        // Sığ/orta derin suya girip tekneye binmeye izin ver (kıyıya yakın botlar için).
        allowWater = v.type === 'boat' && dv < 60;
      }
    }
  }

  if (!goal) return;
  let dx = goal.x - bot.x;
  let dz = goal.z - bot.z;
  let d = Math.hypot(dx, dz);

  if (!transportApproach && d < 3.5) {
    // Bölge içinde kal; hedef noktası sabit, yalnızca ara sıra küçük yer değiştir.
    if (now >= (bot.wanderAt || 0)) {
      bot.wanderAt = now + 3500 + Math.random() * 3000;
      const def = zoneDef(bot.goalZone);
      if (def) {
        const a = Math.random() * Math.PI * 2;
        const r = Math.random() * def.captureRadius * 0.55;
        bot.goal = { x: def.x + Math.cos(a) * r, z: def.z + Math.sin(a) * r };
        goal = bot.goal;
        dx = goal.x - bot.x;
        dz = goal.z - bot.z;
        d = Math.hypot(dx, dz);
      }
    }
    if (d < 0.5) return;
  }

  if (now < bot.detourUntil) {
    dx = Math.cos(bot.detourAngle);
    dz = Math.sin(bot.detourAngle);
  }
  const dl = Math.hypot(dx, dz) || 1;
  const moveSpeed = transportApproach ? 6.6 : d > 45 ? 7.6 : 5.6;
  const moved = tryMove(game, bot, dx / dl, dz / dl, moveSpeed, dt, allowWater ? { allowWater: true } : undefined);

  // Sıkışma kontrolü (engelde yerinde sayma durumu)
  if (now - (bot.stuckAt || 0) > 850) {
    const progress = Math.hypot(bot.x - (bot.lastX || 0), bot.z - (bot.lastZ || 0));
    bot.lastX = bot.x;
    bot.lastZ = bot.z;
    bot.stuckAt = now;
    if (progress < 0.45 && d > 5 && now > bot.detourUntil) {
      bot.detourUntil = now + 1300 + Math.random() * 1100;
      bot.detourAngle = Math.atan2(dz, dx) + (Math.random() < 0.5 ? 1 : -1) * (1.3 + Math.random());
    }
  }

  if (!moved) {
    bot.detourUntil = now + 900 + Math.random() * 900;
    bot.detourAngle = Math.atan2(goal.z - bot.z, goal.x - bot.x)
      + (Math.random() < 0.5 ? 1 : -1) * (0.9 + Math.random() * 1.6);
  } else if (now >= bot.detourUntil) {
    bot.detourUntil = 0;
  }
}

function botPassengerTick(game, bot, v, now) {
  const def = zoneDef(bot.goalZone);
  const water = def ? waterPointForZone(def) : null;
  if (!def || (water && dist2d(v.x, v.z, water.x, water.z) < 28)
    || dist2d(v.x, v.z, def.x, def.z) < 42
    || (bot.transport && bot.transport.until && now > bot.transport.until)) {
    exitBotVehicle(game, bot, now);
    return;
  }
  const weapon = weaponFor(bot.weapon);
  if (now >= bot.nextThink) {
    bot.nextThink = now + 260 + Math.random() * 160;
    updateEnemy(game, bot, now);
  }
  const enemy = bot.enemyId ? game.players.get(bot.enemyId) : null;
  if (!enemy || !enemy.alive || Date.now() < enemy.spawnProtectUntil) return;
  const d = dist2d(bot.x, bot.z, enemy.x, enemy.z);
  const eye = game.eyePos(bot);
  if (d >= botSightRange(bot) || !lineOfSight(eye.x, eye.y, eye.z, enemy.x, enemy.y + 1.05, enemy.z, d + 4)) return;
  const { dir } = aimDir(game, bot, enemy, weapon, 0.008);
  bot.aim = true;
  if (!weapon.melee && bot.ammo <= 0) {
    if (bot.reserve > 0 && !bot.reloadingUntil) game.startReload(bot);
    return;
  }
  if (!bot.reloadingUntil && now >= bot.reactionUntil && now >= bot.nextShotAt) {
    game.fireWeapon(bot, dir);
    bot.nextShotAt = now + Math.max((60 / weapon.rpm) * 1000 * 1.25, 220);
  }
}

// --- Ana güncelleme -------------------------------------------------------

export function botTick(game, bot, now, dt) {
  if (!bot.alive) {
    if (now >= bot.respawnAt) game.respawnPlayer(bot, bot.roleWeapon || bot.weapon);
    return;
  }
  if (bot.hp > LOW_HEALTH) bot.lowHpRetreated = false;
  if (bot.transport && (bot.transport.phase === 'drive' || bot.transport.phase === 'ride') && !bot.inVehicle) {
    bot.transport = null;
  }
  if (bot.inVehicle) {
    const v = game.vehicle(bot.inVehicle);
    if (v && v.driver === bot.id) botDrive(game, bot, now, dt);
    else if (v) botPassengerTick(game, bot, v, now);
    else {
      bot.transport = null;
      game.onExit(bot);
    }
    return;
  }

  bot.moving = false;
  bot.sprint = false;
  bot.aim = false;
  bot.crouch = false;
  bot.vx = 0;
  bot.vz = 0;
  const wasX = bot.x;
  const wasZ = bot.z;
  // Ateşli silahın mermisi tamamen bittiyse yakın dövüş bıçağına geç.
  const heldWeapon = weaponFor(bot.weapon);
  if (!heldWeapon.melee && bot.ammo <= 0 && bot.reserve <= 0) {
    game.onSwitchWeapon(bot, { weapon: 'knife' });
  }
  const weapon = weaponFor(bot.weapon);

  // Karar döngüsü (hedef kilidi + hedef seçimi burada, ~5/sn).
  if (now >= bot.nextThink) {
    bot.nextThink = now + 200 + Math.random() * 160;
    updateEnemy(game, bot, now);
    if (!bot.enemyId && needsObjective(game, bot, now)) chooseObjective(game, bot, now);
    maybeStartTransport(game, bot, now);
  }

  // Düşük can (her can döngüsünde en fazla 1 kez) veya mermi tükenmesi geri çekilmeyi tetikler.
  const hpLow = bot.hp <= LOW_HEALTH && !bot.lowHpRetreated;
  const dry = !weapon.melee && bot.ammo <= 0 && bot.reserve <= 0;
  if ((hpLow || dry) && now >= (bot.retreatCooldownUntil || 0) && now >= (bot.retreatUntil || 0)) {
    if (hpLow) bot.lowHpRetreated = true;
    bot.retreatUntil = now + 4500 + Math.random() * 2500;
    bot.retreatCooldownUntil = bot.retreatUntil + 14000;
    if (bot.telemetry) bot.telemetry.retreats++;
    bot.enemyId = null;
    bot.targetLockUntil = 0;
    bot.objectiveUntil = 0;
    bot.transport = null;
  }

  const enemy = bot.enemyId ? game.players.get(bot.enemyId) : null;
  let enemyVisible = false;
  if (enemy && enemy.alive) {
    const d = dist2d(bot.x, bot.z, enemy.x, enemy.z);
    const eye = game.eyePos(bot);
    if (d < botSightRange(bot) && lineOfSight(eye.x, eye.y, eye.z, enemy.x, enemy.y + 1.05, enemy.z, d + 4)) {
      enemyVisible = true;
      bot.enemySeenAt = now;
    } else if (now >= bot.targetLockUntil || now - (bot.enemySeenAt || 0) > 1500) {
      bot.enemyId = null;
      bot.targetLockUntil = 0;
    }
  } else if (bot.enemyId) {
    bot.enemyId = null;
    bot.targetLockUntil = 0;
  }

  if (now < bot.retreatUntil) {
    botRetreat(game, bot, enemyVisible ? enemy : null, weapon, now, dt);
  } else if (enemyVisible) {
    botCombat(game, bot, enemy, now, dt);
  } else {
    botWalkObjective(game, bot, weapon, now, dt);
  }

  if (bot.telemetry) bot.telemetry.distance += Math.hypot(bot.x - wasX, bot.z - wasZ);
}
