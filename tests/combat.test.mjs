// Savaş çekirdeği testleri: deterministik tohumlu saçma, pompalı dengesi,
// gecikme telafisi (konum geçmişi geri sarma + 250 ms tavan), hitmark.pts /
// damage.src alanları ve ayakta/çömelme/araç içi vuruş kutusu hizalaması.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Game } from '../server/game.js';
import { NET, PLAYER } from '../shared/config.js';
import { ZONES, heightAt } from '../shared/map.js';
import {
  weaponFor, pelletDirs, sanitizeSeed, playerHitParts, WEAPON_ORDER,
} from '../shared/weapons.js';

function r2(v) {
  return Math.round(v * 100) / 100;
}

class FakeWS extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.sent = [];
    this.player = null;
  }

  send(raw) {
    this.sent.push(JSON.parse(raw));
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }

  messages(type) {
    return this.sent.filter((m) => m.t === type);
  }
}

function newGame() {
  const game = new Game('COMBATTEST');
  clearInterval(game.tickTimer);
  clearInterval(game.snapTimer);
  return game;
}

function join(game, name, team, weapon = 'pistol') {
  const ws = new FakeWS();
  game.addClient(ws);
  game.onJoin(ws, { name, team, weapon });
  return ws;
}

function removeBots(game) {
  for (const [id, p] of [...game.players.entries()]) {
    if (p.bot) game.players.delete(id);
  }
}

function standAt(p, x, z, y = heightAt(x, z)) {
  p.x = x;
  p.y = y;
  p.z = z;
  p.inVehicle = null;
  p.seat = null;
  p.crouch = false;
  p.moving = false;
  p.sprint = false;
  p.aim = false;
  p.aimSince = 0;
  p.alive = true;
  p.hp = PLAYER.maxHealth;
  p.spawnProtectUntil = 0;
  p.reloadingUntil = 0;
  p.lastShotAt = 0;
  p.posHistory = [];
}

function cleanup(t, game) {
  t.after(() => {
    clearInterval(game.tickTimer);
    clearInterval(game.snapTimer);
    game.players.clear();
    game.destroy();
  });
}

function directionTo(from, x, y, z) {
  const dx = x - from.x;
  const dy = y - from.y;
  const dz = z - from.z;
  const len = Math.hypot(dx, dy, dz);
  return { x: dx / len, y: dy / len, z: dz / len };
}

