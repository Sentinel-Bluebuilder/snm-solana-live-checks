// ─── NM032 S0 steps 7–8: the reporter's exact steps after the wipe (v0.3.0) ───
// Runs ON the box next to the reopened app. Re-import the wallet → log out → log in again
// (import) → list still empty and store.json now SAVED blank over the old one → redeploy on
// an old host/port → must fail "ports in use" before any funding.
// Usage: node s0-reporter.mjs --fixture C:\nm032\fixture.json --out C:\nm032\evidence\S0-v0.3.0
import { appendFileSync, copyFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { connectCli, sleep } from './nm032-cli.mjs';

const arg = (k) => process.argv[process.argv.indexOf(`--${k}`) + 1];
const fixture = JSON.parse(readFileSync(arg('fixture'), 'utf8'));
const OUT = arg('out');
const USER_DATA = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'sentinel-node-manager-solana');
const step = (t) => {
  const line = `${new Date().toISOString()} ${t}`;
  console.log(line);
  appendFileSync(path.join(OUT, 'steps.md'), `- ${line}\n`);
};
const storeState = () => execFileSync(process.execPath, ['C:\\nm032\\s12-check-store.mjs', '--expect', '0'], { encoding: 'utf8' }).trim();
const storeStateSafe = () => {
  try {
    return storeState();
  } catch (err) {
    return (err.stdout || '').toString().trim() || `check failed: ${err.message}`;
  }
};

const cli = await connectCli();
let fail = 0;
const expect = (cond, msg) => {
  if (!cond) fail++;
  step(`${cond ? 'OK  ' : 'FAIL'} ${msg}`);
};

step('S0 step 7: reporter re-imports the wallet');
const w1 = await cli.call(`wallet.importKey --file ${fixture.keyfile}`);
expect(w1?.address === '7PMp37MF7sK9romNNSt6F23ff79WNwVaMwkUtpRNBfUb', `wallet back: ${w1?.address}`);
await sleep(3000);
let list = await cli.call('nodes.list');
expect(list.length === 0, `node list after re-import = ${list.length} (bug: expected 0)`);
step(`store after re-import: ${storeStateSafe()}`);

step('reporter logs out and back in');
await cli.call('wallet.logout');
await sleep(2000);
const w2 = await cli.call(`wallet.importKey --file ${fixture.keyfile}`);
expect(w2?.address === w1?.address, `logged in again as ${w2?.address}`);
await sleep(3000);
list = await cli.call('nodes.list');
expect(list.length === 0, `node list after logout/login = ${list.length} (bug: expected 0)`);
const after = storeStateSafe();
step(`store after logout/login: ${after}`);
expect(/"parses":true/.test(after) && /"nodes":0/.test(after), 'store.json now SAVED blank (parses, 0 nodes) = the old list is overwritten');
copyFileSync(path.join(USER_DATA, 'store.json'), path.join(OUT, '03-store-saved-blank.json'));

step('S0 step 8: redeploy on an old host + port (h1:41000)');
try {
  execFileSync('powershell', ['-NoProfile', '-Command', 'Start-ScheduledTask NM032Min'], { stdio: 'ignore' });
} catch (err) {
  step(`WARN minimize failed: ${err.message}`);
}
const h1 = fixture.hosts.h1;
const started = await cli.call(`deploy.start --target remote --moniker nm032-redeploy --gb 0.002 --hr 0.001 --service wireguard --port 41000 --ssh-host ${h1.host} --ssh-user ${h1.user} --ssh-password ${h1.password} --host ${h1.host}`, 120_000);
let st;
for (let i = 0; i < 60; i++) {
  await sleep(3000);
  st = await cli.call(`deploy.status ${started.jobId}`);
  if (st && ['error', 'done', 'cancelled'].includes(st.phase)) break;
  if (st && /fund/i.test(st.phase)) {
    await cli.call(`deploy.cancel ${started.jobId}`);
    step(`FAIL redeploy reached funding (${st.phase}); cancelled`);
    break;
  }
}
const msg = `${st?.phase}: ${(st?.log || st?.message || '').replaceAll(h1.password, '***').slice(0, 300)}`;
expect(st?.phase === 'error' && /already in use|ports? in use/i.test(msg), `redeploy refused before funding → ${msg}`);
cli.close();
step(fail === 0 ? 'S0 steps 7–8: bug reproduced as the reporter saw it' : `S0 steps 7–8: ${fail} check(s) did not match`);
process.exit(fail === 0 ? 0 : 1);
