// ─── NM032 S7: remembered logins on/off across restarts + no plaintext secrets at rest ───
// Runs ON the Win11 box (node C:\nm032\s7-box.mjs --fixture C:\nm032\fixture.json --out <dir>).
// Restarts the app through the NM032App task (exact PIDs stopped), so the app is never a child of this ssh session.
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { connectCli, sleep } from './nm032-cli.mjs';

const arg = (k) => process.argv[process.argv.indexOf(`--${k}`) + 1];
const OUT = arg('out');
mkdirSync(OUT, { recursive: true });
const fx = JSON.parse(readFileSync(arg('fixture'), 'utf8'));
const USER_DATA = path.join(process.env.APPDATA, 'sentinel-node-manager-solana');
const H1 = fx.hosts.h1.host;

let fail = 0;
const step = (ok, msg, data) => {
  if (!ok) fail++;
  const line = `${new Date().toISOString()} ${ok ? 'PASS' : 'FAIL'} ${msg}`;
  console.log(line);
  appendFileSync(path.join(OUT, 'steps.md'), `- ${line}\n`);
  if (data !== undefined) appendFileSync(path.join(OUT, 'records.ndjson'), `${JSON.stringify({ at: new Date().toISOString(), msg, data })}\n`);
};
const ps = (cmd) => execFileSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8' });

async function restartApp() {
  ps("Get-Process | Where-Object { $_.Path -like '*sentinel-node-manager-solana*' } | ForEach-Object { Stop-Process -Id $_.Id -Force }");
  await sleep(4000);
  ps('Start-ScheduledTask NM032App');
  for (let i = 0; i < 60; i++) {
    await sleep(3000);
    try {
      const c = await connectCli();
      await sleep(15_000); // let start-up apply saved logins and run one status poll
      return c;
    } catch (err) {
      if (i === 59) throw new Error(`app did not come back: ${err.message}`);
    }
  }
  throw new Error('unreachable');
}

// Per host: connected (a usable login in memory) from nodes.recoveryServers.
async function hostState(cli) {
  const servers = await cli.call('nodes.recoveryServers');
  const list = await cli.call('nodes.list');
  return {
    connected: Object.fromEntries(servers.map((s) => [s.host, s.connected])),
    nodes: list.map((n) => `${n.moniker}:${n.status}`),
    logins: (await cli.call('logins.list')).map((l) => `${l.host}:${l.method}`),
  };
}

const adoptH1 = (remember) =>
  `nodes.adopt --ssh-host ${H1} --ssh-user ${fx.hosts.h1.user} --ssh-password ${fx.hosts.h1.password}${remember ? ' --remember' : ''}`;

// --scan-only: skip the restart steps (already run) and do only the at-rest scan.
const SCAN_ONLY = process.argv.includes('--scan-only');
if (!SCAN_ONLY) await loginSteps();

async function loginSteps() {
let cli = await restartApp();
let st = await hostState(cli);
step(Object.values(st.connected).every(Boolean) && st.logins.length === 3, 'S7.1 remember ON → after restart all 3 hosts connected, no prompt', st);

await cli.call(`logins.forget --ssh-host ${H1}`);
cli.close();
cli = await restartApp();
st = await hostState(cli);
step(st.connected[H1] === false && Object.entries(st.connected).filter(([h]) => h !== H1).every(([, c]) => c),
  'S7.2 forget host-1 → after restart host-1 not connected (view-only), host-2/3 still connected', st);

const r1 = await cli.call(adoptH1(false), 600_000);
st = await hostState(cli);
step(r1?.outcome === 'reconnected' && st.connected[H1] === true && !st.logins.some((l) => l.startsWith(H1)),
  'S7.3 reconnect host-1 with remember OFF → connected now, no saved login', { outcome: r1?.outcome, ...st });
cli.close();
cli = await restartApp();
st = await hostState(cli);
step(st.connected[H1] === false, 'S7.3 remember OFF → after restart host-1 view-only again', st);

const r2 = await cli.call(adoptH1(true), 600_000);
st = await hostState(cli);
step(r2?.outcome === 'reconnected' && st.logins.length === 3, 'S7.4 reconnect host-1 with remember ON → restored, 3 saved logins', st);
cli.close();
}

// At rest: no test password appears in any file of the app's data folder (logs included); positive control = a moniker.
const files = [];
const walk = (d) => {
  for (const name of readdirSync(d)) {
    const p = path.join(d, name);
    if (statSync(p).isDirectory()) walk(p);
    else files.push(p);
  }
};
walk(USER_DATA);
const secrets = [fx.hosts.h1.password, fx.hosts.h3.password, fx.hosts.h3.wrongPassword].filter(Boolean);
let secretHits = 0;
let monikerHits = 0;
const locked = [];
for (const f of files) {
  let text;
  try {
    text = readFileSync(f).toString('latin1');
  } catch (err) {
    // Chromium keeps a few profile files (cookies/LOCK/leveldb) open exclusively while the app runs.
    if (err.code !== 'EBUSY' && err.code !== 'EPERM') throw err;
    locked.push(path.relative(USER_DATA, f));
    continue;
  }
  for (const s of secrets) if (text.includes(s)) { secretHits++; console.log(`secret found in ${f}`); }
  if (text.includes('nm032-h1-a')) monikerHits++;
}
step(secretHits === 0 && monikerHits > 0,
  `S7.5 at rest: ${files.length - locked.length} of ${files.length} files scanned, test passwords found ${secretHits} times (positive control: moniker in ${monikerHits} files); locked by the running app: ${locked.join(', ') || 'none'}`);
console.log(fail === 0 ? 'S7 PASS' : `S7 FAIL (${fail})`);
process.exit(fail === 0 ? 0 : 1);