test('Deterministik saçma: istemci ve sunucu aynı tohumla özdeş yön ve uç nokta üretir', { timeout: 5000 }, (t) => {
  const shotgun = weaponFor('shotgun');
  const base = directionTo({ x: 0, y: 1.66, z: 0 }, 10, 1.1, 3);
  const a = pelletDirs(base, shotgun.spreadHip, shotgun.pellets, 0xCAFEBABE);
  const b = pelletDirs(base, shotgun.spreadHip, shotgun.pellets, 0xCAFEBABE);
  const c = pelletDirs(base, shotgun.spreadHip, shotgun.pellets, 0x12345678);

  assert.equal(a.length, shotgun.pellets);
  assert.deepEqual(a, b, 'Aynı tohum aynı saçma yönlerini üretmeli');
  assert.notDeepEqual(a, c, 'Farklı tohum farklı saçma yönleri üretmeli');
  for (const d of a) {
    assert.ok(Math.abs(Math.hypot(d.x, d.y, d.z) - 1) < 1e-9, 'Yönler birim vektör olmalı');
  }
  assert.equal(sanitizeSeed(-1), 0xFFFFFFFF);
  assert.equal(sanitizeSeed(0), 0);
  const randSeed = sanitizeSeed(NaN);
  assert.ok(Number.isInteger(randSeed) && randSeed >= 0 && randSeed <= 0xFFFFFFFF);

  const game = newGame();
  cleanup(t, game);
  const ws1 = join(game, 'PompaAtan', 'blue', 'shotgun');
  const ws2 = join(game, 'Hedef', 'red', 'pistol');
  removeBots(game);
  const shooter = ws1.player;
  const target = ws2.player;

  const village = ZONES.find((z) => z.id === 'village');
  standAt(shooter, village.x, village.z);
  standAt(target, village.x + 6, village.z);
  const origin = game.eyePos(shooter);
  const dir = directionTo(origin, target.x, target.y + 1.10, target.z);
  const seed = 424242;

  const expectedDirs = pelletDirs(dir, shotgun.spreadHip, shotgun.pellets, seed);
  const expectedEndpoints = expectedDirs.map((d) => {
    const hit = game.traceShot(origin, d, shotgun.range, shooter, null);
    return [r2(hit.point.x), r2(hit.point.y), r2(hit.point.z)];
  });

  game.onShoot(shooter, { dx: dir.x, dy: dir.y, dz: dir.z, seed });
  const shotMsg = ws1.messages('shot').at(-1);
  assert.ok(shotMsg, 'shot mesajı yayınlanmalı');
  assert.deepEqual(shotMsg.e, expectedEndpoints, 'Sunucu uç noktaları istemci pelletDirs sonucuyla birebir örtüşmeli');

  const hm = ws1.messages('hitmark').at(-1);
  assert.ok(hm, 'hitmark gönderilmeli');
  assert.equal(hm.target, target.id);
  assert.ok(hm.amount > 0);
  assert.ok(Array.isArray(hm.pts) && hm.pts.length >= 1 && hm.pts.length <= 3, 'hitmark.pts 1..3 nokta içermeli');
  for (const pt of hm.pts) {
    assert.equal(pt.length, 3);
    assert.ok(pt.every((n) => Number.isFinite(n)));
    assert.ok(Math.hypot(pt[0] - target.x, pt[2] - target.z) < 1.2, 'hitmark noktası hedef üzerinde olmalı');
  }

  const dmgMsg = ws2.messages('damage').at(-1);
  assert.ok(dmgMsg, 'damage mesajı gönderilmeli');
  assert.equal(dmgMsg.from, shooter.id, 'damage.from saldırgan id olarak korunmalı');
  assert.deepEqual(dmgMsg.src, [r2(origin.x), r2(origin.y), r2(origin.z)], 'damage.src saldırgan göz konumunu taşımalı');
  assert.ok(Array.isArray(dmgMsg.dir) && dmgMsg.dir.length === 3);

  // Geçersiz seed değerleri çökmemeli; tek mermili silah da seed kullanabilmeli.
  standAt(shooter, village.x, village.z);
  shooter.weapon = 'pistol';
  shooter.ammo = weaponFor('pistol').magSize;
  standAt(target, village.x + 8, village.z);
  const pOrigin = game.eyePos(shooter);
  const pDir = directionTo(pOrigin, target.x, target.y + 1.10, target.z);
  const pExpected = pelletDirs(pDir, weaponFor('pistol').spreadHip, 1, 999)[0];
  const pHit = game.traceShot(pOrigin, pExpected, weaponFor('pistol').range, shooter, null);
  game.onShoot(shooter, { dx: pDir.x, dy: pDir.y, dz: pDir.z, seed: 999 });
  assert.deepEqual(ws1.messages('shot').at(-1).e[0], [r2(pHit.point.x), r2(pHit.point.y), r2(pHit.point.z)]);
  for (const badSeed of [null, NaN, {}, 'bad', -5, 1e20]) {
    shooter.lastShotAt = 0;
    shooter.ammo = 5;
    assert.doesNotThrow(() => game.onShoot(shooter, { dx: pDir.x, dy: pDir.y, dz: pDir.z, seed: badSeed }));
  }
});

