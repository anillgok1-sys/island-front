// Canlı oynatma (playtest) istemcisi: gerçek WebSocket protokolüyle bağlanır,
// tarayıcıdaki yerel fiziğin küçük bir benzerini çalıştırır ve otopilotla oynar.
import fs from 'node:fs';
import WebSocket from 'ws';
import { heightAt, resolveObstacleCollisions, lineOfSight } from '../../shared/map.js';
import { PLAYER, VEHICLES, WORLD } from '../../shared/config.js';
import { weaponFor } from '../../shared/weapons.js';

const TICK_MS = 50;

function angleDelta(a, b) {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function norm2(x, z) {
  const l = Math.hypot(x, z) || 1;
  return { x: x / l, z: z / l };
}

export class PlaytestClient {
  constructor({
    name = 'Ajan',
    team = 'red',
    weapon = 'pistol',
    url = 'ws://127.0.0.1:3000/ws?room=ADA-01',
    verbose = true,
    logPath = null,
  } = {}) {
    this.name = name;
    this.team = team;
    this.weapon = weapon;
    this.url = url;
    this.verbose = verbose;
    this.logPath = logPath;
    this.ws = null;
    this.id = null;
    this.joined = false;
    this.handlers = new Map();
    this.players = new Map();
    this.vehicles = new Map();
    this.zones = [];
    this.match = null;
    this.you = null;
    this.pos = { x: 0, y: 0, z: 0 };
    this.velocity = { x: 0, y: 0, z: 0 };
    this.yaw = 0;
    this.pitch = 0;
    this.alive = false;
    this.inVehicle = null;
    this.seat = null;
    this.moving = false;
    this.sprinting = false;
    this.crouching = false;
    this.aiming = false;
    this.pendingFireAt = 0;
    this.lastFireAt = 0;
    this.lastShotTarget = null;
    this.respawnRequestedAt = 0;
    this.timer = null;
    this.policy = null;
    this.lastTick = Date.now();
    this.startedAt = Date.now();
    this.events = [];
    this.stats = {
      kills: 0,
      deaths: 0,
      damage: 0,
      hitmarks: 0,
      headshots: 0,
      shots: 0,
      captures: 0,
      capBonuses: 0,
      capPoints: 0,
      respawns: 0,
      distance: 0,
      vehicleEntries: 0,
      chatMessages: 0,
      zoneEvents: [],
    };
  }

  log(text, data = null) {
    const line = `[${this.name}] ${text}${data ? ' ' + JSON.stringify(data) : ''}`;
    if (this.verbose) console.log(line);
    if (this.logPath) {
      try {
        fs.appendFileSync(this.logPath, line + '\n');
      } catch {
        // yoksay
      }
    }
  }

  record(type, data = {}) {
    const ev = { at: Date.now(), type, ...data };
    this.events.push(ev);
    this.emit(type, ev);
    if (this.events.length > 4000) this.events.splice(0, 1000);
  }

  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, []);
    this.handlers.get(type).push(fn);
    return this;
  }

  emit(type, data) {
    const list = this.handlers.get(type);
    if (list) for (const fn of list) fn(data);
    const all = this.handlers.get('*');
    if (all) for (const fn of all) fn({ type, ...data });
  }

  connect(timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('Bağlantı zaman aşımı'));
      }, timeoutMs);
      this.ws = new WebSocket(this.url);
      this.ws.on('open', () => {
        this.ws.send(JSON.stringify({ t: 'join', name: this.name, team: this.team, weapon: this.weapon }));
      });
      this.ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        this.handle(msg);
        if (msg.t === 'welcome' && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve(this);
        }
      });
      this.ws.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
      this.ws.on('close', () => {
        this.joined = false;
        this.record('disconnected');
      });
    });
  }

  send(msg) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  handle(msg) {
    const now = Date.now();
    switch (msg.t) {
      case 'welcome': {
        this.id = msg.id;
        this.joined = true;
        this.match = msg.match;
        this.zones = msg.zones;
        this.you = msg.you;
        this.alive = !!msg.you.alive;
        this.weapon = msg.you.weapon;
        this.syncPlayers(msg.players);
        this.syncVehicles(msg.vehicles);
        const me = this.players.get(this.id);
        if (me) this.setPos(me.x, me.y, me.z);
        this.log('katıldı', { id: this.id, team: this.team, weapon: this.weapon });
        this.record('joined', { id: this.id });
        break;
      }
      case 'snap': {
        this.match = msg.match;
        this.zones = msg.zones;
        this.you = msg.you;
        this.alive = !!msg.you.alive;
        if (msg.you.weapon) this.weapon = msg.you.weapon;
        this.syncPlayers(msg.players);
        this.syncVehicles(msg.vehicles);
        if (this.inVehicle && !msg.you.inVeh) {
          this.inVehicle = null;
          this.seat = null;
        }
        break;
      }
      case 'spawned': {
        this.you = msg.you;
        this.alive = !!msg.you.alive;
        this.weapon = msg.you.weapon;
        this.setPos(msg.pos.x, msg.pos.y, msg.pos.z);
        this.inVehicle = null;
        this.seat = null;
        this.stats.respawns++;
        this.record('respawn');
        break;
      }
      case 'shot': {
        if (msg.s === this.id) this.stats.shots += 1;
        break;
      }
      case 'hitmark': {
        this.stats.hitmarks += 1;
        this.stats.damage += msg.amount || 0;
        if (msg.head) this.stats.headshots += 1;
        this.record('hit', { target: msg.target, amount: msg.amount, head: !!msg.head, kill: !!msg.kill });
        break;
      }
      case 'damage': {
        this.record('damaged', { amount: msg.amount, hp: msg.hp, from: msg.fromName });
        break;
      }
      case 'dead': {
        this.alive = false;
        this.stats.deaths++;
        this.inVehicle = null;
        this.seat = null;
        this.record('death', {
          by: msg.byName, weapon: msg.weapon, headshot: !!msg.headshot, redeploy: !!msg.redeploy,
        });
        this.log('öldü', { by: msg.byName, weapon: msg.weapon });
        break;
      }
      case 'kill': {
        if (msg.killer === this.id) {
          this.stats.kills++;
          this.record('kill', { victim: msg.victimName, weapon: msg.weapon });
          this.log('öldürdü', { victim: msg.victimName, weapon: msg.weapon });
        }
        break;
      }
      case 'zone': {
        this.stats.zoneEvents.push({ id: msg.id, owner: msg.owner, at: now });
        if (msg.owner === this.team) this.stats.captures++;
        this.record('zone', { id: msg.id, owner: msg.owner, name: msg.name });
        this.log('bölge', { id: msg.id, owner: msg.owner });
        break;
      }
      case 'capBonus': {
        this.stats.capBonuses++;
        this.stats.capPoints += msg.points || 0;
        this.record('capBonus', { zone: msg.zone, name: msg.name, points: msg.points });
        this.log('bölge puanı', { zone: msg.zone, points: msg.points });
        break;
      }
      case 'entered': {
        this.inVehicle = msg.vehicle.id;
        this.seat = msg.seat;
        this.stats.vehicleEntries++;
        this.setPos(msg.vehicle.x, msg.vehicle.y, msg.vehicle.z);
        this.record('entered', { vid: msg.vehicle.id, type: msg.vehicle.type, seat: msg.seat });
        this.log('araca bindi', { vid: msg.vehicle.id, type: msg.vehicle.type, seat: msg.seat });
        break;
      }
      case 'exited': {
        this.inVehicle = null;
        this.seat = null;
        this.setPos(msg.pos.x, msg.pos.y, msg.pos.z);
        this.record('exited');
        break;
      }
      case 'vehCorrect': {
        if (msg.vehicle) {
          this.vehicles.set(msg.vehicle.id, msg.vehicle);
          if (this.inVehicle === msg.vehicle.id) {
            this.setPos(msg.vehicle.x, msg.vehicle.y, msg.vehicle.z);
          }
        }
        break;
      }
      case 'correct': {
        this.setPos(msg.x, msg.y, msg.z);
        break;
      }
      case 'chat': {
        this.stats.chatMessages++;
        this.record('chat', { from: msg.from, text: msg.text, scope: msg.scope });
        break;
      }
      case 'matchEnd': {
        this.match = { ...this.match, ...msg, over: true };
        this.record('matchEnd', { winner: msg.winner, reason: msg.reason, scores: msg.scores });
        this.log('maç bitti', { winner: msg.winner, reason: msg.reason, scores: msg.scores });
        break;
      }
      case 'matchReset': {
        this.match = msg.match;
        this.zones = msg.zones;
        this.syncPlayers(msg.players);
        this.syncVehicles(msg.vehicles);
        this.record('matchReset');
        break;
      }
      case 'notice': {
        this.record('notice', { text: msg.text, warn: !!msg.warn });
        break;
      }
      case 'error': {
        this.log('sunucu hatası', { text: msg.text });
        this.record('error', { text: msg.text });
        break;
      }
      case 'left': {
        if (msg.id) this.players.delete(msg.id);
        break;
      }
      case 'joined': {
        if (msg.player && msg.player.id) this.players.set(msg.player.id, msg.player);
        break;
      }
      default:
        break;
    }
  }

  syncPlayers(list) {
    // Snapshot artık oyundaki tüm oyuncuları içerir; ayrılanları haritadan sil.
    if (Array.isArray(list)) {
      const alive = new Set(list.map((p) => p.id));
      for (const id of [...this.players.keys()]) {
        if (!alive.has(id)) this.players.delete(id);
      }
    }
    for (const p of list || []) {
      this.players.set(p.id, p);
      if (p.id === this.id && p.alive) {
        // Sunucu konumu otoriter kabul edilir; büyük sapmada düzelt.
        const d = Math.hypot(p.x - this.pos.x, p.z - this.pos.z);
        if (d > 2.5 || !this.alive) this.setPos(p.x, p.y, p.z);
      }
    }
  }

  syncVehicles(list) {
    for (const v of list || []) this.vehicles.set(v.id, v);
  }

  setPos(x, y, z) {
    this.pos.x = x;
    this.pos.y = y;
    this.pos.z = z;
  }

  myPlayer() {
    return this.players.get(this.id) || null;
  }

  me() {
    return this.you || {};
  }

  start(policy) {
    this.policy = policy;
    this.lastTick = Date.now();
    this.startedAt = Date.now();
    this.timer = setInterval(() => {
      const now = Date.now();
      const dt = Math.min(0.1, (now - this.lastTick) / 1000);
      this.lastTick = now;
      try {
        if (this.policy) this.policy.think(this, dt, now);
        this.sendInput();
      } catch (err) {
        this.record('policyError', { message: err?.message || String(err) });
        if (this.verbose) console.error(`[${this.name}] policy hatası:`, err);
      }
    }, TICK_MS);
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  close() {
    this.stop();
    try {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.send({ t: 'leave' });
        this.ws.close();
      }
    } catch {
      // yoksay
    }
  }

  sendInput() {
    if (!this.joined) return;
    const me = this.players.get(this.id);
    if (!me) return;
    const grounded = Math.abs(this.pos.y - heightAt(this.pos.x, this.pos.z)) < 0.35;
    const speed = Math.hypot(this.velocity.x, this.velocity.z);
    this.send({
      t: 'input',
      x: this.pos.x,
      y: this.pos.y,
      z: this.pos.z,
      yaw: this.yaw,
      pitch: this.pitch,
      vx: this.velocity.x,
      vy: this.velocity.y,
      vz: this.velocity.z,
      moving: this.moving || speed > 0.6,
      sprint: this.sprinting,
      crouch: this.crouching,
      aim: this.aiming,
      ground: grounded,
    });
  }

  // --- Hareket -------------------------------------------------------------

  moveToward(x, z, { sprint = false, allowWater = false } = {}) {
    if (!this.alive) return false;
    let dx = x - this.pos.x;
    let dz = z - this.pos.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 0.25) {
      this.velocity.x = 0;
      this.velocity.z = 0;
      this.moving = false;
      return true;
    }
    dx /= dist;
    dz /= dist;

    // Suya girmeden yön değiştir (botlarla aynı mantık).
    if (!allowWater) {
      const ok = (vx, vz) => heightAt(this.pos.x + vx * 4.5, this.pos.z + vz * 4.5) > 0.85;
      if (!ok(dx, dz)) {
        let found = false;
        for (const a of [0.8, -0.8, 1.6, -1.6, 2.4, -2.4]) {
          const c = Math.cos(a);
          const s = Math.sin(a);
          const rx = dx * c - dz * s;
          const rz = dx * s + dz * c;
          if (ok(rx, rz)) {
            dx = rx;
            dz = rz;
            found = true;
            break;
          }
        }
        if (!found) {
          this.moving = false;
          return false;
        }
      }
    }

    const ground = heightAt(this.pos.x, this.pos.z);
    const swimming = ground < WORLD.waterLevel - 0.9 && this.pos.y < WORLD.waterLevel + 0.5;
    const speed = swimming ? PLAYER.swimSpeed : (sprint ? PLAYER.sprintSpeed : PLAYER.walkSpeed);
    this.velocity.x = dx * speed;
    this.velocity.z = dz * speed;
    this.velocity.y = 0;
    let nx = this.pos.x + this.velocity.x * 0.05;
    let nz = this.pos.z + this.velocity.z * 0.05;
    const col = resolveObstacleCollisions(nx, nz, PLAYER.radius);
    nx = col.x;
    nz = col.z;
    nx = Math.max(-772, Math.min(772, nx));
    nz = Math.max(-772, Math.min(772, nz));
    const nextGround = heightAt(nx, nz);
    if (nextGround < 0.35 && !allowWater) {
      this.moving = false;
      return false;
    }
    this.stats.distance += Math.hypot(nx - this.pos.x, nz - this.pos.z);
    this.pos.x = nx;
    this.pos.z = nz;
    this.pos.y = Math.max(nextGround, 0.05);
    this.moving = true;
    this.sprinting = sprint;
    this.crouching = false;
    if (!this.aiming) this.yaw = Math.atan2(-dx, -dz);
    return true;
  }

  stopMoving() {
    this.velocity.x = 0;
    this.velocity.z = 0;
    this.moving = false;
    this.sprinting = false;
  }

  lookAt(x, y, z) {
    const eye = this.eyePos();
    const dx = x - eye.x;
    const dy = y - eye.y;
    const dz = z - eye.z;
    const flat = Math.hypot(dx, dz);
    this.yaw = Math.atan2(-dx, -dz);
    this.pitch = Math.atan2(dy, flat);
  }

  eyePos() {
    return { x: this.pos.x, y: this.pos.y + (this.crouching ? 1.12 : PLAYER.eyeHeight), z: this.pos.z };
  }

  // --- Savaş ---------------------------------------------------------------

  fireAt(x, y, z) {
    if (!this.alive || this.inVehicle) return false;
    const weapon = weaponFor(this.weapon);
    const now = Date.now();
    const interval = (60 / weapon.rpm) * 1000;
    if (now - this.lastFireAt < interval * 1.04) return false;
    if (!weapon.melee && (this.you?.reloading || this.you?.ammo <= 0)) {
      this.reload();
      return false;
    }
    this.lookAt(x, y, z);
    const eye = this.eyePos();
    const dx = x - eye.x;
    const dy = y - eye.y;
    const dz = z - eye.z;
    const l = Math.hypot(dx, dy, dz) || 1;
    this.send({ t: 'shoot', dx: dx / l, dy: dy / l, dz: dz / l });
    this.lastFireAt = now;
    this.aiming = true;
    return true;
  }

  reload() {
    if (!this.you || this.you.reloading) return;
    const weapon = weaponFor(this.weapon);
    if (weapon.melee) return;
    if (this.you.ammo >= weapon.magSize || this.you.reserve <= 0) return;
    this.send({ t: 'reload' });
  }

  switchWeapon(id) {
    this.weapon = id;
    this.send({ t: 'switchWeapon', weapon: id });
  }

  respawn(zoneId = null, weapon = this.weapon) {
    const now = Date.now();
    if (now - this.respawnRequestedAt < 500) return;
    this.respawnRequestedAt = now;
    this.send({ t: 'respawn', weapon, zone: zoneId });
  }

  redeploy() {
    this.send({ t: 'redeploy' });
  }

  chat(text, scope = 'all') {
    this.send({ t: 'chat', text, scope });
  }

  // --- Araçlar -------------------------------------------------------------

  nearestVehicle({ types = ['scooter'], maxDist = 28, emptyOnly = true } = {}) {
    let best = null;
    let bestD = Infinity;
    for (const v of this.vehicles.values()) {
      if (!types.includes(v.type)) continue;
      if (emptyOnly && (v.driver || v.passenger || v.passenger2)) continue;
      const d = Math.hypot(v.x - this.pos.x, v.z - this.pos.z);
      if (d < maxDist && d < bestD) {
        best = v;
        bestD = d;
      }
    }
    return best;
  }

  enterVehicle(vid) {
    if (this.inVehicle) return false;
    const v = this.vehicles.get(vid);
    if (!v) return false;
    const cfg = VEHICLES[v.type] || VEHICLES.scooter;
    // Sunucu menzil dışındaki enter isteklerini sessizce yok sayıyor.
    if (Math.hypot(v.x - this.pos.x, v.z - this.pos.z) > cfg.enterRadius + 2.5) return false;
    const now = Date.now();
    if (now - (this.lastEnterAt || 0) < 1000) return false;
    this.lastEnterAt = now;
    this.send({ t: 'enter', vid });
    return true;
  }

  exitVehicle() {
    if (!this.inVehicle) return;
    this.send({ t: 'exit' });
  }

  driveToward(x, z, { throttle = 1 } = {}) {
    if (!this.inVehicle) return false;
    const v = this.vehicles.get(this.inVehicle);
    if (!v) return false;
    const cfg = VEHICLES[v.type] || VEHICLES.scooter;
    const dx = x - v.x;
    const dz = z - v.z;
    const dist = Math.hypot(dx, dz);
    const desired = Math.atan2(dx, dz);
    const turn = Math.max(-cfg.turnRate * 0.05, Math.min(cfg.turnRate * 0.05, angleDelta(v.ry, desired)));
    const ry = v.ry + turn;
    const align = Math.abs(angleDelta(ry, desired));
    const maxSpeed = (cfg.boostSpeed || cfg.maxSpeed) * (align > 0.7 ? 0.35 : 0.92) * throttle;
    const speed = dist < 12 ? maxSpeed * 0.4 : maxSpeed;
    let nx = v.x + Math.sin(ry) * speed * 0.05;
    let nz = v.z + Math.cos(ry) * speed * 0.05;
    nx = Math.max(-772, Math.min(772, nx));
    nz = Math.max(-772, Math.min(772, nz));
    if (v.type === 'scooter' && heightAt(nx, nz) < 0.4) {
      return false;
    }
    v.x = nx;
    v.z = nz;
    v.ry = ry;
    v.speed = speed;
    this.setPos(nx, v.y, nz);
    this.send({
      t: 'veh', id: v.id, x: nx, y: v.y, z: nz, ry, rx: 0, rz: 0, speed,
    });
    return true;
  }

  // --- Gözlem --------------------------------------------------------------

  nearestEnemy(maxDist = 100) {
    let best = null;
    let bestD = maxDist;
    for (const p of this.players.values()) {
      if (!p.alive || p.team === this.team || p.id === this.id) continue;
      const d = Math.hypot(p.x - this.pos.x, p.z - this.pos.z);
      if (d < bestD) {
        best = p;
        bestD = d;
      }
    }
    return best;
  }

  hasLineOfSight(target) {
    const eye = this.eyePos();
    return lineOfSight(eye.x, eye.y, eye.z, target.x, target.y + 1.1, target.z, 140);
  }

  ownedZones(team = this.team) {
    return this.zones.filter((z) => z.owner === team);
  }

  enemyZones(team = this.team) {
    return this.zones.filter((z) => z.owner !== team);
  }

  summary() {
    return {
      name: this.name,
      id: this.id,
      team: this.team,
      weapon: this.weapon,
      joinedAt: this.startedAt,
      durationSec: Math.round((Date.now() - this.startedAt) / 1000),
      stats: this.stats,
      finalScore: this.you ? { kills: this.you.kills, deaths: this.you.deaths, score: this.you.score } : null,
      match: this.match,
      zones: this.zones.map((z) => ({ id: z.id, owner: z.owner, contested: z.contested })),
      eventCounts: this.events.reduce((acc, e) => {
        acc[e.type] = (acc[e.type] || 0) + 1;
        return acc;
      }, {}),
    };
  }
}

export { TICK_MS, angleDelta, norm2 };
