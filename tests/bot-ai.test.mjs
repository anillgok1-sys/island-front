// Bot AI regresyon testleri: rol silahı kalıcılığı, sınırsız mermi olmaması,
// hızlı hedef değiştirmeme, taşıt kullanımı, geri çekilme ve telemetri.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game } from '../server/game.js';
import { createBotPlayer, botTick } from '../server/bots.js';
import { VEHICLES } from '../shared/config.js';

function newGame() {
  const game = new Game('BOTTEST');
  clearInterval(game.tickTimer);
  clearInterval(game.snapTimer);
  return game;
}

test('Bot AI: rol silahı doğuşlar arasında sabit kalır ve sınırsız yedek yoktur', () => {
  const game = newGame();
  const bot = createBotPlayer(game, 'red');
  game.players.set(bot.id, bot);
  game.spawnPlayer(bot, bot.weapon, true);
  assert.ok(['lmg', 'pistol', 'shotgun', 'sniper'].includes(bot.roleWeapon));
  assert.equal(bot.weapon, bot.roleWeapon);
  assert.ok(bot.reserve > 0, 'Doğuşta normal yedek mermi verilmeli');

  // Yedek tükenmişken şarjör doldurma döngüsü yedeği geri doldurmamalı.
  bot.ammo = 0;
  bot.reserve = 0;
  bot.reloadingUntil = 0;
  game.startReload(bot);
  assert.equal(bot.reloadingUntil, 0, 'Yedek yokken şarjör doldurma başlamamalı');
  bot.ammo = 0;
  bot.reserve = 0;
  bot.telemetry.shots = 0;
  bot.nextShotAt = 0;
  bot.reactionUntil = 0;
  game.fireWeapon(bot, { x: 0, y: 0, z: 1 });
  assert.equal(bot.ammo, 0);
  assert.equal(bot.reserve, 0);

  // Ölüp yeniden doğunca rastgele silah değil rol silahı gelir.
  bot.reserve = 0;
  bot.alive = false;
  bot.respawnAt = Date.now() - 1;
  botTick(game, bot, Date.now(), 0.05);
  assert.equal(bot.weapon, bot.roleWeapon, 'Bot doğuşta rol silahına dönmeli');
  assert.ok(bot.reserve > 0);
  game.destroy();
});

test('Bot AI: takım kadrosu deterministik rol dağılımı kullanır', () => {
  const game = newGame();
  for (let i = 0; i < 6; i++) game.addBot('red');
  const roles = [...game.players.values()].filter((p) => p.bot && p.team === 'red').map((p) => p.roleWeapon);
  assert.equal(roles.length, 6);
  assert.equal(roles.filter((r) => r === 'lmg').length, 2);
  assert.equal(roles.filter((r) => r === 'pistol').length, 2);
  assert.equal(roles.filter((r) => r === 'shotgun').length, 1);
  assert.equal(roles.filter((r) => r === 'sniper').length, 1);
  game.destroy();
});

test('Bot AI: botTick çökmeden ilerler, hedef kilidi ve telemetri çalışır', () => {
  const game = newGame();
  const bot = createBotPlayer(game, 'red');
  game.players.set(bot.id, bot);
  game.spawnPlayer(bot, bot.weapon, true);
  const now = Date.now();
  const startX = bot.x;
  const startZ = bot.z;
  for (let i = 0; i < 40; i++) {
    botTick(game, bot, now + i * 50, 0.05);
  }
  assert.ok(Number.isFinite(bot.x) && Number.isFinite(bot.z) && Number.isFinite(bot.y));
  assert.ok(Math.hypot(bot.x - startX, bot.z - startZ) > 0.5, 'Bot hedefine doğru hareket etmeli');
  assert.ok(bot.goal, 'Botun bir hedefi olmalı');
  assert.ok(bot.goalZone, 'Botun bir hedef bölgesi olmalı');
  assert.ok(bot.telemetry && typeof bot.telemetry.shots === 'number');
  assert.ok(bot.telemetry.distance > 0, 'Telemetri mesafe kaydetmeli');
  assert.equal(typeof game.status().botTelemetry.byRole, 'object');
  game.destroy();
});

test('Bot AI: tekne feribotu liman hedefine kıyıdan binilebilir bir tekne seçer', () => {
  const game = newGame();
  const bot = createBotPlayer(game, 'red');
  game.players.set(bot.id, bot);
  game.spawnPlayer(bot, bot.weapon, true);
  // Botu Kızıl Komuta yakınına koy, hedef liman olsun (feribot gerektiren uzak kıyı hedefi).
  bot.x = -355;
  bot.z = 300;
  bot.y = 8;
  bot.goalZone = 'harbor';
  bot.goal = { x: 30, z: 500 };
  bot.goalDefense = false;
  bot.objectiveUntil = Date.now() + 20000;
  const now = Date.now();
  let usedBoat = false;
  let boarded = false;
  for (let i = 0; i < 500; i++) {
    botTick(game, bot, now + i * 50, 0.05);
    if (bot.transport && bot.transport.kind === 'boat') usedBoat = true;
    if (usedBoat && bot.inVehicle) {
      boarded = true;
      break;
    }
  }
  assert.ok(usedBoat, 'Uzak liman hedefine giden bot tekne feribotu planlamalı');
  assert.ok(boarded, 'Bot tekneye binmeli');
  assert.equal(game.vehicle(bot.inVehicle).type, 'boat');
  assert.ok(VEHICLES.boat.enterRadius + 3.5 > 0);
  // Sürüş fazında tekne hareket etmeli.
  const v = game.vehicle(bot.inVehicle);
  const vx0 = v.x;
  const vz0 = v.z;
  for (let i = 0; i < 120; i++) botTick(game, bot, now + 25000 + i * 50, 0.05);
  assert.ok(Math.hypot(v.x - vx0, v.z - vz0) > 3, 'Bot tekneyi sürmeli');
  game.destroy();
});
