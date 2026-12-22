// Kullanım: node tests/playtest/play.mjs --name=KizilAjan --team=red --weapon=lmg --seconds=180
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlaytestClient } from './client.mjs';
import { Autopilot } from './autopilot.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const resultsDir = path.join(__dirname, 'results');
fs.mkdirSync(resultsDir, { recursive: true });

function arg(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : fallback;
}

const name = arg('name', 'Ajan');
const team = arg('team', 'red');
const weapon = arg('weapon', 'pistol');
const seconds = Number(arg('seconds', '120'));
const style = arg('style', 'capture');
const useVehicles = arg('vehicles', '1') !== '0';
const verbose = arg('verbose', '1') !== '0';
const room = arg('room', 'ADA-01');
const url = arg('url', `ws://127.0.0.1:3000/ws?room=${room}`);
const chatAt = Number(arg('chatAt', '4000'));
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const logPath = path.join(resultsDir, `${name}-${stamp}.log`);

const client = new PlaytestClient({
  name, team, weapon, url, verbose, logPath,
});

client.on('zone', (ev) => {
  if (verbose) console.log(`  >> BÖLGE ${ev.id} -> ${ev.owner}`);
});
client.on('death', (ev) => {
  if (verbose) console.log(`  >> ÖLÜM by=${ev.by} weapon=${ev.weapon}`);
});

const autopilot = new Autopilot({ style, useVehicles, chatAt, label: name });

console.log(`[play] ${name} (${team}, ${weapon}) bağlanıyor: ${url}`);
try {
  await client.connect();
} catch (err) {
  console.error(`[play] Bağlantı hatası: ${err && err.message ? err.message : err}`);
  process.exit(1);
}
client.start(autopilot);

const heartbeat = setInterval(() => {
  const me = client.myPlayer();
  const you = client.you || {};
  const zones = client.zones.reduce((acc, z) => {
    acc[z.owner || 'neutral'] = (acc[z.owner || 'neutral'] || 0) + 1;
    return acc;
  }, {});
  const enemy = client.nearestEnemy(120);
  console.log(JSON.stringify({
    t: 'heartbeat',
    name,
    pos: { x: Math.round(client.pos.x), z: Math.round(client.pos.z) },
    hp: you.hp,
    alive: client.alive,
    mode: autopilot.mode,
    goal: autopilot.goalZoneId,
    enemy: enemy ? { name: enemy.name, d: Math.round(Math.hypot(enemy.x - client.pos.x, enemy.z - client.pos.z)) } : null,
    zones,
    score: client.match?.scores,
    kills: you.kills,
    deaths: you.deaths,
    shots: client.stats.shots,
    damage: client.stats.damage,
    mePos: me ? { x: Math.round(me.x), z: Math.round(me.z) } : null,
  }));
}, 15000);

function finish(why = 'timer') {
  clearInterval(heartbeat);
  client.stop();
  const summary = { ...client.summary(), finishReason: why, logPath };
  const outPath = path.join(resultsDir, `${name}-${stamp}.json`);
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));
  console.log('=== ÖZET ===');
  console.log(JSON.stringify(summary, null, 2));
  console.log(`[play] özet: ${outPath}`);
  client.close();
  setTimeout(() => process.exit(0), 300);
}

setTimeout(() => finish('timer'), Math.max(5000, seconds * 1000));
process.on('SIGINT', () => finish('sigint'));