test('Pompalı dengesi: 5 m ölümcül (>=85 ort.), 15 m ~2 atış, uzak mesafe düşüşü', { timeout: 5000 }, (t) => {
  const shotgun = weaponFor('shotgun');
  assert.equal(shotgun.pellets, 9);
  assert.equal(shotgun.damage, 16);
  assert.equal(shotgun.range, 45);
  assert.equal(shotgun.falloffStart, 10);
  assert.equal(shotgun.falloffEnd, 32);

  const game = newGame();
  cleanup(t, game);
  const ws1 = join(game, 'Baskin', 'blue', 'shotgun');
  const ws2 = join(game, 'Hedef', 'red', 'pistol');
  removeBots(game);
  const shooter = ws1.player;
  const target = ws2.player;

  const village = ZONES.find((z) => z.id === 'village');
  const avgDamageAt = (dist, moving = false, aim = false) => {
    const N = 50;
    let total = 0;
    for (let i = 1; i <= N; i++) {
      standAt(shooter, village.x, village.z);
      standAt(target, village.x + dist, village.z);
      shooter.ammo = shotgun.magSize;
      shooter.moving = moving;
      shooter.aim = aim;
      shooter.aimSince = aim ? Date.now() - 1000 : 0;
      const origin = game.eyePos(shooter);
      const dir = directionTo(origin, target.x, target.y + 1.10, target.z);
      game.fireWeapon(shooter, dir, { seed: i * 2654435761 });
      total += (PLAYER.maxHealth - target.hp);
    }
    return total / N;
  };

  const avg5 = avgDamageAt(5, false, false);
  const avg5Move = avgDamageAt(5, true, false);
  const avg15Hip = avgDamageAt(15, false, false);
  const avg15Move = avgDamageAt(15, true, false);
  const avg28 = avgDamageAt(28, false, false);

  assert.ok(avg5 >= 85, `5 m duran atış ortalaması >= 85 olmalı (oldu: ${avg5.toFixed(1)})`);
  assert.ok(avg5Move >= 85, `5 m hareketli atış ortalaması >= 85 olmalı (oldu: ${avg5Move.toFixed(1)})`);
  assert.ok(avg15Hip >= 45 && avg15Hip <= 105, `15 m hipfire ~2 atış olmalı (oldu: ${avg15Hip.toFixed(1)})`);
  assert.ok(avg15Move >= 35 && avg15Move <= 95, `15 m hareketli ~2 atış olmalı (oldu: ${avg15Move.toFixed(1)})`);
  assert.ok(avg28 < 40, `28 m mesafede hasar düşüşü belirgin olmalı (oldu: ${avg28.toFixed(1)})`);
});

test('Gecikme telafisi: geçmiş konum 250 ms tavanına kadar vurulur, tavan ötesinde vurulmaz', { timeout: 5000 }, (t) => {
  const game = newGame();
  cleanup(t, game);
  const ws1 = join(game, 'Nisanci', 'blue', 'sniper');
  const ws2 = join(game, 'Kosan', 'red', 'pistol');
  removeBots(game);
  const shooter = ws1.player;
  const target = ws2.player;

  const village = ZONES.find((z) => z.id === 'village');
  const baseZ = village.z + 12;
  const baseX = village.x;
  const groundY = heightAt(baseX, baseZ);
  standAt(shooter, baseX, village.z, heightAt(baseX, village.z));
  standAt(target, baseX + 6, baseZ, groundY);
  shooter.aim = true;
  shooter.aimSince = Date.now() - 1000;

  // Hedef son 600 ms boyunca +10 m/s hızla X ekseninde koşmuş olsun (50 ms örnekler).
  const now = Date.now();
  target.posHistory = [];
  for (let dt = -600; dt <= 0; dt += 50) {
    const x = baseX + (dt + 600) * 0.01; // dt=-600 -> +0, dt=-150 -> +4.5, dt=0 -> +6.0
    target.x = x;
    target.y = groundY;
    target.z = baseZ;
    game.recordPosition(target, now + dt);
  }
  const shooterEye = game.eyePos(shooter);
  const past150X = baseX + 4.5;
  const past500X = baseX + 1.0;

  // 150 ms önceki konuma telafisiz ateş: ıskalamalı.
  const dir150 = directionTo(shooterEye, past150X, groundY + 1.10, baseZ);
  game.onShoot(shooter, { dx: dir150.x, dy: dir150.y, dz: dir150.z, seed: 1, viewTime: now });
  assert.equal(target.hp, PLAYER.maxHealth, 'Telafisiz (viewTime=now) atış geçmiş konumu ıskalamalı');

  // 150 ms önceki konuma gecikme telafili ateş (<=250 ms): vurmalı.
  shooter.lastShotAt = 0;
  shooter.ammo = weaponFor('sniper').magSize;
  game.onShoot(shooter, { dx: dir150.x, dy: dir150.y, dz: dir150.z, seed: 1, viewTime: now - 150 });
  assert.ok(target.hp < PLAYER.maxHealth, 'viewTime=now-150 atışı geri sarılmış hedefi vurmalı');

  // 500 ms önceki konuma ateş: 250 ms tavanı nedeniyle ıskalamalı.
  target.hp = PLAYER.maxHealth;
  shooter.lastShotAt = 0;
  shooter.ammo = weaponFor('sniper').magSize;
  const dir500 = directionTo(shooterEye, past500X, groundY + 1.10, baseZ);
  game.onShoot(shooter, { dx: dir500.x, dy: dir500.y, dz: dir500.z, seed: 1, viewTime: now - 500 });
  assert.equal(target.hp, PLAYER.maxHealth, `${NET.maxLagCompMs} ms tavanı ötesindeki geçmiş konum vurulamamalı`);

  // RTT + interpDelay geri dönüş yolu: rtt = (150 - interpDelayMs) * 2 -> 150 ms geri sarım.
  shooter.lastShotAt = 0;
  shooter.ammo = weaponFor('sniper').magSize;
  const rttFor150 = Math.round((150 - NET.interpDelayMs) * 2);
  game.onShoot(shooter, { dx: dir150.x, dy: dir150.y, dz: dir150.z, seed: 1, rtt: rttFor150 });
  assert.ok(target.hp < PLAYER.maxHealth, 'rtt fallback 150 ms önceki konumu vurmalı');

  // Gelecek viewTime değeri now değerine kırpılmalı.
  target.hp = PLAYER.maxHealth;
  shooter.lastShotAt = 0;
  shooter.ammo = weaponFor('sniper').magSize;
  game.onShoot(shooter, { dx: dir150.x, dy: dir150.y, dz: dir150.z, seed: 1, viewTime: now + 5000 });
  assert.equal(target.hp, PLAYER.maxHealth, 'Gelecek viewTime now değerine kırpılmalı');

  // Yeniden doğuş geçmişi sıfırlamalı: eski ölüm konumuna ateş ıskalamalı.
  game.resetPosHistory(target, now);
  shooter.lastShotAt = 0;
  shooter.ammo = weaponFor('sniper').magSize;
  game.onShoot(shooter, { dx: dir150.x, dy: dir150.y, dz: dir150.z, seed: 1, viewTime: now - 150 });
  assert.equal(target.hp, PLAYER.maxHealth, 'resetPosHistory sonrası eski konum vurulamamalı');
});

