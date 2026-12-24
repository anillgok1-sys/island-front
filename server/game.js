// Oyun sunucusu: yetkili hasar, bölge kontrolü, araçlar, skor ve maç akışı.
import {
  MATCH, NET, PLAYER, TEAMS, VEHICLES, WORLD, clamp, dist2d,
} from '../shared/config.js';
import {
  ZONES, heightAt, terrainHeightAt, slopeAt, spawnAround, randomIslandSpawn, isBlocked,
  resolveObstacleCollisions, resolveDockCollision, raySphere, terrainRay, rayObstacle, lineOfSight, seatPosition, createVehicleSpawns,
} from '../shared/map.js';
import {
  WEAPONS, weaponFor, isPrimaryWeapon, damageAtRange, computeWeaponSpread, createLoadout, KNIFE_SPEED_MULT,
  pelletDirs, sanitizeSeed, playerHitParts,
} from '../shared/weapons.js';
import { botTick, createBotPlayer, resetBot, redistributeBotRoles } from './bots.js';

const MAX_TEAM = 12;
const TARGET_TEAM = 12;
const MAX_PLAYERS = 28;
const MAX_MSG = 8192;

function r2(v) {
  if (!Number.isFinite(v)) return 0;
  return Math.round(v * 100) / 100;
}

function normalizeAngle(a) {
  if (!Number.isFinite(a)) return 0;
  const t = Math.atan2(Math.sin(a), Math.cos(a));
  return Number.isFinite(t) ? t : 0;
}

// İstemcinin gönderdiği konum adımını engellere karşı alt adımlarla doğrular.
function sweepMove(fromX, fromZ, toX, toZ, radius) {
  const dx = toX - fromX;
  const dz = toZ - fromZ;
  const dist = Math.hypot(dx, dz);
  const steps = Math.max(1, Math.ceil(dist / 0.35));
  let x = fromX;
  let z = fromZ;
  for (let i = 0; i < steps; i++) {
    const col = resolveObstacleCollisions(x + dx / steps, z + dz / steps, radius);
    x = col.x;
    z = col.z;
  }
  return { x, z };
}

// Mesaj tipine göre saniyelik üst sınırlar: tek istemci oda yayınlarını
// veya oyun döngüsünü boğamaz.
const TYPE_LIMITS = {
  input: 40,
  veh: 30,
  shoot: 30,
  ping: 2,
  vehReset: 1,
  enter: 4,
  exit: 4,
  reload: 6,
  switchWeapon: 6,
  weapon: 6,
  redeploy: 1,
  respawn: 4,
  chat: 10,
  leave: 2,
  join: 2,
};
const GAMEPLAY_TYPES = new Set([
  'input', 'shoot', 'reload', 'switchWeapon', 'weapon', 'enter', 'exit',
  'veh', 'vehReset', 'redeploy', 'respawn',
]);

