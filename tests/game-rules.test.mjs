// Oyun kuralları için deterministik regresyon testleri.
// Ağ/sunucu başlatmaz; Game sınıfı doğrudan, süreç içinde kullanılır.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Game } from '../server/game.js';
import { MATCH, PLAYER, VEHICLES, WORLD } from '../shared/config.js';
import { ZONES, heightAt, isBlocked, queryObstacles, OBSTACLE_HASH, resolveObstacleCollisions } from '../shared/map.js';
import { WEAPONS, damageAtRange, fireInterval, weaponFor } from '../shared/weapons.js';

function closeTo(actual, expected, eps = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= eps, `${actual} ≈ ${expected} değil`);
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
  const game = new Game('TEST');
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

// Oyuncuyu test için bilinen bir konuma yerleştirir ve savaş durumunu sıfırlar.
function standAt(p, x, z, y = heightAt(x, z)) {
  p.x = x;
  p.y = y;
  p.z = z;
  p.inVehicle = null;
  p.seat = null;
  p.alive = true;
  p.hp = PLAYER.maxHealth;
  p.spawnProtectUntil = 0;
  p.reloadingUntil = 0;
  p.lastShotAt = 0;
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

test('Hasar: mesafe düşüşü, kafa/gövde/uzuv çarpanları, ölüm ve skor', { timeout: 5000 }, (t) => {
  // Saf hasar düşüşü: falloffStart öncesi tam, falloffEnd sonrası falloffMin.
  for (const weapon of Object.values(WEAPONS)) {
    assert.equal(damageAtRange(weapon, 0), weapon.damage, `${weapon.id}: sıfır mesafede tam hasar`);
    assert.equal(damageAtRange(weapon, weapon.falloffStart), weapon.damage, `${weapon.id}: falloffStart tam hasar`);
    closeTo(damageAtRange(weapon, weapon.falloffEnd), weapon.damage * weapon.falloffMin, 1e-9);
    closeTo(
      damageAtRange(weapon, (weapon.falloffStart + weapon.falloffEnd) / 2),
      (weapon.damage * (1 + weapon.falloffMin)) / 2,
      1e-9,
    );
  }
  const pistol = weaponFor('pistol');
  closeTo(damageAtRange(pistol, pistol.falloffEnd + 50), pistol.damage * pistol.falloffMin);
  let previous = Infinity;
  for (const distance of [0, 20, 55, 70, 97.5, 120, 140, 180, 300]) {
    const dmg = damageAtRange(pistol, distance);
    assert.ok(dmg <= previous + 1e-9, 'Hasar mesafeyle artmamalı');
    previous = dmg;
  }

  const game = newGame();
  cleanup(t, game);
  const ws1 = join(game, 'Atan', 'blue', 'pistol');
  const ws2 = join(game, 'Hedef', 'red', 'pistol');
  const ws3 = join(game, 'Dost', 'blue', 'pistol');
  removeBots(game);
  const shooter = ws1.player;
  const target = ws2.player;
  const mate = ws3.player;

  const village = ZONES.find((z) => z.id === 'village');
  standAt(shooter, village.x, village.z);
  standAt(target, village.x + 3, village.z);
  standAt(mate, village.x - 3, village.z);

  // Işın izleme vuruş bölgesini ve çarpanını doğru seçmeli.
  const origin = game.eyePos(shooter);
  const zones = [
    { name: 'head', dy: 1.62, mult: pistol.headMultiplier },
    { name: 'torso', dy: 1.08, mult: 1 },
    { name: 'legs', dy: 0.52, mult: pistol.limbMultiplier },
  ];
  for (const part of zones) {
    const hit = game.traceShot(origin, directionTo(origin, target.x, target.y + part.dy, target.z), pistol.range, shooter);
    assert.equal(hit.type, 'player', `${part.name}: oyuncuya isabet etmeli`);
    assert.equal(hit.player.id, target.id);
    assert.equal(hit.part.name, part.name);
    closeTo(hit.part.mult, part.mult);
  }

  // Gerçek ateşte çarpanlar hasara yansımalı (pistol: 26 gövde, 52 kafa, ~20 uzuv).
  shooter.aim = true;
  shooter.moving = false;
  shooter.sprint = false;
  const expected = {
    head: PLAYER.maxHealth - Math.round(pistol.damage * pistol.headMultiplier),
    torso: PLAYER.maxHealth - Math.round(pistol.damage),
    legs: PLAYER.maxHealth - Math.round(pistol.damage * pistol.limbMultiplier),
  };
  for (const part of zones) {
    target.hp = PLAYER.maxHealth;
    target.spawnProtectUntil = 0;
    shooter.ammo = pistol.magSize;
    shooter.lastShotAt = 0;
    const dir = directionTo(game.eyePos(shooter), target.x, target.y + part.dy, target.z);
    assert.equal(game.fireWeapon(shooter, dir), true, `${part.name}: ateş edilebilmeli`);
    assert.equal(target.hp, expected[part.name], `${part.name}: hasar çarpanı uygulanmalı`);
  }

  // Öldürme: kill, kişisel skor, seri ve takım skoru.
  game.scores.red = 0;
  game.scores.blue = 0;
  shooter.kills = 0;
  shooter.streak = 0;
  shooter.score = 0;
  const deathsBefore = target.deaths;
  const killed = game.applyDamage(target, 999, shooter, weaponFor('sniper'), true, { x: 0, y: 0, z: 1 });
  assert.equal(killed, true);
  assert.equal(target.alive, false);
  assert.equal(target.deaths, deathsBefore + 1);
  assert.equal(target.streak, 0);
  assert.ok(target.respawnAt > Date.now(), 'Ölünce yeniden doğma zamanı ileri alınmalı');
  assert.equal(shooter.kills, 1);
  assert.equal(shooter.streak, 1);
  assert.equal(shooter.score, MATCH.killScore);
  assert.equal(game.scores.blue, MATCH.killScore);
  const dead = ws2.messages('dead').find((m) => m.by === shooter.id);
  assert.ok(dead, 'Ölene ölüm bildirimi gitmeli');
  const killMsg = ws2.messages('kill').find((m) => m.victim === target.id);
  assert.ok(killMsg, 'Öldürme olayı yayınlanmalı');
  assert.equal(killMsg.killerTeam, 'blue');
  assert.equal(killMsg.victimTeam, 'red');
  assert.equal(killMsg.headshot, true);

  // İkinci öldürme seriyi ve skoru artırmalı.
  target.alive = true;
  target.hp = PLAYER.maxHealth;
  target.spawnProtectUntil = 0;
  game.applyDamage(target, 999, shooter, weaponFor('pistol'), false, null);
  assert.equal(shooter.kills, 2);
  assert.equal(shooter.streak, 2);
  assert.equal(shooter.score, MATCH.killScore * 2);
  assert.equal(game.scores.blue, MATCH.killScore * 2);

  // Takım arkadaşını öldürmek kişisel skoru artırır, takım skorunu artırmaz.
  mate.spawnProtectUntil = 0;
  game.applyDamage(mate, 999, shooter, weaponFor('pistol'), false, null);
  assert.equal(shooter.score, MATCH.killScore * 3);
  assert.equal(shooter.streak, 3);
  assert.equal(game.scores.blue, MATCH.killScore * 2, 'Takım öldürmesi takım skoruna yazılmamalı');

  // Doğma koruması hasarı engellemeli.
  target.alive = true;
  target.hp = PLAYER.maxHealth;
  target.spawnProtectUntil = Date.now() + 10000;
  assert.equal(game.applyDamage(target, 50, shooter, weaponFor('pistol'), false, null), false);
  assert.equal(target.hp, PLAYER.maxHealth, 'Korumalı oyuncu hasar almamalı');

  // Ölüm seriyi sıfırlamalı; öldürenin serisi başlamalı.
  target.spawnProtectUntil = 0;
  shooter.spawnProtectUntil = 0;
  shooter.hp = PLAYER.maxHealth;
  shooter.alive = true;
  game.applyDamage(shooter, 999, target, weaponFor('pistol'), false, null);
  assert.equal(shooter.alive, false);
  assert.equal(shooter.streak, 0);
  assert.equal(target.kills, 1);
  assert.equal(target.streak, 1);
  assert.equal(game.scores.red, MATCH.killScore);
});

test('Ateş ve şarjör: ateş hızı sınırı, boş şarjör, şarjör doldurma ve yedek mermi', { timeout: 5000 }, (t) => {
  const game = newGame();
  cleanup(t, game);
  const ws = join(game, 'Nişancı', 'blue', 'pistol');
  removeBots(game);
  const p = ws.player;
  const village = ZONES.find((z) => z.id === 'village');
  standAt(p, village.x, village.z);

  const pistol = weaponFor('pistol');
  closeTo(fireInterval('pistol'), 60 / pistol.rpm);
  closeTo(fireInterval('bilinmeyen'), 60 / pistol.rpm, 1e-9); // Bilinmeyen silah tabancaya düşer.

  // İlk atış mermi harcamalı; hemen ikinci atış ateş hızı sınırına takılmalı.
  p.ammo = pistol.magSize;
  p.reserve = pistol.reserve;
  p.lastShotAt = 0;
  ws.sent.length = 0;
  game.onShoot(p, { dx: 0, dy: 0, dz: 1 });
  assert.equal(p.ammo, pistol.magSize - 1);
  assert.equal(ws.messages('shot').length, 1);
  game.onShoot(p, { dx: 0, dy: 0, dz: 1 });
  assert.equal(p.ammo, pistol.magSize - 1, 'Ateş aralığı dolmadan ikinci atış mermi harcamamalı');
  assert.equal(ws.messages('shot').length, 1);

  // Ateş aralığı dolunca tekrar ateş edilebilmeli.
  p.lastShotAt = Date.now() - 200;
  assert.equal(game.fireWeapon(p, { x: 0, y: 0, z: 1 }), true);
  assert.equal(p.ammo, pistol.magSize - 2);

  // Aralığın %50'sinde engelli, %95'inde serbest olmalı.
  p.ammo = pistol.magSize;
  p.lastShotAt = Date.now() - Math.floor(fireInterval('pistol') * 1000 * 0.5);
  assert.equal(game.fireWeapon(p, { x: 0, y: 0, z: 1 }), false);
  p.lastShotAt = Date.now() - Math.ceil(fireInterval('pistol') * 1000 * 0.95);
  assert.equal(game.fireWeapon(p, { x: 0, y: 0, z: 1 }), true);

  // Boş şarjör ateşi engellemeli ve otomatik doldurma başlatmalı.
  p.ammo = 0;
  p.reserve = pistol.reserve;
  p.reloadingUntil = 0;
  p.lastShotAt = 0;
  ws.sent.length = 0;
  game.onShoot(p, { dx: 0, dy: 0, dz: 1 });
  assert.equal(p.ammo, 0);
  assert.ok(p.reloadingUntil > Date.now(), 'Boş şarjör doldurma başlatmalı');
  assert.equal(ws.messages('shot').length, 0, 'Boş şarjörle atış yayınlanmamalı');
  assert.equal(ws.messages('reloading').length, 1);

  // Dolu şarjör veya yedek mermi yoksa doldurma başlamamalı.
  p.reloadingUntil = 0;
  p.ammo = pistol.magSize;
  p.reserve = pistol.reserve;
  game.startReload(p);
  assert.equal(p.reloadingUntil, 0, 'Dolu şarjör doldurulmamalı');
  p.ammo = 5;
  p.reserve = 0;
  game.startReload(p);
  assert.equal(p.reloadingUntil, 0, 'Yedek mermi yoksa doldurma başlamamalı');

  // Geçerli doldurma: süre ve bildirim.
  p.ammo = 2;
  p.reserve = pistol.reserve;
  ws.sent.length = 0;
  const before = Date.now();
  game.startReload(p);
  assert.ok(p.reloadingUntil >= before + pistol.reloadTime * 1000 - 50);
  assert.ok(p.reloadingUntil <= Date.now() + pistol.reloadTime * 1000 + 50);
  assert.equal(ws.messages('reloading').length, 1);
  assert.equal(ws.messages('reloading')[0].duration, pistol.reloadTime);

  // Doldurma sırasında ateş ve yeni doldurma engellenmeli.
  const reloadEnd = p.reloadingUntil;
  game.onShoot(p, { dx: 0, dy: 0, dz: 1 });
  assert.equal(p.ammo, 2, 'Doldurma sırasında ateş mermi harcamamalı');
  assert.equal(p.reloadingUntil, reloadEnd);
  game.startReload(p);
  assert.equal(p.reloadingUntil, reloadEnd, 'Doldurma sırasında yeni doldurma başlamamalı');

  // Doldurma tamamlanınca şarjör dolar, yedek mermi düşer ve loadout güncellenir.
  ws.sent.length = 0;
  game.completeReload(p);
  assert.equal(p.ammo, pistol.magSize);
  assert.equal(p.reserve, pistol.reserve - (pistol.magSize - 2));
  assert.equal(p.reloadingUntil, 0);
  assert.equal(p.loadout.pistol.ammo, pistol.magSize);
  assert.equal(p.loadout.pistol.reserve, pistol.reserve - (pistol.magSize - 2));
  const reloaded = ws.messages('reloaded')[0];
  assert.ok(reloaded);
  assert.equal(reloaded.ammo, pistol.magSize);
  assert.equal(reloaded.reserve, p.reserve);

  // Yedek mermi yetmezse kalan kadar doldurulmalı.
  p.ammo = pistol.magSize - 2;
  p.reserve = 1;
  game.completeReload(p);
  assert.equal(p.ammo, pistol.magSize - 1);
  assert.equal(p.reserve, 0);

  // Bıçak doldurma gerektirmemeli ve mermi harcamamalı.
  p.weapon = 'knife';
  p.ammo = 1;
  p.reserve = 0;
  p.reloadingUntil = 0;
  game.startReload(p);
  assert.equal(p.reloadingUntil, 0, 'Bıçak doldurulmamalı');
  p.lastShotAt = 0;
  ws.sent.length = 0;
  game.onShoot(p, { dx: 0, dy: 0, dz: 1 });
  assert.equal(p.ammo, 1, 'Bıçak mermi harcamamalı');
  assert.ok(ws.messages('shot').some((m) => m.w === 'knife'));
});

test('Bölgeler: tarafsız ele geçirme, çatışmada donma ve komuta kilidi', { timeout: 5000 }, (t) => {
  const game = newGame();
  cleanup(t, game);
  const ws1 = join(game, 'Mavi', 'blue', 'pistol');
  const ws2 = join(game, 'Kızıl', 'red', 'pistol');
  removeBots(game);
  const p1 = ws1.player;
  const p2 = ws2.player;
  const now = Date.now();

  const villageDef = ZONES.find((z) => z.id === 'village');
  const village = game.zones.find((z) => z.id === 'village');
  village.owner = null;
  village.progress = 0;
  village.capturingTeam = null;
  village.contribution = {};
  village.lastNotice = 0;
  village.counts = { red: 0, blue: 0 };
  village.contested = false;
  game.scores.red = 0;
  game.scores.blue = 0;
  p1.score = 0;
  p1.captures = 0;

  standAt(p1, villageDef.x, villageDef.z);
  standAt(p2, 700, 700);
  p1.team = 'blue';
  p2.team = 'red';

  // Tarafsız bölgede tek oyuncu saniyede 16 ilerleme üretmeli.
  game.updateZones(1, now);
  closeTo(village.progress, 16);
  assert.equal(village.capturingTeam, 'blue');
  assert.equal(village.counts.blue, 1);
  assert.equal(village.counts.red, 0);
  assert.equal(village.contested, false);
  game.updateZones(1, now + 1000);
  closeTo(village.progress, 32);

  // İki takım da bölgedeyse ilerleme donmalı.
  standAt(p2, villageDef.x + 2, villageDef.z);
  game.updateZones(1, now + 2000);
  assert.equal(village.contested, true);
  assert.equal(village.counts.blue, 1);
  assert.equal(village.counts.red, 1);
  closeTo(village.progress, 32, 1e-9);
  assert.equal(village.capturingTeam, 'blue', 'Çatışmada ele geçiren takım değişmemeli');

  // Rakip ayrılınca ele geçirme tamamlanmalı; skor ve katkı puanı verilmeli.
  standAt(p2, 700, 700);
  const blueScoreBefore = game.scores.blue;
  for (let i = 0; i < 10; i++) game.updateZones(1, now + 3000 + i * 1000);
  assert.equal(village.owner, 'blue');
  assert.equal(village.progress, 0);
  assert.equal(village.capturingTeam, null);
  assert.deepEqual(village.contribution, {});
  assert.equal(game.scores.blue, blueScoreBefore + MATCH.captureScore);
  assert.equal(p1.score, MATCH.capturePlayerScore);
  assert.equal(p1.captures, 1);
  assert.ok(
    ws1.messages('capBonus').some((m) => m.zone === 'village' && m.points === MATCH.capturePlayerScore),
    'Bölgeyi alan oyuncuya katkı puanı bildirilmeli',
  );

  // Düşman komuta üssü, yeterli sivil bölge olmadan ilerlememeli; 9*dt sönümlenmeli.
  const hqDef = ZONES.find((z) => z.id === 'red_hq');
  const hq = game.zones.find((z) => z.id === 'red_hq');
  hq.owner = 'red';
  hq.progress = 20;
  hq.capturingTeam = 'blue';
  hq.contribution = { [p1.id]: 20 };
  hq.lastNotice = 0;
  standAt(p1, hqDef.x, hqDef.z);
  standAt(p2, 700, 700);
  assert.ok(game.ownedNonHq('blue') < MATCH.hqCaptureMinZones);
  const scoresBefore = { ...game.scores };

  ws1.sent.length = 0;
  game.updateZones(1, now + 20000);
  closeTo(hq.progress, 11);
  assert.equal(hq.owner, 'red');
  assert.equal(hq.capturingTeam, 'blue');
  assert.deepEqual(game.scores, scoresBefore, 'Kilitli komuta üssü skor vermemeli');
  assert.ok(ws1.messages('notice').some((m) => /3 bölge/.test(m.text)), 'Kilit uyarısı gönderilmeli');

  game.updateZones(2, now + 21000);
  assert.equal(hq.progress, 0);
  assert.equal(hq.capturingTeam, null, 'İlerleme sıfırlanınca ele geçiren takım temizlenmeli');
  assert.deepEqual(hq.contribution, {});

  // Yeterli sivil bölge ele geçirilince kilit açılmalı.
  game.zones.find((z) => z.id === 'farm').owner = 'blue';
  game.zones.find((z) => z.id === 'hill').owner = 'blue';
  assert.ok(game.ownedNonHq('blue') >= MATCH.hqCaptureMinZones);
  game.updateZones(1, now + 22000);
  closeTo(hq.progress, 11);
  assert.equal(hq.capturingTeam, 'blue');
  assert.equal(hq.owner, 'red');
});

test('Araçlar: kişisel scooter sahipliği, koltuk sınırı, tekne ateşi ve çıkışta swim', { timeout: 5000 }, (t) => {
  const game = newGame();
  cleanup(t, game);
  const ws1 = join(game, 'Sürücü', 'blue', 'pistol');
  const ws2 = join(game, 'Yolcu', 'blue', 'pistol');
  const ws3 = join(game, 'Yolcu2', 'blue', 'pistol');
  const ws4 = join(game, 'Fazla', 'blue', 'pistol');
  removeBots(game);
  const p1 = ws1.player;
  const p2 = ws2.player;
  const p3 = ws3.player;
  const p4 = ws4.player;
  assert.equal(VEHICLES.boat.seats, 3);

  // Kişisel scooter yalnızca sahibine ait olmalı.
  const scooter = game.vehicles.find((v) => v.personal && v.ownerId === p1.id);
  assert.ok(scooter, 'Tabanca seçen oyuncuya kişisel scooter verilmeli');
  standAt(p2, scooter.x + 1, scooter.z, scooter.y);
  game.onEnter(p2, { vid: scooter.id });
  assert.equal(p2.inVehicle, null, 'Başkasının kişisel scooterına binilememeli');
  assert.equal(p2.seat, null);
  assert.equal(scooter.driver, null);

  standAt(p1, scooter.x + 1, scooter.z, scooter.y);
  ws1.sent.length = 0;
  game.onEnter(p1, { vid: scooter.id });
  assert.equal(p1.inVehicle, scooter.id, 'Sahibi kişisel scooterına binmeli');
  assert.equal(p1.seat, 0);
  assert.equal(scooter.driver, p1.id);
  assert.equal(ws1.messages('entered').length, 1);
  assert.ok(ws1.messages('control').some((m) => m.vid === scooter.id));

  game.onExit(p1);
  assert.equal(p1.inVehicle, null);
  assert.equal(scooter.driver, null);
  standAt(p2, scooter.x + 1, scooter.z, scooter.y);
  game.onEnter(p2, { vid: scooter.id });
  assert.equal(p2.inVehicle, null, 'Boşalsa da kişisel scooter sahibinden başkasına kapalı olmalı');

  // Tekne 3 koltuklu; dördüncü oyuncu binememeli.
  const boat = game.vehicles.find((v) => v.type === 'boat');
  assert.ok(boat);
  for (const p of [p1, p2, p3, p4]) standAt(p, boat.x, boat.z, boat.y);
  game.onEnter(p1, { vid: boat.id });
  game.onEnter(p2, { vid: boat.id });
  game.onEnter(p3, { vid: boat.id });
  assert.equal(p1.seat, 0);
  assert.equal(p2.seat, 1);
  assert.equal(p3.seat, 2);
  ws4.sent.length = 0;
  game.onEnter(p4, { vid: boat.id });
  assert.equal(p4.inVehicle, null, 'Dördüncü oyuncu 3 koltuklu tekneye binememeli');
  assert.equal(p4.seat, null);
  assert.equal(ws4.messages('entered').length, 0);
  assert.equal(boat.driver, p1.id);
  assert.equal(boat.passenger, p2.id);
  assert.equal(boat.passenger2, p3.id);

  // Tekne sürücüsü ateş edemez; yolcu edebilir.
  p1.weapon = 'pistol';
  p1.ammo = 12;
  p1.reloadingUntil = 0;
  p1.lastShotAt = 0;
  ws1.sent.length = 0;
  ws2.sent.length = 0;
  game.onShoot(p1, { dx: 0, dy: 0, dz: 1 });
  assert.equal(p1.ammo, 12, 'Tekne sürücüsü ateş etmemeli');
  assert.equal(ws2.messages('shot').length, 0);

  p2.ammo = 12;
  p2.reloadingUntil = 0;
  p2.lastShotAt = 0;
  game.onShoot(p2, { dx: 0, dy: 0, dz: 1 });
  assert.equal(p2.ammo, 11, 'Tekne yolcusu ateş edebilmeli');
  assert.ok(ws1.messages('shot').some((m) => m.s === p2.id));

  // Açık denizde çıkışta swim=true, karada çıkışta swim=false olmalı.
  boat.x = 0;
  boat.z = 780;
  boat.y = WORLD.waterLevel + 0.28;
  game.onExit(p1);
  assert.equal(p1.inVehicle, null);
  assert.equal(p1.seat, null);
  assert.equal(p1.swim, true, 'Derin suda araçtan inen oyuncu yüzmeli');
  assert.ok(heightAt(p1.x, p1.z) < WORLD.waterLevel - 0.9);

  const landScooter = game.vehicles.find(
    (v) => v.type === 'scooter' && !v.personal && !v.driver && !v.passenger,
  );
  assert.ok(landScooter, 'Haritada boş scooter bulunmalı');
  standAt(p1, landScooter.x + 1, landScooter.z, landScooter.y);
  game.onEnter(p1, { vid: landScooter.id });
  assert.equal(p1.seat, 0);
  // Scooter sürücüsü sürerken ateş edebilmeli (tekne sürücüsü edemez).
  p1.weapon = 'pistol';
  p1.ammo = 12;
  p1.reloadingUntil = 0;
  p1.lastShotAt = 0;
  ws1.sent.length = 0;
  game.onShoot(p1, { dx: 0, dy: 0, dz: 1 });
  assert.equal(p1.ammo, 11, 'Scooter sürücüsü sürüş sırasında ateş edebilmeli');
  assert.ok(ws1.messages('shot').some((m) => m.s === p1.id));
  p1.swim = true;
  game.onExit(p1);
  assert.equal(p1.swim, false, 'Karada araçtan inen oyuncu yüzmemeli');
  assert.ok(heightAt(p1.x, p1.z) > WORLD.waterLevel);
});

test('Maç: endMatch sonrası respawn reddi ve resetMatch durumu', { timeout: 5000 }, (t) => {
  const game = newGame();
  cleanup(t, game);
  const ws1 = join(game, 'Mavi', 'blue', 'pistol');
  const ws2 = join(game, 'Kızıl', 'red', 'pistol');
  removeBots(game);
  const p1 = ws1.player;
  const p2 = ws2.player;

  // Oyuncu araçtayken maç bitsin; reset aracı ve durumu temizlemeli.
  const scooter = game.vehicles.find((v) => v.personal && v.ownerId === p1.id);
  assert.ok(scooter);
  standAt(p1, scooter.x + 1, scooter.z, scooter.y);
  game.onEnter(p1, { vid: scooter.id });
  assert.equal(p1.inVehicle, scooter.id);

  p1.kills = 4;
  p1.deaths = 2;
  p1.score = 99;
  p1.captures = 3;
  p1.streak = 2;
  game.scores.blue = 50;
  game.scores.red = 40;
  ws1.sent.length = 0;
  game.endMatch('blue', 'score');
  assert.equal(game.match.over, true);
  assert.equal(game.match.winner, 'blue');
  assert.equal(game.match.reason, 'score');
  assert.ok(game.match.resetAt > Date.now());
  assert.ok(game.match.resetAt - Date.now() <= MATCH.restartDelay * 1000);
  const endMsg = ws1.messages('matchEnd')[0];
  assert.ok(endMsg, 'Maç sonu bildirimi yayınlanmalı');
  assert.equal(endMsg.winner, 'blue');
  assert.equal(endMsg.reason, 'score');
  assert.ok(Array.isArray(endMsg.stats));

  // Maç bittikten sonra respawn ve yeniden konuşlanma reddedilmeli.
  p2.alive = false;
  p2.hp = 0;
  p2.respawnAt = 0;
  game.onRespawn(p2, { weapon: 'sniper' });
  assert.equal(p2.alive, false, 'Maç bittiyse respawn reddedilmeli');
  assert.equal(p2.weapon, 'pistol', 'Reddedilen respawn silahı değiştirmemeli');

  p1.lastRedeployAt = 0;
  game.onRedeploy(p1);
  assert.equal(p1.alive, true, 'Maç bittiyse yeniden konuşlanma reddedilmeli');

  // İkinci endMatch mevcut sonucu ezmemeli.
  game.endMatch('red', 'time');
  assert.equal(game.match.winner, 'blue');
  assert.equal(game.match.reason, 'score');

  // resetMatch: skorlar, bölgeler, araçlar ve oyuncular başlangıca dönmeli.
  game.resetMatch();
  assert.equal(game.match.over, false);
  assert.equal(game.match.winner, null);
  assert.equal(game.match.reason, null);
  assert.equal(game.match.resetAt, 0);
  assert.ok(game.match.end > Date.now() + (MATCH.duration - 5) * 1000);
  assert.deepEqual(game.scores, { red: 0, blue: 0 });
  assert.equal(game.matchSnapshot().over, false);
  assert.ok(game.matchSnapshot().timeLeft > 0);

  for (const zone of ZONES) {
    const state = game.zones.find((z) => z.id === zone.id);
    assert.equal(state.owner, zone.team, `${zone.id}: sahibi başlangıç takımına dönmeli`);
    assert.equal(state.progress, 0);
    assert.equal(state.capturingTeam, null);
    assert.equal(state.contested, false);
    assert.deepEqual(state.contribution, {});
  }
  for (const v of game.vehicles) {
    assert.equal(v.driver, null);
    assert.equal(v.passenger, null);
    assert.ok(!v.passenger2, 'Reset sonrası ikinci yolcu koltuğu boş olmalı');
  }
  assert.equal(p1.alive, true);
  assert.equal(p2.alive, true);
  assert.equal(p1.inVehicle, null);
  assert.equal(p1.kills, 0);
  assert.equal(p1.deaths, 0);
  assert.equal(p1.score, 0);
  assert.equal(p1.captures, 0);
  assert.equal(p1.streak, 0);
  assert.equal(p2.inVehicle, null);
  assert.equal(p2.kills, 0);
  assert.equal(p2.deaths, 0);
  assert.equal(p2.score, 0);
  assert.equal(p2.hp, PLAYER.maxHealth);
});

test('Dayanıklılık: bilinmeyen mesajlar ve bozuk/eksik alanlar çökertmemeli', { timeout: 5000 }, (t) => {
  const game = newGame();
  cleanup(t, game);
  const ws = join(game, 'Dayanikli', 'blue', 'pistol');
  removeBots(game);
  const p = ws.player;
  const village = ZONES.find((z) => z.id === 'village');
  standAt(p, village.x, village.z);

  const raws = [
    'bozuk json',
    '',
    'null',
    '[]',
    '42',
    '"metin"',
    '{"foo":1}',
    '{"t":null}',
    '{"t":[]}',
    '{"t":5}',
    '{"t":"bilinmeyen-tip","x":1}',
    Buffer.from('{bozuk'),
    Buffer.from('{"t":"bilinmeyen-tip"}'),
    '{"t":"input"}',
    '{"t":"input","x":"abc","y":null,"z":{},"yaw":"x","pitch":99,"vx":1e9,"vz":-1e9,"vy":1e9,"moving":"yes","sprint":[],"crouch":{}}',
    '{"t":"shoot"}',
    '{"t":"shoot","dx":null,"dy":{},"dz":[]}',
    '{"t":"reload"}',
    '{"t":"switchWeapon"}',
    '{"t":"switchWeapon","weapon":42}',
    '{"t":"switchWeapon","weapon":{"id":"sniper"}}',
    '{"t":"enter"}',
    '{"t":"enter","vid":null}',
    '{"t":"enter","vid":123}',
    '{"t":"enter","vid":{"x":1}}',
    '{"t":"enter","vid":"v9999"}',
    '{"t":"exit"}',
    '{"t":"veh"}',
    '{"t":"veh","x":999999,"z":-999999}',
    '{"t":"vehReset"}',
    '{"t":"respawn"}',
    '{"t":"respawn","weapon":42,"zone":{}}',
    '{"t":"chat"}',
    '{"t":"chat","text":null}',
    '{"t":"chat","text":{"a":1}}',
    '{"t":"redeploy"}',
  ];
  for (const raw of raws) {
    assert.doesNotThrow(() => game.onMessage(ws, raw), `Mesaj çökertmemeli: ${String(raw)}`);
  }

  // Çok uzun mesaj sessizce yok sayılmalı.
  ws.sent.length = 0;
  game.onMessage(ws, `{"t":"ping","time":1}${' '.repeat(8200)}`);
  assert.equal(ws.messages('pong').length, 0, 'Sınırı aşan mesaj işlenmemeli');

  // Eksik alanlı ping çökertmemeli.
  assert.doesNotThrow(() => game.onMessage(ws, '{"t":"ping"}'));

  // Sohbet metni temizlenmeli ve sınırlanmalı.
  p.lastChatAt = 0;
  game.onMessage(ws, JSON.stringify({ t: 'chat', text: 'Selam\u0000<b>Dünya</b>' }));
  const chat = ws.messages('chat').at(-1);
  assert.ok(chat);
  assert.equal(chat.text, 'SelambDünya/b');
  p.lastChatAt = 0;
  game.onMessage(ws, JSON.stringify({ t: 'chat', text: 'x'.repeat(500) }));
  assert.equal(ws.messages('chat').at(-1).text.length, 120);

  // Bozuk join alanları güvenli varsayılanlara düşmeli.
  const ws2 = new FakeWS();
  game.addClient(ws2);
  assert.doesNotThrow(() => game.onMessage(ws2, JSON.stringify({ t: 'join', name: '<b>Ali</b>', team: 'mor', weapon: 'lazer' })));
  assert.ok(ws2.player, 'Bozuk alanlarla da oyuncu oluşmalı');
  assert.equal(ws2.player.team, 'red');
  assert.equal(ws2.player.weapon, 'pistol');
  assert.equal(ws2.player.name, 'bAli/b');
  assert.doesNotThrow(() => game.onMessage(ws2, '{"t":"join","name":null,"team":null,"weapon":null}'));
  assert.equal(game.humanCount(), 2, 'İkinci join aynı sokette yeni oyuncu açmamalı');

  // Ayrılma sonrası mesajlar da çökertmemeli.
  game.onMessage(ws, '{"t":"leave"}');
  assert.equal(ws.player, null);
  assert.equal(game.players.has(p.id), false);
  assert.equal(game.clients.has(ws), false);
  assert.doesNotThrow(() => game.onMessage(ws, '{"t":"shoot"}'));
  assert.doesNotThrow(() => game.onMessage(ws, '{"t":"bilinmeyen-tip"}'));
});

// Açık, engelsiz bir kara noktası bulur (hareket testleri için).
function findOpenSpot() {
  for (let x = -300; x <= 300; x += 20) {
    for (let z = -300; z <= 300; z += 20) {
      const h = heightAt(x, z);
      if (h < 3) continue;
      let ok = true;
      for (let dx = -9; dx <= 9 && ok; dx += 3) {
        for (let dz = -9; dz <= 9 && ok; dz += 3) {
          if (heightAt(x + dx, z + dz) < 1.5 || isBlocked(x + dx, z + dz, 1.2)) ok = false;
        }
      }
      if (ok) return { x, z, h };
    }
  }
  throw new Error('Açık nokta bulunamadı');
}

test('Anti-cheat: hareket bütçesi, süpürülmüş çarpışma, dikey sınır ve türetilmiş durum', { timeout: 5000 }, (t) => {
  const game = newGame();
  cleanup(t, game);
  const ws = join(game, 'Hileci', 'blue', 'pistol');
  removeBots(game);
  const p = ws.player;
  const spot = findOpenSpot();
  standAt(p, spot.x, spot.z, spot.h);
  p.lastInputAt = Date.now() - 50;
  p.moveBudget = 2.0;

  // 1) Büyük ışınlanma reddedilir ve konum düzeltmesi gönderilir.
  ws.sent.length = 0;
  game.onInput(p, { x: spot.x + 120, y: spot.h, z: spot.z, yaw: 0, pitch: 0 });
  assert.equal(ws.messages('correct').length, 1, 'Işınlanma correct ile reddedilmeli');
  assert.equal(p.x, spot.x);

  // 2) Aynı zaman damgasıyla 40 küçük paket: toplam yer değiştirme bütçeyi aşamaz.
  const realNow = Date.now;
  const frozen = realNow();
  Date.now = () => frozen;
  let curX;
  let accepted;
  try {
    p.moveBudget = 2.0;
    p.lastInputAt = frozen;
    ws.sent.length = 0;
    curX = spot.x;
    accepted = 0;
    for (let i = 0; i < 40; i++) {
      const nx = curX + 0.5;
      game.onInput(p, { x: nx, y: spot.h, z: spot.z, yaw: 0, pitch: 0 });
      if (p.x > curX + 0.01) {
        accepted++;
        curX = p.x;
      }
    }
  } finally {
    Date.now = realNow;
  }
  assert.ok(accepted <= 4, `Bütçe 2.0 iken en fazla 4 × 0.5 m kabul edilmeli (kabul: ${accepted})`);
  assert.ok(p.x - spot.x <= 2.01, 'Toplam yer değiştirme hareket bütçesini aşmamalı');
  assert.ok(ws.messages('correct').length >= 1, 'Bütçe aşımı correct üretmeli');

  // 3) Dikey konum: anında +18 m yükselme kabul edilmez.
  p.x = spot.x;
  p.z = spot.z;
  p.y = spot.h;
  p.lastInputAt = Date.now() - 50;
  p.moveBudget = 2.0;
  game.onInput(p, {
    x: spot.x, y: spot.h + 18, z: spot.z, yaw: 0, pitch: 0, moving: true, sprint: true,
  });
  const ground = heightAt(p.x, p.z);
  assert.ok(p.y <= ground + 2.2 + 1e-6, `Yükselme sınırı aşıldı: ${p.y - ground}`);

  // 4) moving/sprint istemci beyanından değil gerçek yer değiştirmeden türetilir.
  p.lastInputAt = Date.now() - 50;
  p.moveBudget = 1.0;
  p.sprint = false;
  const beforeX = p.x;
  game.onInput(p, {
    x: p.x + 0.8, y: ground, z: p.z, yaw: 0, pitch: 0, moving: false, sprint: true,
  });
  assert.ok(p.x > beforeX + 0.1, 'Küçük adım kabul edilmeli');
  assert.equal(p.moving, true, 'Hareket eden oyuncu moving=false diyemez');
  assert.ok(p.vx > 1, 'Hız sunucuda yer değiştirmeden hesaplanmalı');
  // Durunca sprint düşer.
  p.lastInputAt = Date.now() - 50;
  p.moveBudget = 1.0;
  game.onInput(p, { x: p.x, y: ground, z: p.z, yaw: 0, pitch: 0, moving: true, sprint: true });
  assert.equal(p.moving, false);
  assert.equal(p.sprint, false, 'Dururken sprint bayrağı temizlenmeli');

  // 5) Engel içine itilen adım süpürülmüş çarpışmayla engel dışında kalır.
  const near = queryObstacles(OBSTACLE_HASH, spot.x, spot.z, 40);
  assert.ok(near.length > 0, 'Test bölgesinde en az bir engel bulunmalı');
  const obstacle = near.find((o) => o.r >= 0.3);
  p.x = obstacle.x - obstacle.r - PLAYER.radius - 0.25;
  p.z = obstacle.z;
  p.y = heightAt(p.x, p.z);
  p.moveBudget = 5.0;
  p.lastInputAt = Date.now() - 50;
  game.onInput(p, {
    x: obstacle.x + obstacle.r + 0.4, y: p.y, z: obstacle.z, yaw: 0, pitch: 0, sprint: true,
  });
  const after = resolveObstacleCollisions(p.x, p.z, PLAYER.radius);
  assert.ok(Math.hypot(after.x - p.x, after.z - p.z) < 0.06, 'Oyuncu engel içinde kalmamalı');
  assert.ok(
    Math.hypot(p.x - obstacle.x, p.z - obstacle.z) >= obstacle.r + PLAYER.radius - 0.12,
    'Süpürülmüş çarpışma engelin içinden geçirmemeli',
  );

  // 6) Aşırı büyük yaw/ry snapshot alanlarını bozmamalı.
  p.lastInputAt = Date.now() - 50;
  p.moveBudget = 1.0;
  game.onInput(p, { x: p.x, y: p.y, z: p.z, yaw: 1e308, pitch: 0 });
  assert.ok(Number.isFinite(p.yaw) && Math.abs(p.yaw) <= Math.PI + 1e-6);
});

test('Anti-cheat: tip bazlı oran sınırı, boyut sayacı ve maç sonu kilidi', { timeout: 5000 }, (t) => {
  const game = newGame();
  cleanup(t, game);
  const ws = join(game, 'Sinirli', 'blue', 'pistol');
  removeBots(game);
  const p = ws.player;
  const spot = findOpenSpot();
  standAt(p, spot.x, spot.z, spot.h);

  // Boyut aşımı oran sayacından sonra kontrol edilir: büyük çerçeve sayılır.
  ws.rateWindowStart = 0;
  ws.rateCount = 0;
  game.onMessage(ws, `{"t":"ping","time":1}${' '.repeat(8200)}`);
  assert.equal(ws.rateCount, 1, 'Aşırı büyük mesaj da oran bütçesini tüketmeli');

  // input tipi saniyede 40 ile sınırlı.
  ws.rateWindowStart = 0;
  ws.rateCount = 0;
  ws.typeCounts = {};
  const yawBefore = p.yaw;
  for (let i = 0; i < 60; i++) {
    game.onMessage(ws, JSON.stringify({ t: 'input', x: p.x, y: p.y, z: p.z, yaw: yawBefore + i * 0.001, pitch: 0 }));
  }
  assert.equal(ws.typeCounts.input, 40, 'input tipi 40/sn ile sınırlanmalı');
  assert.equal(ws.rateCount, 60);

  // ping.time sayı değilse pong güvenli 0 döndürür (keyfi JSON geri yazılmaz).
  ws.rateWindowStart = 0;
  ws.typeCounts = {};
  ws.sent.length = 0;
  game.onMessage(ws, JSON.stringify({ t: 'ping', time: { a: 1 } }));
  game.onMessage(ws, JSON.stringify({ t: 'ping', time: 5 }));
  game.onMessage(ws, JSON.stringify({ t: 'ping', time: 6 }));
  game.onMessage(ws, JSON.stringify({ t: 'ping', time: 7 }));
  const pongs = ws.messages('pong');
  assert.equal(pongs.length, 2, 'ping saniyede 2 ile sınırlı olmalı');
  assert.equal(pongs[0].time, 0, 'Sayı olmayan ping.time 0 olmalı');
  assert.equal(pongs[1].time, 5);

  // Maç bittiğinde oyun mesajları işlenmez, sohbet çalışır.
  game.match.over = true;
  const xBefore = p.x;
  p.lastInputAt = Date.now() - 50;
  p.moveBudget = 2.0;
  p.yaw = 0.25;
  game.onMessage(ws, JSON.stringify({ t: 'input', x: p.x + 1, y: p.y, z: p.z, yaw: 0.9, pitch: 0 }));
  assert.equal(p.yaw, 0.25, 'Maç bitti mesajı yaw değiştirmemeli');
  ws.typeCounts = {};
  ws.rateWindowStart = 0;
  ws.sent.length = 0;
  game.onMessage(ws, JSON.stringify({ t: 'chat', text: 'maç bitti' }));
  assert.equal(ws.messages('chat').length, 1, 'Maç bitti ekranında sohbet çalışmaya devam etmeli');
  assert.ok(game.clients.size >= 1);
});

test('Anti-cheat: araç hareket bütçesi, arazi kısıtı, sıfırlama bekleme süresi ve güvenli çıkış', { timeout: 5000 }, (t) => {
  const game = newGame();
  cleanup(t, game);
  const ws = join(game, 'Surucu', 'blue', 'pistol');
  removeBots(game);
  const p = ws.player;
  const spot = findOpenSpot();
  standAt(p, spot.x, spot.z, spot.h);

  const scooter = game.vehicles.find((v) => v.type === 'scooter' && !v.personal);
  scooter.x = spot.x + 3;
  scooter.z = spot.z;
  scooter.y = heightAt(scooter.x, scooter.z) + 0.15;
  scooter.driver = null;
  game.onEnter(p, { vid: scooter.id });
  assert.equal(p.inVehicle, scooter.id);
  assert.equal(scooter.driver, p.id);

  // 200 m'lik ışınlanma reddedilir.
  scooter.lastUpdate = Date.now() - 100;
  ws.sent.length = 0;
  game.onVehicleState(p, { x: scooter.x + 200, z: scooter.z, ry: 0, speed: 10 });
  assert.equal(ws.messages('vehCorrect').length, 1, 'Araç ışınlanması vehCorrect ile reddedilmeli');
  assert.ok(Math.abs(scooter.x - (spot.x + 3)) < 0.01);

  // Küçük ve tutarlı adım kabul edilir.
  scooter.lastUpdate = Date.now() - 100;
  game.onVehicleState(p, { x: scooter.x + 1.2, z: scooter.z, ry: 0, speed: 8 });
  assert.ok(scooter.x > spot.x + 4, 'Küçük araç adımı kabul edilmeli');

  // Scooter suya giremez.
  scooter.x = 30;
  scooter.z = 585;
  scooter.y = 1;
  scooter.lastUpdate = Date.now() - 100;
  ws.sent.length = 0;
  game.onVehicleState(p, { x: 30, z: 598, ry: 0, speed: 8 });
  assert.equal(ws.messages('vehCorrect').length, 1, 'Scooter suya sokulamamalı');
  assert.ok(scooter.z < 590);

  // Sıfırlama bekleme süresi: 4 sn içinde ikinci sıfırlama yok sayılır.
  scooter.lastResetAt = 0;
  scooter.lastUpdate = Date.now() - 100;
  game.onVehicleReset(p);
  const resetAt = scooter.lastResetAt;
  assert.ok(resetAt > 0, 'İlk sıfırlama uygulanmalı');
  const rx = scooter.x;
  const rz = scooter.z;
  game.onVehicleReset(p);
  assert.equal(scooter.lastResetAt, resetAt, 'Bekleme süresindeki sıfırlama yok sayılmalı');
  assert.equal(scooter.x, rx);
  assert.equal(scooter.z, rz);

  // Çıkış: oyuncu engelin içinde kalmamalı.
  scooter.x = spot.x + 2;
  scooter.z = spot.z;
  scooter.y = heightAt(scooter.x, scooter.z) + 0.15;
  game.syncOccupant(p);
  game.onExit(p);
  assert.equal(p.inVehicle, null);
  assert.equal(isBlocked(p.x, p.z, PLAYER.radius * 0.9), false, 'Çıkış noktası engel içinde olmamalı');
  assert.ok(heightAt(p.x, p.z) > 0.5, 'Scooter çıkışı karada olmalı');
});

test('Anti-cheat: derin suda yüzme Y senkronu, havada asılı kalma ve çömelme hızı', { timeout: 5000 }, (t) => {
  const game = newGame();
  cleanup(t, game);
  const ws = join(game, 'Yuzucu', 'blue', 'pistol');
  removeBots(game);
  const p = ws.player;
  const x = 0;
  const z = 760;
  const ground = heightAt(x, z);
  assert.ok(ground < WORLD.waterLevel - 3, 'Test noktası derin su olmalı');
  // Yüzeydeki oyuncu: tavan ground+2.2 değil su yüzeyi olmalı, Y korunmalı.
  const surfaceY = WORLD.waterLevel - 0.5;
  p.x = x; p.z = z; p.y = surfaceY;
  p.lastInputAt = Date.now() - 50;
  p.moveBudget = 2.0;
  game.onInput(p, { x, y: surfaceY, z, yaw: 0, pitch: 0 });
  assert.ok(Math.abs(p.y - surfaceY) < 0.05, `Yüzeydeki oyuncu Y korunmalı (${p.y})`);
  assert.equal(p.swim, true, 'Derin suda swim=true olmalı');

  // Havada asılı kalma: zeminden 2.2 m yukarıda tutunmaya çalışan oyuncu düşmeli.
  const spot = { x: 0, z: 0 };
  let h = heightAt(spot.x, spot.z);
  for (let r = 0; r < 60 && !(h > 3 && !isBlocked(spot.x, spot.z, 1.2)); r++) { spot.x = r * 9; spot.z = r * 5; h = heightAt(spot.x, spot.z); }
  standAt(p, spot.x, spot.z, h + 2.2);
  p.airVy = 0;
  for (let i = 0; i < 25; i++) {
    p.lastInputAt = Date.now() - 50;
    p.moveBudget = 2.0;
    game.onInput(p, { x: spot.x, y: h + 2.2, z: spot.z, yaw: 0, pitch: 0 });
  }
  assert.ok(p.y < h + 1.5, `Oyuncu havada asılı kalmamalı (y=${p.y}, zemin=${h})`);

  // Çömelme hızı: sprint+çömelme birlikteyken hareket bütçesi çömelme hızıyla sınırlı.
  standAt(p, spot.x, spot.z, h);
  p.crouch = true;
  p.sprint = true;
  p.lastInputAt = Date.now() - 50;
  p.moveBudget = 2.0;
  const before = p.x;
  game.onInput(p, { x: p.x + 0.5, y: h, z: p.z, yaw: 0, pitch: 0, sprint: true, crouch: true });
  assert.equal(p.sprint, false, 'Çömelirken sprint etkisiz olmalı');
  assert.ok(p.x > before, 'Küçük adım kabul edilmeli');
});

test('Güvenlik: sanitizeName bidi/sıfır genişlikli karakterleri ve vekil çifti bölmeyi engeller', { timeout: 5000 }, (t) => {
  const game = newGame();
  cleanup(t, game);
  const ws = join(game, 'Temiz', 'red', 'pistol');
  const p = ws.player;
  const cleaned = game.sanitizeName('A\u202eB\u200bC\u2066D');
  assert.equal(cleaned.includes('\u202e'), false);
  assert.equal(cleaned.includes('\u200b'), false);
  assert.equal(cleaned.includes('\u2066'), false);
  // 16 vekil çift: kırpma vekil çifti ortadan bölmemeli.
  const emojis = '😀'.repeat(20);
  const cut = game.sanitizeName(emojis);
  assert.equal(Array.from(cut).length, 16);
  assert.equal(cut.includes('\ufffd'), false);
  assert.equal(p.name.length > 0, true);
});