test('Vuruş kutuları: çömelme ve araçta oturma yüksekliği karakter modeliyle hizalı', { timeout: 5000 }, (t) => {
  const game = newGame();
  cleanup(t, game);
  const ws1 = join(game, 'TestAtan', 'blue', 'pistol');
  const ws2 = join(game, 'TestHedef', 'red', 'pistol');
  removeBots(game);
  const shooter = ws1.player;
  const target = ws2.player;

  const village = ZONES.find((z) => z.id === 'village');
  standAt(shooter, village.x, village.z);
  standAt(target, village.x + 4, village.z);
  const origin = game.eyePos(shooter);
  const pistol = weaponFor('pistol');

  // Ayakta kask üstü (y+1.90) artık vurulabilmeli.
  const hitHelmet = game.traceShot(origin, directionTo(origin, target.x, target.y + 1.90, target.z), pistol.range, shooter);
  assert.equal(hitHelmet.type, 'player');
  assert.equal(hitHelmet.part.name, 'head');

  // Çömelirken kafa alçalır; ayakta kafa yüksekliği ıskalar.
  target.crouch = true;
  const crouchHead = game.traceShot(origin, directionTo(origin, target.x, target.y + 1.31, target.z), pistol.range, shooter);
  assert.equal(crouchHead.type, 'player');
  assert.equal(crouchHead.part.name, 'head');
  const missAboveCrouch = game.traceShot(origin, directionTo(origin, target.x, target.y + 1.75, target.z), pistol.range, shooter);
  assert.notEqual(missAboveCrouch.type, 'player', 'Çömelirken ayakta kafa üstü ıskalamalı');

  // Araçta (scooter) oturan sürücü: seatPosition y = v.y + 0.75, model baseY -= 0.79.
  const scooter = game.vehicles.find((v) => v.type === 'scooter');
  assert.ok(scooter, 'Scooter bulunmalı');
  scooter.x = village.x + 5;
  scooter.z = village.z;
  scooter.y = heightAt(scooter.x, scooter.z);
  scooter.ry = 0;
  scooter.driver = target.id;
  target.crouch = false;
  target.inVehicle = scooter.id;
  target.seat = 0;
  game.syncOccupant(target);

  const seatedParts = playerHitParts(target.y, false, true, pistol.headMultiplier, pistol.limbMultiplier, 0);
  const hitSeatedHead = game.traceShot(origin, directionTo(origin, target.x, seatedParts[0].y, target.z), pistol.range, shooter);
  assert.equal(hitSeatedHead.type, 'player', 'Scooter sürücüsü baş yüksekliğinden vurulabilmeli');
  assert.equal(hitSeatedHead.part.name, 'head');

  const hitSeatedTorso = game.traceShot(origin, directionTo(origin, target.x, seatedParts[1].y, target.z), pistol.range, shooter);
  assert.equal(hitSeatedTorso.type, 'player', 'Scooter sürücüsü gövde yüksekliğinden vurulabilmeli');
  assert.equal(hitSeatedTorso.part.name, 'torso');

  // Eski hatalı yüksek konum (v.y + 0.75 + 1.62 = v.y + 2.37) artık havayı vurmalı.
  const missOldFloating = game.traceShot(origin, directionTo(origin, target.x, target.y + 1.62, target.z), pistol.range, shooter);
  assert.notEqual(missOldFloating.type, 'player', 'Oturan sürücü üstündeki boşluk vurulmamalı');
});

