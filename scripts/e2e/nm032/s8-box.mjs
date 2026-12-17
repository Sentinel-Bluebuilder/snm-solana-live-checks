// ─── NM032 S8: no wipe, no duplicates — discover ×3 + wallet re-import + Reconnect, then restart ───
// Runs ON the Win11 box: node C:\nm032\s8-box.mjs --fixture C:\nm032\fixture.json --key C:\nm032\nmt-test.json --out <dir>
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { connectCli, sleep } from './nm032-cli.mjs';

const arg = (k) => process.argv[process.argv.indexOf(`--${k}`) + 1];
const OUT = arg('out');
mkdirSync(OUT, { recursive: true });
const fx = JSON.parse(readFileSync(arg('fixture'), 'utf8'));
const LOG = path.join(process.env.APPDATA, 'sentinel-node-manager-solana', 'logs', 'app.log');
let fail = 0;
const step = (ok, msg) => {
  if (!ok) fail++;
  const line = `${new Date().toISOString()} ${ok ? 'PASS' : 'FAIL'} ${msg}`;
  console.log(line);
  appendFileSync(path.join(OUT, 'steps.md'), `- ${line}\n`);
};
const ids = (list) => list.map((n) => n.id).sort().join(',');
const storeNodes = () => JSON.parse(execFileSync(process.execPath, ['C:\\nm032\\s12-check-store.mjs', '--expect', '5'], { encoding: 'utf8' })).store.nodes;

let cli = await connectCli();
const before = await cli.call('nodes.list');
const idsBefore = ids(before);
step(before.length === 5, `S8 start: ${before.length} rows`);

for (let i = 1; i <= 3; i++) {
  const r = await cli.call('nodes.discover', 600_000);
  const l = await cli.call('nodes.list');
  step(l.length === 5 && ids(l) === idsBefore && (r.found?.length ?? 0) === 0, `S8 discover #${i}: rows ${l.length}, ids unchanged ${ids(l) === idsBefore}, found ${r.found?.length}, alreadyManaged ${r.alreadyManaged}`);
}
const w = await cli.call(`wallet.importKey --file ${arg('key')}`);
await sleep(3000);
let l = await cli.call('nodes.list');
step(l.length === 5 && ids(l) === idsBefore, `S8 wallet re-import (${w?.address?.slice(0, 8)}…): rows ${l.length}, ids unchanged ${ids(l) === idsBefore}`);
const h1 = fx.hosts.h1;
const a = await cli.call(`nodes.adopt --ssh-host ${h1.host} --ssh-user ${h1.user} --ssh-password ${h1.password} --remember`, 600_000);
l = await cli.call('nodes.list');
step(l.length === 5 && ids(l) === idsBefore, `S8 Reconnect host-1 again (${a?.outcome}): rows ${l.length}, ids unchanged ${ids(l) === idsBefore}`);
step(storeNodes() === 5, `S8 store.json holds ${storeNodes()} nodes`);
cli.close();

execFileSync('powershell', ['-NoProfile', '-Command', "Get-Process | Where-Object { $_.Path -like '*sentinel-node-manager-solana*' } | ForEach-Object { Stop-Process -Id $_.Id -Force }; Start-Sleep 4; Start-ScheduledTask NM032App"]);
for (let i = 0; i < 60; i++) {
  await sleep(3000);
  try { cli = await connectCli(); break; } catch (err) { if (i === 59) throw err; }
}
await sleep(5000);
l = await cli.call('nodes.list');
const loaded = readFileSync(LOG, 'utf8').split('\n').filter((x) => x.includes('store loaded')).at(-1);
step(l.length === 5 && ids(l) === idsBefore && /"nodes":5/.test(loaded ?? ''), `S8 after restart: rows ${l.length}, ids unchanged ${ids(l) === idsBefore}; app.log: ${loaded?.slice(0, 120)}`);
cli.close();
console.log(fail === 0 ? 'S8 PASS' : `S8 FAIL (${fail})`);
process.exit(fail === 0 ? 0 : 1);