function num(v, fallback = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function normalize3(x, y, z) {
  const l = Math.hypot(x, y, z);
  if (l < 1e-6) return { x: 0, y: 0, z: 1 };
  return { x: x / l, y: y / l, z: z / l };
}

export class Game {
  constructor(roomId = 'ADA-01') {
    this.roomId = roomId;
    this.players = new Map();
    this.clients = new Set();
    this.nextPlayerNum = 1;
    this.vehicles = createVehicleSpawns();
    this.nextVehicleId = this.vehicles.length + 1;
    this.zones = ZONES.map((z) => ({
      id: z.id,
      owner: z.team,
      capturingTeam: null,
      progress: 0,
      contested: false,
      counts: { red: 0, blue: 0 },
      enemyNear: { red: false, blue: false },
      lastNotice: 0,
      contribution: {},
    }));
    this.scores = { red: 0, blue: 0 };
    this.match = this.freshMatch();
    this.lastTick = Date.now();
    this.zoneAcc = 0;
    this.scoreAcc = 0;
    this.startedAt = Date.now();

    this.tickTimer = setInterval(() => this.tick(), 50);
    this.snapTimer = setInterval(() => this.broadcastSnapshot(), 1000 / NET.snapshotHz);
    console.log(`[game:${this.roomId}] ada sunucusu hazır,`, this.vehicles.length, 'araç');
  }

  destroy() {
    clearInterval(this.tickTimer);
    clearInterval(this.snapTimer);
    for (const ws of this.clients) {
      try {
        ws.close();
      } catch {
        // yoksay
      }
    }
    this.clients.clear();
    this.players.clear();
  }

  freshMatch() {
    const now = Date.now();
    return {
      start: now,
      end: now + MATCH.duration * 1000,
      over: false,
      winner: null,
      reason: null,
      resetAt: 0,
    };
  }

  zoneDef(id) {
    return ZONES.find((z) => z.id === id);
  }

  vehicle(id) {
    return this.vehicles.find((v) => v.id === id) || null;
  }

  ownedNonHq(team) {
    return this.zones.filter((z) => z.owner === team && this.zoneDef(z.id).type !== 'hq').length;
  }

  teamCount(team) {
    let n = 0;
    for (const p of this.players.values()) if (p.team === team) n++;
    return n;
  }

  humanTeamCount(team) {
    let n = 0;
    for (const p of this.players.values()) if (!p.bot && p.team === team) n++;
    return n;
  }

  humanCount() {
    let n = 0;
    for (const p of this.players.values()) if (!p.bot) n++;
    return n;
  }

  isFullOfHumans() {
    return this.humanCount() >= MAX_TEAM * 2;
  }

  evictBotFromTeam(team) {
    for (const p of this.players.values()) {
      if (p.bot && (!team || p.team === team)) {
        const botTeam = p.team;
        this.removePlayer(p.id, false, true);
        redistributeBotRoles(this, team || botTeam);
        return true;
      }
    }
    return false;
  }

  // --- Bağlantı -----------------------------------------------------------

  addClient(ws) {
    ws.isAlive = true;
    ws.player = null;
    ws.lastChatAt = 0;
    this.clients.add(ws);
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('message', (raw) => this.onMessage(ws, raw));
    ws.on('close', () => {
      this.clients.delete(ws);
      if (ws.player) this.removePlayer(ws.player.id, true);
    });
    ws.on('error', () => {
      try {
        ws.close();
      } catch {
        // yoksay
      }
    });
    this.sendRaw(ws, { t: 'hello', serverNow: Date.now(), version: 1 });
  }

  sendRaw(ws, msg) {
    if (!ws || ws.readyState !== 1) return;
    try {
      ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
    } catch {
      // kapanmış soket
    }
  }

  sendSerialized(ws, raw) {
    if (!ws || ws.readyState !== 1) return;
    try {
      ws.send(raw);
    } catch {
      // kapanmış soket
    }
  }

  sendTo(player, msg) {
    if (!player || !player.ws) return;
    this.sendRaw(player.ws, msg);
  }

  broadcast(msg, exceptId = null) {
    const raw = JSON.stringify(msg);
    for (const ws of this.clients) {
      if (!ws.player || ws.player.id === exceptId) continue;
      if (ws.readyState !== 1) continue;
      try {
        ws.send(raw);
      } catch {
        // yoksay
      }
    }
  }

  onMessage(ws, raw) {
    const now = Date.now();
    if (!ws.rateWindowStart || now - ws.rateWindowStart > 1000) {
      ws.rateWindowStart = now;
      ws.rateCount = 0;
      ws.typeCounts = Object.create(null);
    }
    if (!ws.typeCounts || typeof ws.typeCounts !== 'object' || Array.isArray(ws.typeCounts)) {
      ws.typeCounts = Object.create(null);
    }
    // Boyut kontrolünden önce say: büyük çerçeveler de bütçeyi tüketmeli.
    if (++ws.rateCount > 90) return;
    if (raw.length > MAX_MSG) return;

    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg.t !== 'string') return;
    const limit = Object.hasOwn(TYPE_LIMITS, msg.t) ? TYPE_LIMITS[msg.t] : undefined;
    if (limit !== undefined) {
      const used = ws.typeCounts[msg.t] || 0;
      if (used >= limit) return;
      ws.typeCounts[msg.t] = used + 1;
    }

    if (msg.t === 'join') {
      this.onJoin(ws, msg);
      return;
    }
    if (msg.t === 'ping') {
      const t = typeof msg.time === 'number' && Number.isFinite(msg.time) ? msg.time : 0;
      this.sendRaw(ws, { t: 'pong', time: t, now: Date.now() });
      return;
    }
    const p = ws.player;
    if (!p) return;
    // Maç bitti ekranında yalnızca sohbet ve ayrılma işlenir.
    if (this.match.over && GAMEPLAY_TYPES.has(msg.t)) return;

    switch (msg.t) {
      case 'input':
        this.onInput(p, msg);
        break;
      case 'shoot':
        this.onShoot(p, msg);
        break;
      case 'reload':
        this.startReload(p);
        break;
      case 'switchWeapon':
      case 'weapon':
        this.onSwitchWeapon(p, msg);
        break;
      case 'redeploy':
        this.onRedeploy(p);
        break;
      case 'enter':
        this.onEnter(p, msg);
        break;
      case 'exit':
        this.onExit(p);
        break;
      case 'veh':
        this.onVehicleState(p, msg);
        break;
      case 'vehReset':
        this.onVehicleReset(p);
        break;
      case 'respawn':
        this.onRespawn(p, msg);
        break;
      case 'chat':
        this.onChat(ws, p, msg);
        break;
      case 'leave':
        this.removePlayer(p.id, true);
        try {
          ws.close();
        } catch {
          // yoksay
        }
        break;
      default:
        break;
    }
  }

  sanitizeName(name) {
    if (typeof name !== 'string') return '';
    const cleaned = name.replace(
      /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff<>"'&`]/g,
      '',
    ).trim();
    // 16 karakter sınırı vekil (surrogate) çiftini ortadan bölmesin.
    return Array.from(cleaned).slice(0, 16).join('');
  }

  onJoin(ws, msg) {
    if (ws.player) return;
    if (this.players.size >= MAX_PLAYERS) {
      if (!this.evictBotFromTeam(null) && this.players.size >= MAX_PLAYERS) {
        this.sendRaw(ws, { t: 'error', text: 'Bu ada odası dolu, sayfayı yenileyerek yeni odaya bağlan.' });
        return;
      }
    }
    let team = msg.team === 'blue' ? 'blue' : 'red';
    if (this.teamCount(team) >= MAX_TEAM) {
      this.evictBotFromTeam(team);
    }
    if (this.teamCount(team) >= MAX_TEAM) {
      const otherTeam = team === 'red' ? 'blue' : 'red';
      if (this.teamCount(otherTeam) >= MAX_TEAM) this.evictBotFromTeam(otherTeam);
      if (this.teamCount(otherTeam) < MAX_TEAM) {
        team = otherTeam;
      } else {
        this.sendRaw(ws, { t: 'error', text: 'Takım dolu, diğer takımı seç.' });
        return;
      }
    }
    const name = this.sanitizeName(msg.name) || 'Asker' + Math.floor(Math.random() * 900 + 100);
    const weapon = isPrimaryWeapon(msg.weapon) ? msg.weapon : 'pistol';
    const id = 'p' + this.nextPlayerNum++;
    const now = Date.now();
    const p = {
      id,
      name,
      team,
      bot: false,
      ws,
      weapon,
      primaryWeapon: weapon,
      hp: PLAYER.maxHealth,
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
      loadout: createLoadout(weapon),
      reloadingUntil: 0,
      lastShotAt: 0,
      lastRedeployAt: 0,
      spawnZoneId: null,
      kills: 0,
      deaths: 0,
      score: 0,
      captures: 0,
      streak: 0,
      spawnProtectUntil: 0,
      respawnAt: 0,
      joinedAt: now,
      lastInputAt: now,
      lastChatAt: 0,
      posHistory: [],
    };
    this.players.set(id, p);
    ws.player = p;
    this.spawnPlayer(p, weapon, true);
    this.ensureBots();

    this.sendTo(p, {
      t: 'welcome',
      id,
      serverNow: Date.now(),
      match: this.matchSnapshot(),
      zones: this.zonesSnapshot(),
      vehicles: this.vehiclesSnapshot(),
      players: this.playersSnapshot(),
      you: this.selfSnapshot(p),
      config: {
        respawn: MATCH.respawnTime,
        duration: MATCH.duration,
        hqCaptureMinZones: MATCH.hqCaptureMinZones,
      },
    });
    this.broadcast({ t: 'joined', player: this.playerSnapshot(p) }, id);
    this.broadcast({ t: 'notice', text: `${p.name}, ${TEAMS[team].name} tarafına katıldı.` }, id);
    console.log(`[game] ${p.name} (${team}) katıldı. Oyuncu: ${this.humanCount()} insan, ${this.players.size} toplam`);
  }

  // --- Doğma --------------------------------------------------------------

  isEnemyPlayerNear(team, x, z, radius = 22) {
    for (const other of this.players.values()) {
      if (!other.alive || other.team === team) continue;
      if (dist2d(x, z, other.x, other.z) < radius) return true;
    }
    return false;
  }

  isSpotValidForSpawn(team, x, z, minEnemyDist = 44) {
    if (Math.abs(x) > 700 || Math.abs(z) > 700) return null;
    const h = heightAt(x, z);
    if (h < 1.4 || h > 45) return null;
    if (slopeAt(x, z) > 0.45) return null;
    if (isBlocked(x, z, 1.2)) return null;
    if (this.isEnemyPlayerNear(team, x, z, minEnemyDist)) return null;
    for (const zs of this.zones) {
      if (zs.owner && zs.owner !== team) {
        const zd = this.zoneDef(zs.id);
        if (zd && dist2d(x, z, zd.x, zd.z) < zd.captureRadius + 16) return null;
      }
    }
    return h;
  }

  chooseSpawn(team, preferredZoneId = null) {
    const owned = this.zones.filter((z) => z.owner === team).map((z) => this.zoneDef(z.id));
    const fallback = this.zoneDef(team === 'red' ? 'red_hq' : 'blue_hq');

    const enemies = [];
    for (const other of this.players.values()) {
      if (other.alive && other.team !== team) enemies.push(other);
    }

    let base = null;
    if (preferredZoneId) {
      const prefState = this.zones.find((z) => z.id === preferredZoneId);
      if (prefState && prefState.owner === team) {
        base = this.zoneDef(preferredZoneId);
      } else {
        base = owned.find((z) => z.id === fallback.id) || owned[0] || fallback;
      }
    } else if (owned.length) {
      // Cepheye/düşmana en yakın dost üssü seç (boş arka HQ'ya atma).
      let bestBase = owned[0];
      let bestScore = Infinity;
      for (const z of owned) {
        let d = dist2d(z.x, z.z, 0, 0);
        if (enemies.length) {
          d = Infinity;
          for (const e of enemies) {
            const de = dist2d(z.x, z.z, e.x, e.z);
            if (de < d) d = de;
          }
        }
        if (d < bestScore) {
          bestScore = d;
          bestBase = z;
        }
      }
      base = bestBase;
    } else {
      base = fallback;
    }

    // Belirli bir bölge seçilmişse doğrudan o bölgenin güvenli çevresinde doğ.
    if (preferredZoneId) {
      let bestSpot = null;
      let bestMinEnemyDist = -1;
      for (let i = 0; i < 20; i++) {
        const candidate = spawnAround(base);
        let minEnemyDist = 9999;
        for (const other of enemies) {
          const d = dist2d(candidate.x, candidate.z, other.x, other.z);
          if (d < minEnemyDist) minEnemyDist = d;
        }
        if (minEnemyDist >= 22) return { ...candidate, zoneId: base.id };
        if (minEnemyDist > bestMinEnemyDist) {
          bestMinEnemyDist = minEnemyDist;
          bestSpot = candidate;
        }
      }
      return { ...(bestSpot || spawnAround(base)), zoneId: base.id };
    }

    // Cephe yakını taktik doğuş: çatışmalı/aktif cephe bölgelerine ve yoğun düşman mangalarına
    // 65–125m güvenli çatışma mesafesinde, kendi üssü yönünde konumlan.
    const hotBonus = { hill: 80, village: 65, farm: 60, harbor: 45 };
    let frontZone = null;
    let bestFrontScore = -Infinity;
    for (const zs of this.zones) {
      const zd = this.zoneDef(zs.id);
      if (!zd || zd.type === 'hq') continue;
      let score = hotBonus[zd.id] || 0;
      if (zs.contested) score += 260;
      else if (zs.progress > 0) score += 160 + zs.progress;
      if (zs.owner && zs.owner !== team) score += 45;
      if (score > bestFrontScore) {
        bestFrontScore = score;
        frontZone = zd;
      }
    }

    if (enemies.length) {
      // Yalnız bir sızmacının peşine takılmak yerine aktif cepheye en yakın düşman kümesini çapa al.
      let anchor = enemies[0];
      let bestAnchorScore = Infinity;
      for (const e of enemies) {
        let score = dist2d(base.x, base.z, e.x, e.z) * 0.55;
        if (frontZone) score += dist2d(frontZone.x, frontZone.z, e.x, e.z) * 0.75;
        let cluster = 0;
        for (const other of enemies) {
          if (other !== e && dist2d(e.x, e.z, other.x, other.z) < 75) cluster++;
        }
        score -= Math.min(cluster, 4) * 55;
        if (score < bestAnchorScore) {
          bestAnchorScore = score;
          anchor = e;
        }
      }
      const backAngle = Math.atan2(base.z - anchor.z, base.x - anchor.x);
      let fallbackSpot = null;
      for (let i = 0; i < 40; i++) {
        const spread = (Math.random() - 0.5) * 1.45;
        const dist = 68 + Math.random() * 58;
        const x = anchor.x + Math.cos(backAngle + spread) * dist;
        const z = anchor.z + Math.sin(backAngle + spread) * dist;
        const h = this.isSpotValidForSpawn(team, x, z, 62);
        if (h === null) continue;
        const spot = { x, y: h + 0.1, z, zoneId: base.id, faceX: anchor.x, faceZ: anchor.z };
        // Mümkünse doğrudan düşman görüş hattı dışındaki (siper arkası) noktayı seç.
        const hasLos = lineOfSight(x, h + 1.5, z, anchor.x, anchor.y + 1.5, anchor.z);
        if (!hasLos) return spot;
        if (!fallbackSpot) fallbackSpot = spot;
      }
      if (fallbackSpot) return fallbackSpot;
    } else {
      // Maç başlangıcı: HQ'dan merkez kaleye/cepheye (Gözetleme Tepesi / Çiftlik / Köy) doğru ileri konuşlanma.
      const pushX = frontZone ? frontZone.x * 0.55 : 0;
      const pushZ = frontZone ? frontZone.z * 0.55 : 0;
      const fromPush = Math.atan2(base.z - pushZ, base.x - pushX);
      for (let i = 0; i < 36; i++) {
        const spread = (Math.random() - 0.5) * 1.05;
        const dist = 105 + Math.random() * 95;
        const x = pushX + Math.cos(fromPush + spread) * dist;
        const z = pushZ + Math.sin(fromPush + spread) * dist;
        const h = this.isSpotValidForSpawn(team, x, z, 45);
        if (h !== null) {
          return { x, y: h + 0.1, z, zoneId: base.id, faceX: pushX, faceZ: pushZ };
        }
      }
    }

    for (let i = 0; i < 12; i++) {
      const candidate = spawnAround(base);
      if (!this.isEnemyPlayerNear(team, candidate.x, candidate.z, 18)) {
        return { ...candidate, zoneId: base.id };
      }
    }
    return { ...spawnAround(base), zoneId: base.id };
  }

  findVehicleSpot(x, z) {
    for (let i = 0; i < 20; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = 2.5 + Math.random() * 3;
      const px = x + Math.cos(a) * r;
      const pz = z + Math.sin(a) * r;
      const h = heightAt(px, pz);
      if (h < 1) continue;
      if (isBlocked(px, pz, 1.4)) continue;
      return { x: px, y: h + 0.15, z: pz };
    }
    return { x, y: heightAt(x, z) + 0.15, z };
  }

  cleanupPersonalScooter(p) {
    if (p.bot) return;
    for (let i = this.vehicles.length - 1; i >= 0; i--) {
      const v = this.vehicles[i];
      if (v.personal && v.ownerId === p.id && !v.driver && !v.passenger) {
        this.vehicles.splice(i, 1);
      }
    }
  }

  ensurePersonalScooter(p) {
    if (p.bot) return;
    let scooter = this.vehicles.find((v) => v.personal && v.ownerId === p.id);
    if (!scooter) {
      const spot = this.findVehicleSpot(p.x, p.z);
      scooter = {
        id: 'v' + this.nextVehicleId++,
        type: 'scooter',
        personal: true,
        ownerId: p.id,
        x: spot.x,
        y: spot.y,
        z: spot.z,
        ry: p.yaw + Math.PI / 2,
        rx: 0,
        rz: 0,
        speed: 0,
        driver: null,
        passenger: null,
        home: { x: spot.x, y: spot.y, z: spot.z, ry: p.yaw + Math.PI / 2 },
        lastUpdate: Date.now(),
        broadcastAt: 0,
      };
      this.vehicles.push(scooter);
    } else if (!scooter.driver && !scooter.passenger) {
      const spot = this.findVehicleSpot(p.x, p.z);
      scooter.x = spot.x;
      scooter.y = spot.y;
      scooter.z = spot.z;
      scooter.ry = p.yaw + Math.PI / 2;
      scooter.rx = 0;
      scooter.rz = 0;
      scooter.speed = 0;
      scooter.home = { x: spot.x, y: spot.y, z: spot.z, ry: scooter.ry };
    }
  }

  spawnPlayer(p, weaponId, initial = false, preferredZoneId = null) {
    const primaryId = isPrimaryWeapon(weaponId) ? weaponId : (isPrimaryWeapon(p.primaryWeapon) ? p.primaryWeapon : 'pistol');
    const weapon = weaponFor(primaryId);
    if (p.inVehicle) this.forceExitVehicle(p);
    const spawn = this.chooseSpawn(p.team, preferredZoneId);
    p.primaryWeapon = weapon.id;
    p.loadout = createLoadout(weapon.id);
    p.weapon = weapon.id;
    p.spawnZoneId = spawn.zoneId || null;
    p.hp = PLAYER.maxHealth;
    p.alive = true;
    p.ammo = weapon.magSize;
    p.reserve = weapon.reserve;
    p.reloadingUntil = 0;
    p.lastShotAt = 0;
    p.x = spawn.x;
    p.y = spawn.y;
    p.z = spawn.z;
    p.vx = 0;
    p.vy = 0;
    p.vz = 0;
    p.airVy = 0;
    const faceX = typeof spawn.faceX === 'number' ? spawn.faceX : 0;
    const faceZ = typeof spawn.faceZ === 'number' ? spawn.faceZ : 0;
    p.yaw = Math.atan2(-(faceX - spawn.x), -(faceZ - spawn.z));
    p.pitch = 0;
    p.aim = false;
    p.aimSince = 0;
    p.aimSettled = false;
    p.moving = false;
    p.sprint = false;
    p.crouch = false;
    p.swim = false;
    p.spawnProtectUntil = Date.now() + PLAYER.spawnProtect * 1000;
    p.respawnAt = 0;
    p.moveBudget = 2.0;
    p.lastInputAt = Date.now();
    this.resetPosHistory(p, p.lastInputAt);
    if (weapon.starterScooter) this.ensurePersonalScooter(p);
    else this.cleanupPersonalScooter(p);
    if (p.bot) {
      p.transport = null;
      p.driveStuckCount = 0;
      p.driveCheckAt = undefined;
      p.driveRefX = undefined;
      p.driveRefZ = undefined;
    }

    if (p.ws) {
      this.sendTo(p, {
        t: 'spawned',
        initial,
        zoneId: p.spawnZoneId,
        pos: { x: p.x, y: p.y, z: p.z },
        yaw: p.yaw,
        you: this.selfSnapshot(p),
        match: this.matchSnapshot(),
        vehicles: this.vehiclesSnapshot(),
      });
    }
  }

  respawnPlayer(p, weaponOverride, preferredZoneId = null) {
    if (p.alive) return;
    if (Date.now() < p.respawnAt - 150) return;
    const weapon = isPrimaryWeapon(weaponOverride) ? weaponOverride : (p.primaryWeapon || p.weapon);
    p.streak = 0;
    this.spawnPlayer(p, weapon, false, preferredZoneId);
    if (p.ws) this.broadcast({ t: 'respawn', player: this.playerSnapshot(p) });
  }

  onRespawn(p, msg) {
    if (p.alive || this.match.over) return;
    const prefZone = typeof msg.zone === 'string' ? msg.zone : (typeof msg.zoneId === 'string' ? msg.zoneId : null);
    this.respawnPlayer(p, msg.weapon, prefZone);
  }

  onRedeploy(p) {
    if (!p.alive || this.match.over) return;
    const now = Date.now();
    if (now - (p.lastRedeployAt || 0) < 3000) return;
    p.lastRedeployAt = now;
    this.killPlayer(p, null, null, false, true);
  }

  onSwitchWeapon(p, msg) {
    if (!p.alive) return;
    const targetId = typeof msg.weapon === 'string' ? msg.weapon : null;
    if (!targetId || !WEAPONS[targetId] || targetId === p.weapon) return;
    const primary = p.primaryWeapon || 'pistol';
    // Oyuncu yalnızca doğarken seçtiği ana silahı veya varsayılan uzun bıçağı kullanabilir
    if (targetId !== primary && targetId !== 'knife') return;
    if (!p.loadout) p.loadout = createLoadout(primary);
    // Mevcut silahın mermisini kaydet
    if (!WEAPONS[p.weapon].melee) {
      p.loadout[p.weapon] = { ammo: p.ammo, reserve: p.reserve };
    }
    // Şarjör değiştirmeyi iptal et ve yeni silaha geç
    p.reloadingUntil = 0;
    p.weapon = targetId;
    const slot = p.loadout[targetId] || { ammo: WEAPONS[targetId].magSize, reserve: WEAPONS[targetId].reserve };
    p.ammo = slot.ammo;
    p.reserve = slot.reserve;
    const minCooldown = Date.now() - (60 / WEAPONS[targetId].rpm) * 1000 + 160;
    if (p.lastShotAt < minCooldown) p.lastShotAt = minCooldown;
    if (p.ws) {
      this.sendTo(p, {
        t: 'weaponSwitched',
        weapon: p.weapon,
        primaryWeapon: primary,
        ammo: p.ammo,
        reserve: p.reserve,
        slots: p.loadout,
      });
    }
  }

  // --- Hareket ------------------------------------------------------------

  onInput(p, msg) {
    if (!p.alive) return;
    const now = Date.now();
    p.yaw = normalizeAngle(num(msg.yaw, p.yaw));
    p.pitch = clamp(num(msg.pitch, p.pitch), -1.52, 1.52);
    const wasAim = p.aim;
    p.aim = !!msg.aim;
    if (p.aim) {
      if (!wasAim || !p.aimSince) p.aimSince = now;
    } else {
      p.aimSince = 0;
    }
    p.crouch = !!msg.crouch;
    p.sprint = !!msg.sprint && !p.crouch;
    if (p.inVehicle) {
      p.moving = false;
      p.sprint = false;
      p.vx = 0;
      p.vz = 0;
      p.airVy = 0;
      return;
    }

    // Gerçek geçen süreye göre biriken hareket bütçesi: sabit tolerans ve
    // 16 ms tabanı yüksek frekanslı paketlerle saniyede yüzlerce metreye
    // çıkıyordu; bütçe tüketimi paket sıklığından bağımsız olarak hızı sınırlar.
    const dt = clamp((now - (p.lastInputAt || now)) / 1000, 0, 0.3);
    p.lastInputAt = now;
    const prevX = p.x;
    const prevZ = p.z;
    const nx = num(msg.x, p.x);
    const ny = num(msg.y, p.y);
    const nz = num(msg.z, p.z);
    const d = Math.hypot(nx - prevX, nz - prevZ);
    const speedMult = p.weapon === 'knife' ? KNIFE_SPEED_MULT : 1;
    const maxSpeed = (p.crouch ? PLAYER.crouchSpeed : p.sprint ? PLAYER.sprintSpeed : PLAYER.walkSpeed) * speedMult;
    p.moveBudget = Math.min(3.0, (p.moveBudget ?? 2.0) + maxSpeed * 1.25 * dt);
    if (d > p.moveBudget || Math.abs(nx) > 800 || Math.abs(nz) > 800) {
      this.sendTo(p, { t: 'correct', x: r2(p.x), y: r2(p.y), z: r2(p.z) });
      return;
    }
    p.moveBudget -= d;
    const col = sweepMove(prevX, prevZ, nx, nz, PLAYER.radius);
    p.x = col.x;
    p.z = col.z;
    let ground = heightAt(p.x, p.z);
    const prevY = Number.isFinite(p.y) ? p.y : ground;
    const swimZone = ground < WORLD.waterLevel - 0.9;
    // Dik eğimde basamak üstü ışınlanma: istemciyle aynı kuralla hareketi geri al.
    if (!swimZone && ground > prevY + PLAYER.stepHeight + 0.05 && slopeAt(p.x, p.z) > 0.9) {
      p.x = prevX;
      p.z = prevZ;
      p.moveBudget = Math.min(3.0, p.moveBudget + d);
      ground = heightAt(p.x, p.z);
      p.vx = 0;
      p.vz = 0;
      p.moving = false;
      p.sprint = false;
      this.sendTo(p, { t: 'correct', x: r2(p.x), y: r2(p.y), z: r2(p.z) });
      return;
    }
    const maxFall = 45 * dt + 0.6;
    if (swimZone) {
      // Yüzme bölgesinde zemine göre +2.2 tavanı uygulanmaz; su yüzeyi tavan olur.
      p.airVy = 0;
      const yMin = Math.max(ground - 0.6, prevY - maxFall);
      const yMax = Math.max(yMin, Math.min(WORLD.waterLevel + 0.6, prevY + 13 * dt + 0.25));
      p.y = clamp(ny, yMin, yMax);
    } else {
      const safeDt = Math.max(dt, 0.001);
      const prevGround = heightAt(prevX, prevZ);
      const wasGrounded = prevY <= prevGround + 0.12;
      let airVy = Number.isFinite(p.airVy) ? p.airVy : 0;
      let yMax;
      if (wasGrounded) {
        const maxJumpRise = PLAYER.jumpSpeed * safeDt + 0.3;
        if (ny - prevY > 0.22 && ny - prevY <= maxJumpRise) {
          // Zıplama başlangıcı: dikey hız istemcinin tek paket sıçramasından türetilir.
          airVy = clamp((ny - prevY) / safeDt, 0, PLAYER.jumpSpeed);
          yMax = Math.max(ground, prevY) + Math.max(0, airVy) * safeDt + 0.15;
        } else {
          // Zemin üstünde tutunma: zeminden en fazla 0.15 m yukarıda durabilir.
          airVy = 0;
          yMax = ground + 0.15;
        }
      } else {
        // Havada yerçekimi: düşerken üst sınır da düşme hızıyla aşağı çekilir;
        // böylece oyuncu her pakette en az yerçekimi kadar aşağı zorlanır ve
        // havada asılı kalamaz (y = zemin + 2.2 istismarı engellenir).
        airVy = Math.max(airVy - PLAYER.gravity * dt, -60);
        yMax = prevY + airVy * safeDt + 0.15;
      }
      p.airVy = airVy;
      const yMin = Math.max(
        ground - 0.6,
        prevY + Math.min(0, airVy) * safeDt - 0.15,
        prevY - maxFall,
      );
      yMax = Math.max(yMin, yMax);
      p.y = clamp(ny, yMin, yMax);
    }
    p.swim = ground < WORLD.waterLevel - 0.9 && p.y < WORLD.waterLevel + 0.6;
    // Hareket/nişan durumu sunucuda gerçek yer değiştirmeden türetilir; istemci
    // "duruyorum" diyerek hareket saçılma cezasını atlatamaz.
    const safeDt = Math.max(dt, 0.001);
    const realSpeed = Math.hypot(p.x - prevX, p.z - prevZ) / safeDt;
    p.vx = clamp((p.x - prevX) / safeDt, -40, 40);
    p.vz = clamp((p.z - prevZ) / safeDt, -40, 40);
    p.vy = clamp((p.y - prevY) / safeDt, -60, 30);
    p.moving = realSpeed > 0.6;
    if (!p.moving) p.sprint = false;
  }

  eyePos(p) {
    if (p.inVehicle) {
      const v = this.vehicle(p.inVehicle);
      if (v) {
        const offset = v.type === 'scooter'
          ? -0.24
          : (p.seat === 0 ? 0.35 : p.seat === 1 ? 1.55 : -1.25);
        return {
          x: v.x + Math.sin(v.ry) * offset,
          y: v.y + 1.62,
          z: v.z + Math.cos(v.ry) * offset,
        };
      }
    }
    const h = p.crouch ? 1.12 : PLAYER.eyeHeight;
    return { x: p.x, y: p.y + h, z: p.z };
  }

  // --- Konum geçmişi (gecikme telafisi) -----------------------------------

  recordPosition(p, now = Date.now()) {
    if (!p.posHistory) p.posHistory = [];
    const hist = p.posHistory;
    const sample = {
      t: now,
      x: p.x,
      y: p.y,
      z: p.z,
      crouch: !!p.crouch,
      veh: !!p.inVehicle,
    };
    if (hist.length > 0 && hist[hist.length - 1].t === now) {
      hist[hist.length - 1] = sample;
    } else {
      hist.push(sample);
    }
    const cutoff = now - NET.historyMs;
    while (hist.length > 0 && hist[0].t < cutoff) hist.shift();
    if (hist.length > 32) hist.splice(0, hist.length - 32);
  }

  resetPosHistory(p, now = Date.now()) {
    p.posHistory = [];
    if (p.alive) this.recordPosition(p, now);
  }

  rewindTarget(target, rewindTime) {
    const cur = {
      x: target.x,
      y: target.y,
      z: target.z,
      crouch: !!target.crouch,
      veh: !!target.inVehicle,
    };
    const hist = target.posHistory;
    if (!Number.isFinite(rewindTime) || !hist || hist.length === 0) return cur;
    if (rewindTime <= hist[0].t) {
      const s = hist[0];
      return { x: s.x, y: s.y, z: s.z, crouch: s.crouch, veh: s.veh };
    }
    const last = hist[hist.length - 1];
    if (rewindTime >= last.t) {
      const curT = Math.max(last.t, Date.now());
      if (rewindTime >= curT || curT === last.t) return cur;
      if (last.veh !== cur.veh || Math.hypot(cur.x - last.x, cur.z - last.z) > 12) return cur;
      const f = clamp((rewindTime - last.t) / (curT - last.t), 0, 1);
      return {
        x: last.x + (cur.x - last.x) * f,
        y: last.y + (cur.y - last.y) * f,
        z: last.z + (cur.z - last.z) * f,
        crouch: f < 0.5 ? last.crouch : cur.crouch,
        veh: cur.veh,
      };
    }
    for (let i = hist.length - 1; i > 0; i--) {
      const a = hist[i - 1];
      const b = hist[i];
      if (rewindTime >= a.t && rewindTime <= b.t) {
        if (a.veh !== b.veh || Math.hypot(b.x - a.x, b.z - a.z) > 12) {
          return { x: b.x, y: b.y, z: b.z, crouch: b.crouch, veh: b.veh };
        }
        const span = b.t - a.t;
        const f = span > 0 ? clamp((rewindTime - a.t) / span, 0, 1) : 1;
        return {
          x: a.x + (b.x - a.x) * f,
          y: a.y + (b.y - a.y) * f,
          z: a.z + (b.z - a.z) * f,
          crouch: f < 0.5 ? a.crouch : b.crouch,
          veh: b.veh,
        };
      }
    }
    return cur;
  }

  // --- Silahlar -----------------------------------------------------------

  onShoot(p, msg) {
    if (!p.alive || p.reloadingUntil) return;
    if (p.inVehicle && p.seat === 0) {
      const v = this.vehicle(p.inVehicle);
      if (!v || v.type !== 'scooter') return;
    }
    const ground = heightAt(p.x, p.z);
    if (!p.inVehicle && ground < WORLD.waterLevel - 1 && p.y < WORLD.waterLevel + 0.5) return;
    const dir = normalize3(num(msg.dx, 0), num(msg.dy, 0), num(msg.dz, 1));
    const seed = sanitizeSeed(msg.seed);
    const now = Date.now();
    const maxLag = NET.maxLagCompMs;
    let rewindTime = now;
    if (typeof msg.viewTime === 'number' && Number.isFinite(msg.viewTime)) {
      rewindTime = clamp(msg.viewTime, now - maxLag, now);
    } else if (typeof msg.rtt === 'number' && Number.isFinite(msg.rtt)) {
      const rtt = clamp(msg.rtt, 0, 500);
      rewindTime = clamp(now - rtt * 0.5 - NET.interpDelayMs, now - maxLag, now);
    }
    this.fireWeapon(p, dir, { seed, rewindTime });
  }

  startReload(p) {
    const weapon = weaponFor(p.weapon);
    if (weapon.melee) return;
    const now = Date.now();
    if (!p.alive || p.reloadingUntil) return;
    if (p.ammo >= weapon.magSize || p.reserve <= 0) return;
    p.reloadingUntil = now + weapon.reloadTime * 1000;
    if (p.ws) {
      this.sendTo(p, { t: 'reloading', end: p.reloadingUntil, duration: weapon.reloadTime });
      this.broadcast({ t: 'reloadAnim', id: p.id, duration: weapon.reloadTime }, p.id);
    }
  }

  completeReload(p) {
    const weapon = weaponFor(p.weapon);
    const need = weapon.magSize - p.ammo;
    const take = Math.min(need, p.reserve);
    p.ammo += take;
    p.reserve -= take;
    if (p.loadout && p.loadout[p.weapon]) {
      p.loadout[p.weapon].ammo = p.ammo;
      p.loadout[p.weapon].reserve = p.reserve;
    }
    p.reloadingUntil = 0;
    if (p.ws) this.sendTo(p, { t: 'reloaded', ammo: p.ammo, reserve: p.reserve });
  }

  traceShot(origin, dir, range, shooter, rewindTime = null) {
    const weapon = weaponFor(shooter.weapon);
    const extraR = weapon.melee ? 0.36 : 0;
    let bestT = range;
    let bestPlayer = null;
    let bestPart = null;

    for (const target of this.players.values()) {
      if (!target.alive || target.id === shooter.id || target.team === shooter.team) continue;
      const pos = rewindTime !== null ? this.rewindTarget(target, rewindTime) : {
        x: target.x, y: target.y, z: target.z, crouch: !!target.crouch, veh: !!target.inVehicle,
      };
      if (Math.abs(pos.x - origin.x) > range + 3 || Math.abs(pos.z - origin.z) > range + 3) continue;
      const parts = playerHitParts(pos.y, pos.crouch, pos.veh, weapon.headMultiplier, weapon.limbMultiplier, extraR);
      for (const part of parts) {
        const t = raySphere(origin.x, origin.y, origin.z, dir.x, dir.y, dir.z, pos.x, part.y, pos.z, part.r, bestT);
        if (t !== null && t < bestT) {
          bestT = t;
          bestPlayer = target;
          bestPart = part;
        }
      }
    }

    let worldT = null;
    const tTerrain = terrainRay(origin.x, origin.y, origin.z, dir.x, dir.y, dir.z, bestT);
    if (tTerrain !== null) worldT = tTerrain;
    const tObs = rayObstacle(origin.x, origin.y, origin.z, dir.x, dir.y, dir.z, worldT ?? bestT);
    if (tObs !== null && (worldT === null || tObs < worldT)) worldT = tObs;

    if (bestPlayer && (worldT === null || bestT < worldT)) {
      return {
        t: bestT,
        player: bestPlayer,
        part: bestPart,
        point: { x: origin.x + dir.x * bestT, y: origin.y + dir.y * bestT, z: origin.z + dir.z * bestT },
        type: 'player',
      };
    }
    const t = worldT !== null ? worldT : range;
    return {
      t,
      player: null,
      part: null,
      point: { x: origin.x + dir.x * t, y: origin.y + dir.y * t, z: origin.z + dir.z * t },
      type: worldT !== null ? 'world' : 'air',
    };
  }

  fireWeapon(shooter, baseDir, opts = {}) {
    if (!shooter.alive || shooter.reloadingUntil) return false;
    const weapon = weaponFor(shooter.weapon);
    const now = Date.now();
    const interval = 60 / weapon.rpm;
    if (now - shooter.lastShotAt < interval * 1000 * 0.9) return false;
    if (!weapon.melee) {
      if (shooter.ammo <= 0) {
        this.startReload(shooter);
        return false;
      }
      shooter.ammo--;
      if (shooter.loadout && shooter.loadout[shooter.weapon]) {
        shooter.loadout[shooter.weapon].ammo = shooter.ammo;
      }
    }
    shooter.lastShotAt = now;
    shooter.spawnProtectUntil = 0;
    const origin = this.eyePos(shooter);
    const aimSettled = !!shooter.aim
      && (now - (shooter.aimSince || 0) >= PLAYER.aimSettle * 1000);
    shooter.aimSettled = aimSettled;
    const baseSpread = computeWeaponSpread(weapon, {
      aimSettled,
      moving: !!shooter.moving,
      sprint: !!shooter.sprint,
    });
    const seed = sanitizeSeed(opts.seed);
    const rewindTime = typeof opts.rewindTime === 'number' && Number.isFinite(opts.rewindTime) ? opts.rewindTime : null;
    const dirs = pelletDirs(baseDir, baseSpread, weapon.pellets, seed);
    const endpoints = [];
    const hits = new Map();
    let anyPlayerHit = false;
    let anyWorldHit = false;

    for (let i = 0; i < dirs.length; i++) {
      const dir = dirs[i];
      const hit = this.traceShot(origin, dir, weapon.range, shooter, rewindTime);
      endpoints.push([r2(hit.point.x), r2(hit.point.y), r2(hit.point.z)]);
      if (hit.type === 'world') anyWorldHit = true;
      if (hit.player) {
        anyPlayerHit = true;
        const falloff = damageAtRange(weapon, hit.t) / weapon.damage;
        const dmg = weapon.damage * falloff * (hit.part ? hit.part.mult : 1);
        const entry = hits.get(hit.player.id) || {
          player: hit.player, amount: 0, headDmg: 0, bodyDmg: 0, dir, pts: [], headPts: [],
        };
        entry.amount += dmg;
        const pt = [r2(hit.point.x), r2(hit.point.y), r2(hit.point.z)];
        if (hit.part && hit.part.name === 'head') {
          entry.headDmg += dmg;
          if (entry.headPts.length < 3) entry.headPts.push(pt);
        } else {
          entry.bodyDmg += dmg;
          if (entry.pts.length < 3) entry.pts.push(pt);
        }
        entry.dir = dir;
        hits.set(hit.player.id, entry);
      }
    }
    const hitType = anyPlayerHit ? 'player' : anyWorldHit ? 'world' : 'air';

    this.broadcast({
      t: 'shot',
      s: shooter.id,
      w: shooter.weapon,
      o: [r2(origin.x), r2(origin.y), r2(origin.z)],
      e: endpoints,
      hit: hitType,
      target: [...hits.keys()][0] || null,
    });

    let botHitLanded = false;
    for (const hit of hits.values()) {
      const target = hit.player;
      const isHead = hit.headDmg > 0 && hit.headDmg >= hit.bodyDmg;
      const wasProtected = !target.alive || Date.now() < target.spawnProtectUntil;
      const hpBefore = target.hp;
      const killed = this.applyDamage(target, hit.amount, shooter, weapon, isHead, hit.dir, origin);
      if (!wasProtected && (killed || target.hp < hpBefore)) botHitLanded = true;
      if (shooter.ws) {
        const pts = [...hit.headPts, ...hit.pts].slice(0, 3);
        this.sendTo(shooter, {
          t: 'hitmark',
          target: target.id,
          amount: Math.round(hit.amount),
          head: isHead,
          kill: killed,
          protected: wasProtected,
          pts,
        });
      }
    }
    if (shooter.bot && shooter.telemetry) {
      shooter.telemetry.shots++;
      if (botHitLanded) shooter.telemetry.hits++;
    }
    return true;
  }

  applyDamage(target, amount, attacker, weapon, headshot, dir, srcPos = null) {
    if (!target.alive) return false;
    if (Date.now() < target.spawnProtectUntil) return false;
    const dmg = Math.max(1, Math.round(amount));
    target.hp = Math.max(0, target.hp - dmg);
    if (target.ws) {
      const src = srcPos || (attacker ? this.eyePos(attacker) : null);
      this.sendTo(target, {
        t: 'damage',
        amount: dmg,
        hp: target.hp,
        from: attacker ? attacker.id : null,
        fromName: attacker ? attacker.name : null,
        src: src ? [r2(src.x), r2(src.y), r2(src.z)] : null,
        dir: dir ? [r2(dir.x), r2(dir.y), r2(dir.z)] : [0, 0, 0],
        weapon: weapon ? weapon.id : null,
      });
    }
    if (target.hp <= 0) {
      this.killPlayer(target, attacker, weapon, headshot);
      return true;
    }
    return false;
  }

  killPlayer(victim, killer, weapon, headshot, isRedeploy = false) {
    if (!victim.alive) return;
    const now = Date.now();
    if (victim.inVehicle) this.forceExitVehicle(victim);
    victim.alive = false;
    victim.hp = 0;
    if (victim.bot) {
      victim.transport = null;
      victim.driveStuckCount = 0;
      victim.driveCheckAt = undefined;
      victim.driveRefX = undefined;
      victim.driveRefZ = undefined;
    }
    if (!isRedeploy) victim.deaths++;
    victim.streak = 0;
    victim.respawnAt = now + MATCH.respawnTime * 1000;
    victim.reloadingUntil = 0;
    if (killer && killer.id !== victim.id) {
      killer.kills++;
      killer.streak++;
      killer.score += MATCH.killScore;
      if (killer.team && this.scores[killer.team] !== undefined && killer.team !== victim.team) {
        this.scores[killer.team] += MATCH.killScore;
      }
    }
    for (const other of this.players.values()) {
      if (other.bot && other.enemyId === victim.id) other.enemyId = null;
    }
    if (!isRedeploy) {
      this.broadcast({
        t: 'kill',
        killer: killer ? killer.id : null,
        killerName: killer ? killer.name : 'Ada',
        killerTeam: killer ? killer.team : null,
        victim: victim.id,
        victimName: victim.name,
        victimTeam: victim.team,
        weapon: weapon ? weapon.id : 'pistol',
        headshot: !!headshot,
        scores: { ...this.scores },
      });
    }
    if (victim.ws) {
      this.sendTo(victim, {
        t: 'dead',
        by: killer ? killer.id : null,
        byName: killer ? killer.name : null,
        weapon: weapon ? weapon.id : null,
        headshot: !!headshot,
        redeploy: !!isRedeploy,
        respawnAt: victim.respawnAt,
      });
    }
    if (this.scores.red >= MATCH.scoreLimit || this.scores.blue >= MATCH.scoreLimit) {
      const winner = this.scores.red === this.scores.blue ? null : this.scores.red > this.scores.blue ? 'red' : 'blue';
      this.endMatch(winner, 'score');
    }
  }

  // --- Araçlar ------------------------------------------------------------

  onEnter(p, msg) {
    if (!p.alive || p.inVehicle) return;
    const v = this.vehicle(msg.vid);
    if (!v) return;
    if (v.personal && v.ownerId !== p.id) return;
    if (v.driver === p.id || v.passenger === p.id || v.passenger2 === p.id) return;
    const maxDist = VEHICLES[v.type].enterRadius + 3.5;
    if (dist2d(p.x, p.z, v.x, v.z) > maxDist) return;

    let seat = -1;
    if (!v.driver) {
      seat = 0;
      v.driver = p.id;
    } else if (v.type === 'boat') {
      if (!v.passenger) {
        seat = 1;
        v.passenger = p.id;
      } else if (!v.passenger2) {
        seat = 2;
        v.passenger2 = p.id;
      }
    }
    if (seat < 0) return;

    p.inVehicle = v.id;
    p.seat = seat;
    p.crouch = false;
    p.aim = false;
    p.aimSince = 0;
    p.aimSettled = false;
    p.moving = false;
    p.sprint = false;
    p.vx = 0;
    p.vy = 0;
    p.vz = 0;
    p.airVy = 0;
    v.lastUpdate = Date.now();
    v.moveBudget = 3.0;
    this.syncOccupant(p);
    this.resetPosHistory(p, v.lastUpdate);
    this.sendTo(p, { t: 'entered', vehicle: this.vehicleSnapshot(v), seat });
    if (seat === 0) this.sendTo(p, { t: 'control', vid: v.id });
    this.broadcast({ t: 'vehEnter', vid: v.id, player: p.id, seat }, p.id);
  }

  findLandNear(x, z, maxR = 55) {
    for (let r = 5; r <= maxR; r += 5) {
      for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2;
        const px = x + Math.cos(a) * r;
        const pz = z + Math.sin(a) * r;
        const h = heightAt(px, pz);
        if (h > 0.8 && slopeAt(px, pz) < 0.6 && !isBlocked(px, pz, 0.8)) return { x: px, y: h + 0.1, z: pz };
      }
    }
    return null;
  }

  placePlayerBeside(p, v) {
    if (v.type === 'scooter') {
      const sideX = Math.cos(v.ry);
      const sideZ = -Math.sin(v.ry);
      for (const side of [1.4, -1.4, 2.2, -2.2]) {
        const x = v.x + sideX * side;
        const z = v.z + sideZ * side;
        const col = resolveObstacleCollisions(x, z, PLAYER.radius);
        // Engel içine itilen nokta kabul edilmez; başka yan veya güvenli konum denenir.
        if (Math.hypot(col.x - x, col.z - z) > 0.05) continue;
        const h = heightAt(col.x, col.z);
        if (h > 0.5 && !isBlocked(col.x, col.z, PLAYER.radius)) return { x: col.x, y: h + 0.1, z: col.z };
      }
      for (const [ox, oz] of [[1.2, 0], [-1.2, 0], [0, 1.2], [0, -1.2], [1.8, 1.8], [-1.8, -1.8]]) {
        const fallback = resolveObstacleCollisions(v.x + ox, v.z + oz, PLAYER.radius);
        const h = heightAt(fallback.x, fallback.z);
        if (h > 0.5 && !isBlocked(fallback.x, fallback.z, PLAYER.radius)) {
          return { x: fallback.x, y: h + 0.1, z: fallback.z };
        }
      }
      return { x: v.x, y: heightAt(v.x, v.z) + 0.1, z: v.z };
    }
    const land = this.findLandNear(v.x, v.z, 12);
    if (land) return land;
    return {
      x: v.x + Math.cos(v.ry) * 2.4,
      y: WORLD.waterLevel - 0.55,
      z: v.z - Math.sin(v.ry) * 2.4,
    };
  }

  releaseVehicleSeat(v, p) {
    if (!v) return;
    if (v.driver === p.id) {
      if (v.passenger) {
        v.driver = v.passenger;
        v.passenger = v.passenger2 || null;
        v.passenger2 = null;
        const nextDriver = this.players.get(v.driver);
        if (nextDriver) {
          nextDriver.seat = 0;
          this.syncOccupant(nextDriver);
          this.sendTo(nextDriver, { t: 'control', vid: v.id });
        }
        if (v.passenger) {
          const nextPass = this.players.get(v.passenger);
          if (nextPass) {
            nextPass.seat = 1;
            this.syncOccupant(nextPass);
          }
        }
      } else if (v.passenger2) {
        v.driver = v.passenger2;
        v.passenger2 = null;
        const nextDriver = this.players.get(v.driver);
        if (nextDriver) {
          nextDriver.seat = 0;
          this.syncOccupant(nextDriver);
          this.sendTo(nextDriver, { t: 'control', vid: v.id });
        }
      } else {
        v.driver = null;
      }
    } else if (v.passenger === p.id) {
      v.passenger = v.passenger2 || null;
      v.passenger2 = null;
      if (v.passenger) {
        const nextPass = this.players.get(v.passenger);
        if (nextPass) {
          nextPass.seat = 1;
          this.syncOccupant(nextPass);
        }
      }
    } else if (v.passenger2 === p.id) {
      v.passenger2 = null;
    }
  }

  onExit(p) {
    if (!p.inVehicle) return;
    const v = this.vehicle(p.inVehicle);
    if (!v) {
      p.inVehicle = null;
      p.seat = null;
      return;
    }
    this.releaseVehicleSeat(v, p);
    p.inVehicle = null;
    p.seat = null;
    const spot = this.placePlayerBeside(p, v);
    p.x = spot.x;
    p.y = spot.y;
    p.z = spot.z;
    p.swim = heightAt(p.x, p.z) < WORLD.waterLevel - 0.9 && p.y < WORLD.waterLevel + 0.6;
    p.vx = 0;
    p.vy = 0;
    p.vz = 0;
    p.airVy = 0;
    p.moveBudget = 1.5;
    p.lastInputAt = Date.now();
    this.resetPosHistory(p, p.lastInputAt);
    this.sendTo(p, { t: 'exited', pos: spot, vehicle: this.vehicleSnapshot(v) });
    this.broadcast({ t: 'vehExit', vid: v.id, player: p.id });
  }

  forceExitVehicle(p) {
    if (!p.inVehicle) return;
    const v = this.vehicle(p.inVehicle);
    if (v) this.releaseVehicleSeat(v, p);
    p.inVehicle = null;
    p.seat = null;
    this.broadcast({ t: 'vehExit', vid: v ? v.id : null, player: p.id });
  }

  syncOccupant(p) {
    const v = this.vehicle(p.inVehicle);
    if (!v) {
      p.inVehicle = null;
      p.seat = null;
      return;
    }
    const seat = seatPosition(v, p.seat);
    p.x = seat.x;
    p.z = seat.z;
    p.y = seat.y;
    p.crouch = false;
    p.moving = false;
    p.sprint = false;
    p.swim = false;
    p.vx = 0;
    p.vz = 0;
    p.airVy = 0;
  }

  onVehicleState(p, msg) {
    if (!p.inVehicle) return;
    const v = this.vehicle(p.inVehicle);
    if (!v || v.driver !== p.id) return;
    const now = Date.now();
    const dt = clamp((now - (v.lastUpdate || now)) / 1000, 0, 0.5);
    v.lastUpdate = now;
    const x = num(msg.x, v.x);
    const z = num(msg.z, v.z);
    if (Math.abs(x) > 780 || Math.abs(z) > 780) return;
    const maxSpeed = VEHICLES[v.type].boostSpeed || VEHICLES[v.type].maxSpeed;
    // Zamanla biriken mesafe bütçesi: paket sıklığından bağımsız olarak gerçek
    // araç hızının biraz üstünde kalır; yüksek tavan takılma/geri atmayı önler.
    v.moveBudget = Math.min(9.0, (v.moveBudget ?? 2.0) + maxSpeed * 1.3 * dt);
    const d = Math.hypot(x - v.x, z - v.z);
    if (d > v.moveBudget) {
      this.sendTo(p, { t: 'vehCorrect', vehicle: this.vehicleSnapshot(v) });
      return;
    }
    // Arazi kısıtı: scooter suya, tekne karaya taşınamaz.
    if (v.type === 'scooter') {
      if (heightAt(x, z) < 0.2) {
        this.sendTo(p, { t: 'vehCorrect', vehicle: this.vehicleSnapshot(v) });
        return;
      }
    } else if (terrainHeightAt(x, z) > 0.6) {
      this.sendTo(p, { t: 'vehCorrect', vehicle: this.vehicleSnapshot(v) });
      return;
    }
    const col = sweepMove(v.x, v.z, x, z, VEHICLES[v.type].radius * 0.7);
    let cx = col.x;
    let cz = col.z;
    if (v.type === 'boat') {
      const dockCol = resolveDockCollision(cx, cz, VEHICLES.boat.radius * 0.7);
      if (dockCol.hit) {
        cx = dockCol.x;
        cz = dockCol.z;
      }
    }
    v.moveBudget -= d;
    v.x = cx;
    v.z = cz;
    v.ry = normalizeAngle(num(msg.ry, v.ry));
    v.rx = clamp(num(msg.rx, 0), -0.6, 0.6);
    v.rz = clamp(num(msg.rz, 0), -0.6, 0.6);
    const maxAllowedSpeed = (VEHICLES[v.type].boostSpeed || VEHICLES[v.type].maxSpeed) + 2;
    v.speed = clamp(num(msg.speed, 0), -12, maxAllowedSpeed);
    if (v.type === 'boat') {
      const seabed = terrainHeightAt(v.x, v.z);
      v.y = seabed > 0.2 ? seabed + 0.25 : WORLD.waterLevel + 0.28;
    } else {
      const ground = heightAt(v.x, v.z);
      v.y = Math.max(WORLD.waterLevel + 0.3, ground + 0.35);
    }
    for (const id of [v.driver, v.passenger, v.passenger2]) {
      if (!id) continue;
      const occ = this.players.get(id);
      if (occ && occ.inVehicle === v.id) this.syncOccupant(occ);
    }
    // Sürücü dışındaki istemcilere yumuşak takip için ara durum gönder.
    if (now - (v.broadcastAt || 0) > 80) {
      v.broadcastAt = now;
      this.broadcast({ t: 'vehState', vehicle: this.vehicleSnapshot(v) }, p.id);
    }
  }

  onVehicleReset(p) {
    if (!p.inVehicle) return;
    const v = this.vehicle(p.inVehicle);
    if (!v || v.driver !== p.id) return;
    const now = Date.now();
    // Sıfırlama spam'i ile ışınlanma ve yayın fırtınasını önle.
    if (now - (v.lastResetAt || 0) < 4000) return;
    v.lastResetAt = now;
    if (v.type === 'boat') {
      // Tekneyi yakın su noktasına düzelt (tüm haritayı ışınlamadan).
      let found = false;
      for (let r = 3; r <= 24 && !found; r += 3) {
        for (let i = 0; i < 12; i++) {
          const a = (i / 12) * Math.PI * 2;
          const px = clamp(v.x + Math.cos(a) * r, -760, 760);
          const pz = clamp(v.z + Math.sin(a) * r, -760, 760);
          if (terrainHeightAt(px, pz) < -0.4) {
            v.x = px;
            v.z = pz;
            v.y = WORLD.waterLevel + 0.28;
            found = true;
            break;
          }
        }
      }
      if (!found) v.y = Math.max(WORLD.waterLevel + 0.28, terrainHeightAt(v.x, v.z) + 0.25);
    } else {
      const spot = this.findVehicleSpot(v.x, v.z);
      v.x = spot.x;
      v.y = spot.y;
      v.z = spot.z;
    }
    v.rx = 0;
    v.rz = 0;
    v.speed = 0;
    v.moveBudget = 2.0;
    v.lastUpdate = now;
    for (const id of [v.driver, v.passenger, v.passenger2]) {
      const occ = this.players.get(id);
      if (occ) this.syncOccupant(occ);
    }
    const snap = this.vehicleSnapshot(v);
    this.sendTo(p, { t: 'vehCorrect', vehicle: snap, reset: true });
    if (now - (v.broadcastAt || 0) > 80) {
      v.broadcastAt = now;
      this.broadcast({ t: 'vehState', vehicle: snap }, p.id);
    }
  }

  // --- Bölgeler -----------------------------------------------------------

  updateZones(dt, now) {
    for (const zs of this.zones) {
      const def = this.zoneDef(zs.id);
      let red = 0;
      let blue = 0;
      let redNear = false;
      let blueNear = false;
      for (const p of this.players.values()) {
        if (!p.alive) continue;
        const d = dist2d(p.x, p.z, def.x, def.z);
        if (d <= def.captureRadius + 28) {
          if (p.team === 'red') redNear = true;
          else blueNear = true;
        }
        if (p.inVehicle) continue;
        if (d <= def.captureRadius) {
          if (p.team === 'red') red++;
          else blue++;
        }
      }
      zs.counts.red = red;
      zs.counts.blue = blue;
      zs.enemyNear = { red: blueNear, blue: redNear };
      zs.contested = red > 0 && blue > 0;
      if (zs.contested) continue;

      const attacker = red > 0 && blue === 0 ? 'red' : blue > 0 && red === 0 ? 'blue' : null;
      const count = attacker === 'red' ? red : blue;

      if (attacker && zs.owner === attacker) {
        if (zs.progress > 0) {
          const before = zs.progress;
          zs.progress = Math.max(0, zs.progress - 18 * dt);
          this.scaleZoneContribution(zs, before);
          if (zs.progress === 0) zs.capturingTeam = null;
        }
        continue;
      }

      if (attacker && zs.owner !== attacker) {
        const isEnemyHq = def.type === 'hq' && def.team !== attacker;
        if (isEnemyHq && this.ownedNonHq(attacker) < MATCH.hqCaptureMinZones) {
          if (zs.progress > 0) {
            const before = zs.progress;
            zs.progress = Math.max(0, zs.progress - 9 * dt);
            this.scaleZoneContribution(zs, before);
            if (zs.progress === 0) zs.capturingTeam = null;
          }
          if (now - zs.lastNotice > 6000) {
            zs.lastNotice = now;
            for (const p of this.players.values()) {
              if (p.alive && p.team === attacker && dist2d(p.x, p.z, def.x, def.z) < def.captureRadius + 8) {
                this.sendTo(p, {
                  t: 'notice',
                  text: `Komuta üssünü almak için önce ${MATCH.hqCaptureMinZones} bölgeyi kontrol et.`,
                  warn: true,
                });
              }
            }
          }
          continue;
        }
        // Düşman sahipli bölge, tarafsızdan yavaş geri alınır; savunma avantajı.
        const rate = isEnemyHq ? 11 : zs.owner ? 12 : 16;
        const step = rate * Math.min(3, count) * dt;
        if (zs.capturingTeam && zs.capturingTeam !== attacker && zs.progress > 0) {
          const before = zs.progress;
          zs.progress = Math.max(0, zs.progress - step);
          this.scaleZoneContribution(zs, before);
          if (zs.progress === 0) zs.capturingTeam = attacker;
          continue;
        }
        zs.capturingTeam = attacker;
        const before = zs.progress;
        zs.progress = Math.min(100, zs.progress + step);
        const gain = zs.progress - before;
        if (gain > 0) {
          for (const p of this.players.values()) {
            if (p.team !== attacker || !p.alive || p.inVehicle) continue;
            if (dist2d(p.x, p.z, def.x, def.z) >= def.captureRadius) continue;
            zs.contribution[p.id] = Math.min(100, (zs.contribution[p.id] || 0) + gain);
          }
        }
        if (zs.progress >= 100) {
          zs.owner = attacker;
          zs.progress = 0;
          zs.capturingTeam = null;
          // Komuta üssü maçı bitirmez; büyük bonus verir ve el değiştirir.
          this.scores[attacker] += isEnemyHq ? MATCH.hqCaptureScore : MATCH.captureScore;
          // Puan, bölge ilerlemesine katkı oranına göre verilir; ölüm katkıyı silmez.
          for (const [id, amount] of Object.entries(zs.contribution)) {
            const p = this.players.get(id);
            if (!p || p.team !== attacker) continue;
            const points = Math.round(MATCH.capturePlayerScore * Math.min(1, amount / 100));
            if (points <= 0) continue;
            p.score += points;
            if (amount >= 20) p.captures++;
            if (p.ws) {
              this.sendTo(p, { t: 'capBonus', zone: zs.id, name: def.name, points });
            }
          }
          zs.contribution = {};
          this.broadcast({
            t: 'zone',
            id: zs.id,
            owner: attacker,
            name: def.name,
            by: attacker,
            hq: isEnemyHq,
            scores: { ...this.scores },
          });
        }
      } else if (!attacker) {
        const before = zs.progress;
        zs.progress = Math.max(0, zs.progress - 9 * dt);
        this.scaleZoneContribution(zs, before);
        if (zs.progress === 0) zs.capturingTeam = null;
      }
    }
  }

  scaleZoneContribution(zs, before) {
    if (before <= 0) return;
    const ratio = Math.max(0, zs.progress) / before;
    for (const id of Object.keys(zs.contribution)) {
      const amount = zs.contribution[id] * ratio;
      if (amount < 1) delete zs.contribution[id];
      else zs.contribution[id] = amount;
    }
  }

  // --- Maç ----------------------------------------------------------------

  matchSnapshot() {
    const now = Date.now();
    return {
      timeLeft: Math.max(0, (this.match.end - now) / 1000),
      over: this.match.over,
      winner: this.match.winner,
      reason: this.match.reason,
      resetIn: this.match.over ? Math.max(0, (this.match.resetAt - now) / 1000) : 0,
      scores: { ...this.scores },
      duration: MATCH.duration,
    };
  }

  endMatch(winner, reason) {
    if (this.match.over) return;
    this.match.over = true;
    this.match.winner = winner;
    this.match.reason = reason;
    this.match.resetAt = Date.now() + MATCH.restartDelay * 1000;
    const stats = [...this.players.values()]
      .sort((a, b) => b.score - a.score || b.kills - a.kills)
      .slice(0, 6)
      .map((p) => ({ name: p.name, team: p.team, kills: p.kills, deaths: p.deaths, captures: p.captures, score: p.score }));
    this.broadcast({
      t: 'matchEnd',
      winner,
      reason,
      scores: { ...this.scores },
      stats,
      resetIn: MATCH.restartDelay,
    });
    console.log('[game] maç bitti:', winner || 'berabere', reason, this.scores);
  }

  resetMatch() {
    const now = Date.now();
    this.match = this.freshMatch();
    this.scores = { red: 0, blue: 0 };
    for (const zs of this.zones) {
      const def = this.zoneDef(zs.id);
      zs.owner = def.team;
      zs.capturingTeam = null;
      zs.progress = 0;
      zs.contested = false;
      zs.counts = { red: 0, blue: 0 };
      zs.enemyNear = { red: false, blue: false };
      zs.lastNotice = 0;
      zs.contribution = {};
    }
    for (const v of this.vehicles) {
      v.driver = null;
      v.passenger = null;
      v.passenger2 = null;
      v.x = v.home.x;
      v.y = v.home.y;
      v.z = v.home.z;
      v.ry = v.home.ry;
      v.rx = 0;
      v.rz = 0;
      v.speed = 0;
      v.moveBudget = 2.0;
      v.lastResetAt = 0;
      v.broadcastAt = 0;
      v.lastUpdate = now;
    }
    for (const p of this.players.values()) {
      p.inVehicle = null;
      p.seat = null;
      p.alive = false;
      p.kills = 0;
      p.deaths = 0;
      p.score = 0;
      p.captures = 0;
      p.streak = 0;
      p.respawnAt = 0;
      p.airVy = 0;
      p.aimSince = 0;
      p.aimSettled = false;
      if (p.bot) resetBot(p);
      this.spawnPlayer(p, p.bot ? (p.roleWeapon || p.weapon) : p.weapon);
    }
    this.broadcast({
      t: 'matchReset',
      match: this.matchSnapshot(),
      zones: this.zonesSnapshot(),
      vehicles: this.vehiclesSnapshot(),
      players: this.playersSnapshot(),
      serverNow: Date.now(),
    });
    console.log('[game] yeni maç başladı');
  }

  // --- Botlar -------------------------------------------------------------

  ensureBots() {
    for (const team of ['red', 'blue']) {
      let evicted = false;
      let members = [...this.players.values()].filter((p) => p.team === team);
      while (members.length > TARGET_TEAM) {
        const bot = members.find((p) => p.bot);
        if (!bot) break;
        this.removePlayer(bot.id, false, true);
        evicted = true;
        members = [...this.players.values()].filter((p) => p.team === team);
      }
      if (evicted) redistributeBotRoles(this, team);
      let need = TARGET_TEAM - members.length;
      while (need > 0 && this.players.size < MAX_PLAYERS) {
        this.addBot(team);
        need--;
      }
    }
  }

  addBot(team) {
    if (this.players.size >= MAX_PLAYERS) return;
    const bot = createBotPlayer(this, team);
    this.players.set(bot.id, bot);
    this.spawnPlayer(bot, bot.weapon);
    this.broadcast({ t: 'joined', player: this.playerSnapshot(bot) });
  }

  removePlayer(id, disconnect = false, skipEnsureBots = false) {
    const p = this.players.get(id);
    if (!p) return;
    if (p.inVehicle) this.forceExitVehicle(p);
    this.players.delete(id);
    for (const other of this.players.values()) {
      if (other.bot && other.enemyId === id) other.enemyId = null;
    }
    for (let i = this.vehicles.length - 1; i >= 0; i--) {
      const v = this.vehicles[i];
      if (v.personal && v.ownerId === id) {
        for (const occId of [v.driver, v.passenger]) {
          if (!occId) continue;
          const occ = this.players.get(occId);
          if (occ) this.onExit(occ);
        }
        this.vehicles.splice(i, 1);
      }
    }
    if (p.ws) p.ws.player = null;
    this.broadcast({ t: 'left', id, name: p.name });
    if (!disconnect) console.log('[game] bot ayrıldı:', p.name);
    if (!skipEnsureBots) this.ensureBots();
  }

  // --- Ana döngü ----------------------------------------------------------

  tick() {
    const now = Date.now();
    const dt = Math.min(0.25, (now - this.lastTick) / 1000);
    this.lastTick = now;

    // Odada hiç insan oyuncu yoksa bot/bölge simülasyonunu duraklat (boşta CPU yakma).
    if (this.humanCount() === 0) return;

    if (!this.match.over && now >= this.match.end) {
      const winner = this.scores.red === this.scores.blue ? null : this.scores.red > this.scores.blue ? 'red' : 'blue';
      this.endMatch(winner, 'time');
    }
    if (this.match.over && now >= this.match.resetAt) {
      this.resetMatch();
    }

    for (const p of this.players.values()) {
      if (p.reloadingUntil && now >= p.reloadingUntil) this.completeReload(p);
      if (p.spawnProtectUntil && now > p.spawnProtectUntil) p.spawnProtectUntil = 0;
      if (!p.alive) {
        if (!this.match.over) {
          if (p.bot && now >= p.respawnAt) this.respawnPlayer(p, p.roleWeapon || p.weapon);
          else if (!p.bot && p.respawnAt && now > p.respawnAt + 20000) this.respawnPlayer(p);
        }
        continue;
      }
      if (p.bot) {
        if (!this.match.over) botTick(this, p, now, dt);
      } else if (p.inVehicle) {
        this.syncOccupant(p);
      } else if (now - p.lastInputAt > 2500) {
        p.moving = false;
        p.sprint = false;
      }
      this.recordPosition(p, now);
    }

    this.zoneAcc += dt;
    if (this.zoneAcc >= 0.1) {
      if (!this.match.over) this.updateZones(this.zoneAcc, now);
      this.zoneAcc = 0;
    }

    this.scoreAcc += dt;
    if (this.scoreAcc >= 1) {
      this.scoreAcc = 0;
      if (!this.match.over) {
        for (const zs of this.zones) {
          const def = this.zoneDef(zs.id);
          if (def.type === 'hq') continue;
          if (zs.owner) this.scores[zs.owner] += MATCH.holdScorePerSecond;
        }
        if (this.scores.red >= MATCH.scoreLimit || this.scores.blue >= MATCH.scoreLimit) {
          const winner = this.scores.red === this.scores.blue ? null : this.scores.red > this.scores.blue ? 'red' : 'blue';
          this.endMatch(winner, 'score');
        }
      }
    }
  }

  // --- Snapshot -----------------------------------------------------------

  playerSnapshot(p) {
    return {
      id: p.id,
      name: p.name,
      team: p.team,
      weapon: p.weapon,
      x: r2(p.x),
      y: r2(p.y),
      z: r2(p.z),
      vx: r2(p.vx),
      vz: r2(p.vz),
      yaw: r2(p.yaw),
      pitch: r2(p.pitch),
      hp: Math.round(p.hp),
      alive: p.alive,
      crouch: !!p.crouch,
      aim: !!p.aim,
      move: !!p.moving,
      sprint: !!p.sprint,
      swim: !!p.swim,
      veh: p.inVehicle,
      seat: p.seat,
      bot: !!p.bot,
      kills: p.kills,
      deaths: p.deaths,
      score: p.score,
      captures: p.captures || 0,
      protect: p.spawnProtectUntil > Date.now(),
    };
  }

  playersSnapshot() {
    return [...this.players.values()].map((p) => this.playerSnapshot(p));
  }

  vehicleSnapshot(v) {
    const driver = v.driver ? this.players.get(v.driver) : null;
    return {
      id: v.id,
      type: v.type,
      x: r2(v.x),
      y: r2(v.y),
      z: r2(v.z),
      ry: r2(v.ry),
      rx: r2(v.rx),
      rz: r2(v.rz),
      speed: r2(v.speed),
      driver: v.driver,
      team: driver ? driver.team : null,
      passenger: v.passenger,
      passenger2: v.passenger2 || null,
      personal: !!v.personal,
      ownerId: v.ownerId || null,
    };
  }

  vehiclesSnapshot() {
    return this.vehicles.map((v) => this.vehicleSnapshot(v));
  }

  zonesSnapshot() {
    return this.zones.map((zs) => {
      const def = this.zoneDef(zs.id);
      return {
        id: zs.id,
        owner: zs.owner,
        capturingTeam: zs.capturingTeam || null,
        progress: Math.round(zs.progress * 10) / 10,
        contested: zs.contested,
        red: zs.counts.red,
        blue: zs.counts.blue,
        enemyNear: zs.enemyNear || { red: false, blue: false },
        x: def.x,
        z: def.z,
        radius: def.captureRadius,
        name: def.name,
        type: def.type,
      };
    });
  }

  selfSnapshot(p) {
    return {
      id: p.id,
      hp: Math.round(p.hp),
      ammo: p.ammo,
      reserve: p.reserve,
      weapon: p.weapon,
      primaryWeapon: p.primaryWeapon || p.weapon,
      slots: p.loadout || null,
      spawnZoneId: p.spawnZoneId || null,
      alive: p.alive,
      reloading: p.reloadingUntil > Date.now(),
      reloadEnd: p.reloadingUntil,
      inVeh: p.inVehicle,
      seat: p.seat,
      kills: p.kills,
      deaths: p.deaths,
      score: p.score,
      streak: p.streak,
      respawnAt: p.respawnAt,
      protect: p.spawnProtectUntil > Date.now(),
      swim: !!p.swim,
    };
  }

  broadcastSnapshot() {
    // Büyük gövde (oyuncular/araçlar/bölgeler) bir kez serileştirilir; kişiye
    // özel `you` alanı yalnızca küçük bir ek olarak sonradan eklenir.
    const base = {
      t: 'snap',
      now: Date.now(),
      match: this.matchSnapshot(),
      players: this.playersSnapshot(),
      vehicles: this.vehiclesSnapshot(),
      zones: this.zonesSnapshot(),
    };
    const baseJson = JSON.stringify(base);
    const body = baseJson.slice(0, -1);
    for (const ws of this.clients) {
      if (!ws.player || ws.readyState !== 1) continue;
      const raw = body + ',"you":' + JSON.stringify(this.selfSnapshot(ws.player)) + '}';
      this.sendSerialized(ws, raw);
    }
  }

  onChat(ws, p, msg) {
    const now = Date.now();
    if (now - (p.lastChatAt || 0) < 800) return;
    p.lastChatAt = now;
    let text = typeof msg.text === 'string' ? msg.text.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 120) : '';
    if (!text) return;
    const scope = msg.scope === 'team' ? 'team' : 'all';
    const payload = { t: 'chat', from: p.name, team: p.team, text, scope };
    if (scope === 'team') {
      const raw = JSON.stringify(payload);
      for (const client of this.clients) {
        if (!client.player || client.player.team !== p.team || client.readyState !== 1) continue;
        try {
          client.send(raw);
        } catch {
          // yoksay
        }
      }
      return;
    }
    this.broadcast(payload);
  }

  status() {
    return {
      online: this.humanCount(),
      bots: this.players.size - this.humanCount(),
      total: this.players.size,
      teams: {
        red: [...this.players.values()].filter((p) => p.team === 'red').length,
        blue: [...this.players.values()].filter((p) => p.team === 'blue').length,
      },
      match: this.matchSnapshot(),
      botTelemetry: this.botTelemetrySummary(),
      uptime: Math.round((Date.now() - this.startedAt) / 1000),
    };
  }

  // Bot telemetrisi: rol/takım bazında isabet, mesafe, geri çekilme ve taşıt kullanımı.
  botTelemetrySummary() {
    const empty = () => ({
      bots: 0, kills: 0, deaths: 0, captures: 0, shots: 0, hits: 0, accuracy: 0,
      distance: 0, reloads: 0, retreats: 0, vehicleRides: 0, objectiveSwitches: 0,
    });
    const byTeam = { red: empty(), blue: empty() };
    const byRole = {};
    for (const p of this.players.values()) {
      if (!p.bot) continue;
      const tr = p.telemetry || {};
      const role = p.roleWeapon || p.weapon;
      const bucket = byRole[role] || (byRole[role] = empty());
      for (const b of [byTeam[p.team] || byTeam.red, bucket]) {
        b.bots++;
        b.kills += p.kills || 0;
        b.deaths += p.deaths || 0;
        b.captures += p.captures || 0;
        b.shots += tr.shots || 0;
        b.hits += tr.hits || 0;
        b.distance += tr.distance || 0;
        b.reloads += tr.reloads || 0;
        b.retreats += tr.retreats || 0;
        b.vehicleRides += tr.vehicleRides || 0;
        b.objectiveSwitches += tr.objectiveSwitches || 0;
      }
    }
    for (const b of [...Object.values(byTeam), ...Object.values(byRole)]) {
      b.accuracy = b.shots > 0 ? Math.round((b.hits / b.shots) * 1000) / 1000 : 0;
      b.distance = Math.round(b.distance);
    }
    return { byTeam, byRole };
  }
}
