// ─── NM032 S4: host stopped → its nodes stay listed (not answering), nothing lost; host back → full control ───
// Runs ON the Win11 box. NMI stops/starts nm032-host-2 (az vm stop, ledgered); this script only observes.
//   node s4-box.mjs --phase down --fixture C:\nm032\fixture.json --out <dir>   (host-2 stopped)
//   node s4-box.mjs --phase up   --fixture C:\nm032\fixture.json --out <dir>   (host-2 running again)
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { connectCli, sleep } from './nm032-cli.mjs';

const arg = (k) => process.argv[process.argv.indexOf(`--${k}`) + 1];
const OUT = arg('out');
const PHASE = arg('phase');
mkdirSync(OUT, { recursive: true });
const fx = JSON.parse(readFileSync(arg('fixture'), 'utf8'));
const H2 = fx.hosts.h2.host;
let fail = 0;
const step = (ok, msg, data) => {
  if (!ok) fail++;
  const line = `${new Date().toISOString()} ${ok ? 'PASS' : 'FAIL'} ${msg}`;
  console.log(line);
  appendFileSync(path.join(OUT, 'steps.md'), `- ${line}\n`);
  if (data !== undefined) appendFileSync(path.join(OUT, 'records.ndjson'), `${JSON.stringify({ at: new Date().toISOString(), phase: PHASE, msg, data })}\n`);
};

const cli = await connectCli();
const h2Rows = (l) => l.filter((n) => n.sshHost === H2 || n.host === H2 || n.moniker.startsWith('nm032-h2'));
if (PHASE === 'down') {
  await cli.call('nodes.refresh').catch((err) => console.log(`nodes.refresh: ${err.message}`));
  await sleep(45_000); // one status poll against the stopped host
  const l = await cli.call('nodes.list');
  const h2 = h2Rows(l);
  step(l.length === 5, `S4 down: list still ${l.length} rows (nothing dropped)`, l.map((n) => `${n.moniker}:${n.status}`));
  step(h2.length === 2 && h2.every((n) => n.status !== 'online'), `S4 down: host-2 rows ${h2.map((n) => `${n.moniker}:${n.status}`).join(' ')} (not online)`);
  const others = l.filter((n) => !h2.includes(n));
  step(others.every((n) => n.status === 'online'), `S4 down: other hosts unaffected ${others.map((n) => `${n.moniker}:${n.status}`).join(' ')}`);
  const r = await cli.call('nodes.discover', 600_000);
  step((r.found?.length ?? 0) === 0 && (await cli.call('nodes.list')).length === 5, `S4 down: discover adds nothing (found ${r.found?.length}, alreadyManaged ${r.alreadyManaged})`);
  const servers = await cli.call('nodes.recoveryServers');
  step(true, `S4 down: recoveryServers ${JSON.stringify(servers)}`);
} else {
  let h2 = [];
  for (let i = 0; i < 20; i++) {
    await sleep(15_000);
    h2 = h2Rows(await cli.call('nodes.list'));
    if (h2.length === 2 && h2.every((n) => n.status === 'online')) break;
  }
  step(h2.length === 2 && h2.every((n) => n.status === 'online'), `S4 up: host-2 rows back online without a prompt (saved login): ${h2.map((n) => `${n.moniker}:${n.status}`).join(' ')}`);
  const n = h2.find((x) => x.moniker === 'nm032-h2-b');
  const r = await cli.call(`nodes.restart ${n.id}`, 600_000);
  await sleep(20_000);
  const after = (await cli.call('nodes.list')).find((x) => x.id === n.id);
  step(after?.status === 'online', `S4 up: full control, restart nm032-h2-b → ${String(JSON.stringify(r)).slice(0, 60)}, status ${after?.status}`);
}
cli.close();
console.log(fail === 0 ? `S4 ${PHASE} PASS` : `S4 ${PHASE} FAIL (${fail})`);
process.exit(fail === 0 ? 0 : 1);
