// ─── NM032 diagnosis: sample the app's CPU while one remote deploy tries to connect ───
// Starts one deploy (h1, pre-funding stage only), samples every app process's CPU seconds
// each second for 30 s via PowerShell, cancels the job, prints the per-process CPU delta.
// No funds move: the deploy is cancelled as soon as it leaves the "connecting" phase.
// Usage: node deploy-stall-probe.mjs --fixture C:\nm032\fixture.json [--host h1]
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { connectCli, sleep } from './nm032-cli.mjs';

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1] : d;
};
const fixture = JSON.parse(readFileSync(arg('fixture'), 'utf8'));
const c = fixture.hosts[arg('host', 'h1')];
const auth = c.keyFile ? ` --ssh-key-file ${c.keyFile}` : ` --ssh-password ${c.password}`;

const sample = () => {
  const out = execFileSync('powershell', ['-NoProfile', '-Command',
    "Get-Process | Where-Object { $_.Path -like '*sentinel-node-manager-solana*' } | ForEach-Object { \"$($_.Id) $([math]::Round($_.CPU,2)) $($_.Responding)\" }"], { encoding: 'utf8' });
  return Object.fromEntries(out.trim().split(/\r?\n/).map((l) => l.trim().split(' ')).map(([id, cpu, resp]) => [id, { cpu: Number(cpu), resp }]));
};

const cli = await connectCli();
const before = sample();
const t0 = Date.now();
const started = await cli.call(`deploy.start --target remote --moniker nm032-probe --gb 0.002 --hr 0.001 --service wireguard --port 41030 --ssh-host ${c.host} --ssh-user ${c.user || 'root'}${auth} --host ${c.host}`, 60_000);
const rows = [];
let last = before;
for (let i = 0; i < 30; i++) {
  await sleep(1000);
  const now = sample();
  const st = await cli.call(`deploy.status ${started.jobId}`);
  const deltas = Object.entries(now).map(([id, v]) => `${id}:${(v.cpu - (last[id]?.cpu ?? v.cpu)).toFixed(2)}${v.resp === 'False' ? '!' : ''}`).join(' ');
  rows.push(`t+${((Date.now() - t0) / 1000).toFixed(0)}s ${st?.phase ?? '?'} ${deltas}`);
  last = now;
  if (st && ['error', 'done', 'cancelled'].includes(st.phase)) break;
  // SSH proven → stop BEFORE funding. (2026-11-22: without this the probe ran to "done"
  // and deployed a real node, nm032-probe; it was removed afterwards.)
  if (st && st.phase !== 'connecting') {
    rows.push(`t+${((Date.now() - t0) / 1000).toFixed(0)}s past connecting (${st.phase}) → cancelling before funding`);
    break;
  }
}
const cancelled = await cli.call(`deploy.cancel ${started.jobId}`).catch((err) => `cancel failed: ${err.message}`);
cli.close();
console.log(rows.join('\n'));
console.log(`cancel=${cancelled}`);
const total = Object.entries(last).map(([id, v]) => `${id}:${(v.cpu - (before[id]?.cpu ?? v.cpu)).toFixed(2)}s`).join(' ');
console.log(`total CPU per process over the probe: ${total}  ("!" = window not responding)`);