test('Koşarak ateş: tüm silahlarda koşma/yürüme sırasında hedef güvenilir biçimde vurulur', () => {
  const game = newGame();
  const village = ZONES.find((z) => z.id === 'village');

  const cases = [
    { id: 'pistol', dist: 24, sprint: true, aim: false, minRate: 0.90 },
    { id: 'lmg', dist: 24, sprint: true, aim: false, minRate: 0.75 },
    { id: 'shotgun', dist: 10, sprint: true, aim: false, minRate: 0.95 },
    { id: 'sniper', dist: 65, sprint: false, aim: true, minRate: 0.90 },
  ];

  for (const c of cases) {
    const ws1 = join(game, `Kosan_${c.id}`, 'blue', c.id);
    const ws2 = join(game, `Hedef_${c.id}`, 'red', 'pistol');
    removeBots(game);
    const shooter = ws1.player;
    const target = ws2.player;

    const trials = 30;
    let hits = 0;
    const w = weaponFor(c.id);
    for (let i = 0; i < trials; i++) {
      standAt(shooter, village.x - 10, village.z);
      standAt(target, village.x - 10 + c.dist, village.z);
      shooter.ammo = w.magSize;
      shooter.reloadingUntil = 0;
      shooter.lastShotAt = 0;
      shooter.moving = true;
      shooter.sprint = c.sprint;
      shooter.aim = c.aim;
      shooter.aimSince = c.aim ? Date.now() - 500 : 0;
      const origin = game.eyePos(shooter);
      const dir = directionTo(origin, target.x, target.y + 1.12, target.z);
      const hpBefore = target.hp;
      game.fireWeapon(shooter, dir, { seed: 7000 + i * 197 });
      if (target.hp < hpBefore || !target.alive) hits++;
    }
    const rate = hits / trials;
    assert.ok(
      rate >= c.minRate,
      `${c.id} koşarak/hareketli isabet oranı çok düşük: ${(rate * 100).toFixed(0)}% (hedef >= ${(c.minRate * 100).toFixed(0)}%)`,
    );
    game.removePlayer(shooter.id, false);
    game.removePlayer(target.id, false);
  }
});

test('Fiziksel mermi balistik parametreleri ve 20 Hz ağ ayarı tanımlı', () => {
  assert.equal(NET.snapshotHz, 20);
  assert.equal(NET.interpDelayMs, 52);
  for (const id of WEAPON_ORDER) {
    const w = weaponFor(id);
    assert.ok(Number.isFinite(w.projSpeed) && w.projSpeed >= 100, `${id} projSpeed geçerli olmalı`);
    assert.ok(Number.isFinite(w.projGravity) && w.projGravity >= 0, `${id} projGravity geçerli olmalı`);
  }
});
