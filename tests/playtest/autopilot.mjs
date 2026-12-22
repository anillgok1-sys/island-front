// Otopilot: canlı sunucuda bölge ele geçirir, düşmanla çatışır, scooter kullanır.
import { heightAt } from '../../shared/map.js';
import { weaponFor } from '../../shared/weapons.js';

function dist2(ax, az, bx, bz) {
  return Math.hypot(ax - bx, az - bz);
}

export class Autopilot {
  constructor({
    style = 'capture', // capture | defend | hunter
    useVehicles = true,
    chatAt = 0,
    aggression = 1,
    label = 'otopilot',
  } = {}) {
    this.style = style;
    this.useVehicles = useVehicles;
    this.chatAt = chatAt;
    this.aggression = aggression;
    this.label = label;
    this.goal = null;
    this.goalZoneId = null;
    this.nextGoalAt = 0;
    this.strafeDir = 1;
    this.nextStrafeAt = 0;
    this.reactionUntil = 0;
    this.enemyId = null;
    this.mode = 'travel';
    this.chatted = false;
    this.vehicleStuck = 0;
    this.lastVehicleDist = Infinity;
    this.lastProgressAt = 0;
    this.lastProgressX = 0;
    this.lastProgressZ = 0;
    this.detourUntil = 0;
    this.detourAngle = 0;
  }

  log(client, text, data) {
    if (client.verbose) client.log(text, data);
  }

  think(c, dt, now) {
    if (!c.joined) return;
    if (!c.you) return;
    if (!c.alive) {
      this.handleDeath(c, now);
      return;
    }
    if (c.match && c.match.over) {
      c.stopMoving();
      return;
    }
    if (this.chatAt && !this.chatted && now - c.startedAt > this.chatAt) {
      this.chatted = true;
      c.chat(`Canlı test: ${this.label} sahada.`, 'all');
      // Sunucu oyuncu başına 800 ms sohbet bekleme süresi uygular; ikinci mesajı kaydır.
      setTimeout(() => c.chat(`Takım kanalı testi: ${this.label} hazır.`, 'team'), 950);
    }
    if (c.inVehicle) {
      this.drive(c, now);
      return;
    }

    const enemy = this.pickEnemy(c);
    if (enemy) {
      if (this.enemyId !== enemy.id) {
        this.enemyId = enemy.id;
        this.reactionUntil = now + 260 + Math.random() * 320;
        this.log(c, 'çatışma', { hedef: enemy.name, mesafe: Math.round(dist2(c.pos.x, c.pos.z, enemy.x, enemy.z)) });
      }
      this.combat(c, enemy, dt, now);
      return;
    }
    this.enemyId = null;
    this.travel(c, dt, now);
  }

  handleDeath(c, now) {
    c.stopMoving();
    const respawnAt = c.you.respawnAt || 0;
    if (now < respawnAt - 800) return;
    if (!this.goalZoneId) this.chooseGoal(c, now);
    const owned = c.ownedZones();
    let spawnZone = null;
    let best = Infinity;
    const target = this.goal || { x: 0, z: 0 };
    for (const z of owned) {
      const d = dist2(z.x, z.z, target.x, target.z);
      if (d < best) {
        best = d;
        spawnZone = z;
      }
    }
    if (!spawnZone && owned.length) spawnZone = owned[0];
    c.respawn(spawnZone ? spawnZone.id : null, c.weapon);
  }

  pickEnemy(c) {
    const weapon = weaponFor(c.weapon);
    const maxRange = weapon.melee ? 14 : Math.min(110, weapon.range * 0.8);
    let best = null;
    let bestScore = -Infinity;
    for (const p of c.players.values()) {
      if (!p.alive || p.team === c.team || p.id === c.id) continue;
      const d = dist2(c.pos.x, c.pos.z, p.x, p.z);
      if (d > maxRange) continue;
      if (!c.hasLineOfSight(p)) continue;
      // Yakın ve düşük canlı hedefler öncelikli.
      const score = -d + (100 - p.hp) * 0.35;
      if (score > bestScore) {
        bestScore = score;
        best = p;
      }
    }
    return best;
  }

