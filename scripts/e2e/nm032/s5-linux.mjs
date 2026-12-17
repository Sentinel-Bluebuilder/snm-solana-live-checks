// ─── NM032 S5: host key changed → Reconnect refused, nothing adopted; forget key → Reconnect ok ───
// Runs ON the Linux box against an app started by lx-app.sh whose known-hosts.json was seeded (before start)
// with a FAKE fingerprint for host-1 — a throwaway entry in this run's HOME, never host-1's real key and never
// a change on the server. Steps: adopt h1 → host-key-changed + 0 nodes; ssh.forgetHostKey; adopt h1 → 2 nodes,
// known-hosts.json now holds a different (real) fingerprint.
// Usage: HOME=/tmp/nm032-lx-s5 node s5-linux.mjs --key <test key> --h1 <h1.json> --fake <seeded sha256> --out <dir>
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { connectCli, sleep } from './nm032-cli.mjs';

const arg = (k) => process.argv[process.argv.indexOf(`--${k}`) + 1];
const OUT = arg('out');
mkdirSync(OUT, { recursive: true });
const h1 = JSON.parse(readFileSync(arg('h1'), 'utf8'));
const FAKE = arg('fake');
const USER_DATA = path.join(process.env.HOME, '.config', 'sentinel-node-manager-solana');
const knownH1 = () => JSON.parse(readFileSync(path.join(USER_DATA, 'known-hosts.json'), 'utf8'))[`${h1.host}:22`]?.sha256;
const adopt = `nodes.adopt --ssh-host ${h1.host} --ssh-user ${h1.user} --ssh-password ${h1.password}`;

let fail = 0;
const step = (ok, msg) => {
  if (!ok) fail++;
  const line = `${new Date().toISOString()} ${ok ? 'PASS' : 'FAIL'} ${msg}`;
  console.log(line);
  appendFileSync(path.join(OUT, 'steps.md'), `- ${line}\n`);
};

const cli = await connectCli();
step(knownH1() === FAKE, `S5 precondition: known-hosts.json holds the seeded fake key for ${h1.host}:22`);
await cli.call(`wallet.importKey --file ${arg('key')}`);
await cli.call('nodes.discover', 600_000);

const r1 = await cli.call(adopt, 600_000);
const list1 = await cli.call('nodes.list');
step(r1?.outcome === 'host-key-changed', `S5 adopt with a changed host key → ${r1?.outcome}`);
step(list1.length === 0, `S5 nothing adopted: nodes.list = ${list1.length}`);
step(knownH1() === FAKE, 'S5 stored fingerprint left as it was (not silently replaced)');
const logText = readFileSync(path.join(USER_DATA, 'logs', 'app.log'), 'utf8');
step(logText.includes(FAKE), 'S5 app.log names the stored fingerprint (both keys logged for an out-of-band check)');

await cli.call(`ssh.forgetHostKey --host ${h1.host} --port 22`);
await sleep(1000);
const r2 = await cli.call(adopt, 600_000);
await sleep(3000);
const list2 = await cli.call('nodes.list');
const real = knownH1();
step(r2?.outcome === 'reconnected' && list2.length === 2, `S5 after ssh.forgetHostKey → ${r2?.outcome}, nodes.list = ${list2.length}`);
step(Boolean(real) && real !== FAKE, `S5 known-hosts.json now holds the real key (${real ? `${real.slice(0, 12)}…` : 'none'})`);
cli.close();
console.log(fail === 0 ? 'S5 PASS' : `S5 FAIL (${fail})`);
process.exit(fail === 0 ? 0 : 1);