  combat(c, enemy, dt, now) {
    this.mode = 'combat';
    const weapon = weaponFor(c.weapon);
    const d = dist2(c.pos.x, c.pos.z, enemy.x, enemy.z);
    if (now > this.nextStrafeAt) {
      this.strafeDir *= -1;
      this.nextStrafeAt = now + 700 + Math.random() * 900;
    }
    const t = { x: enemy.x, y: enemy.y + (enemy.crouch ? 0.9 : 1.1), z: enemy.z };
    c.lookAt(t.x, t.y, t.z);

    // Mesafeyi silaha göre koru.
    const toX = (enemy.x - c.pos.x) / (d || 1);
    const toZ = (enemy.z - c.pos.z) / (d || 1);
    let mx = -toZ * this.strafeDir;
    let mz = toX * this.strafeDir;
    let advance = 0;
    if (weapon.melee) advance = 1;
    else if (weapon.id === 'shotgun') advance = d > 18 ? 0.9 : d < 6 ? -0.7 : 0;
    else if (weapon.id === 'sniper') advance = d < 30 ? -0.8 : d > 90 ? 0.4 : 0;
    else advance = d > 55 ? 0.7 : d < 8 ? -0.5 : 0;
    if (advance) {
      mx += toX * advance;
      mz += toZ * advance;
    }
    const ml = Math.hypot(mx, mz) || 1;
    c.moveToward(c.pos.x + (mx / ml) * 6, c.pos.z + (mz / ml) * 6, {
      sprint: d > 35 || weapon.melee,
    });
    c.aiming = true;
    c.crouching = weapon.id === 'sniper' && d > 45 && Math.random() < 0.5;

    if (now < this.reactionUntil) return;
    if (!weapon.melee && (c.you.ammo <= 0 || c.you.reloading)) {
      if (c.you.ammo <= 0 && c.you.reserve <= 0) {
        c.switchWeapon('knife');
      } else {
        c.reload();
      }
      return;
    }
    if (d > weapon.range * 0.94) return;
    const lead = Math.min(0.18, d / 900);
    const p = enemy;
    c.fireAt(
      p.x + (p.vx || 0) * lead,
      p.y + (p.crouch ? 0.9 : 1.1),
      p.z + (p.vz || 0) * lead,
    );
  }

  chooseGoal(c, now) {
    const ownedNonHq = c.zones.filter((z) => z.owner === c.team && z.type !== 'hq').length;
    const candidates = [];
    for (const z of c.zones) {
      if (this.style === 'defend') {
        if (z.owner !== c.team) continue;
      } else if (z.owner === c.team && !(this.style === 'hunter' && z.contested)) {
        continue;
      }
      if (z.type === 'hq' && z.owner !== c.team && ownedNonHq < 3) continue;
      let weight = dist2(c.pos.x, c.pos.z, z.x, z.z) + Math.random() * 90;
      if (z.progress > 0) weight -= z.progress * 1.1;
      if (z.contested) weight -= 40 * this.aggression;
      if (this.style === 'hunter' && (z.contested || (z.red > 0 && z.blue > 0))) weight -= 120;
      candidates.push({ z, weight });
    }
    if (!candidates.length) {
      for (const z of c.zones) {
        if (z.owner === c.team) candidates.push({ z, weight: Math.random() * 40 });
      }
    }
    candidates.sort((a, b) => a.weight - b.weight);
    const chosen = candidates[0]?.z || c.zones[0];
    if (!chosen) return;
    this.goalZoneId = chosen.id;
    const angle = Math.random() * Math.PI * 2;
    const radius = Math.random() * (chosen.radius || 25) * 0.45;
    this.goal = {
      x: chosen.x + Math.cos(angle) * radius,
      z: chosen.z + Math.sin(angle) * radius,
      zoneId: chosen.id,
    };
    this.nextGoalAt = now + 9000 + Math.random() * 6000;
    this.log(c, 'yeni hedef', { bolge: chosen.id, sahip: chosen.owner, mesafe: Math.round(dist2(c.pos.x, c.pos.z, chosen.x, chosen.z)) });
  }

  travel(c, dt, now) {
    this.mode = 'travel';
    if (!this.goal || now > this.nextGoalAt || dist2(c.pos.x, c.pos.z, this.goal.x, this.goal.z) < 4) {
      this.chooseGoal(c, now);
      if (!this.goal) return;
    }
    const g = this.goal;
    const d = dist2(c.pos.x, c.pos.z, g.x, g.z);
    if (this.useVehicles && d > 80) {
      const scooter = c.nearestVehicle({ types: ['scooter'], maxDist: 26 });
      if (scooter) {
        const vd = dist2(c.pos.x, c.pos.z, scooter.x, scooter.z);
        if (vd <= 6.4) {
          c.enterVehicle(scooter.id);
          return;
        }
        // Yaklaş: menzil dışından enter denemek boşa zaman kaybettiriyor.
        c.moveToward(scooter.x, scooter.z, { sprint: true });
        return;
      }
    }

    // Sıkışma tespiti: engel/arazi arasında yerinde sayıyorsa yan yola sap.
    if (now - this.lastProgressAt > 1400) {
      const progress = dist2(c.pos.x, c.pos.z, this.lastProgressX, this.lastProgressZ);
      if (progress < 0.8 && d > 6) {
        this.detourUntil = now + 1300 + Math.random() * 1000;
        const bearing = Math.atan2(g.z - c.pos.z, g.x - c.pos.x);
        this.detourAngle = bearing + (Math.random() < 0.5 ? 1 : -1) * (1.2 + Math.random() * 1.1);
        this.log(c, 'yol tıkandı, yan yola sapılıyor', { x: Math.round(c.pos.x), z: Math.round(c.pos.z) });
      }
      this.lastProgressAt = now;
      this.lastProgressX = c.pos.x;
      this.lastProgressZ = c.pos.z;
    }

    if (now < this.detourUntil) {
      const dx = Math.cos(this.detourAngle);
      const dz = Math.sin(this.detourAngle);
      c.moveToward(c.pos.x + dx * 8, c.pos.z + dz * 8, { sprint: true });
      return;
    }

    if (d > 3.2) {
      const sprint = d > 25;
      c.moveToward(g.x, g.z, { sprint });
      c.aiming = false;
      c.crouching = false;
    } else {
      c.stopMoving();
      c.aiming = false;
      // Bölge içinde canlı kalmak için hafif devriye.
      const a = (now / 1000 + c.id.length) % (Math.PI * 2);
      if (d < 1.5) c.moveToward(g.x + Math.cos(a) * 2.2, g.z + Math.sin(a) * 2.2);
    }
  }

  drive(c, now) {
    if (!this.goal) this.chooseGoal(c, now);
    const g = this.goal;
    if (!g) return;
    const v = c.vehicles.get(c.inVehicle);
    if (!v) return;
    const d = dist2(v.x, v.z, g.x, g.z);
    if (d < 14) {
      c.exitVehicle();
      this.vehicleStuck = 0;
      return;
    }
    if (this.lastVehicleDist - d < 0.05) this.vehicleStuck++;
    else this.vehicleStuck = 0;
    this.lastVehicleDist = d;
    if (this.vehicleStuck > 40) {
      c.exitVehicle();
      this.vehicleStuck = 0;
      this.log(c, 'araç sıkıştı, yaya devam');
      return;
    }
    const ok = c.driveToward(g.x, g.z);
    if (!ok && v.type === 'scooter') {
      this.vehicleStuck += 12;
    }
  }
}
