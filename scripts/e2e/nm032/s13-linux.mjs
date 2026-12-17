// ─── NM032 S13 control: v0.3.1 with an empty store + the test wallet must NOT recover the nodes ───
// Runs ON the Linux box against an app started by lx-app.sh (fresh HOME = empty store). The wallet owns
// 5 live nodes on chain; v0.3.1 has no discovery, so the list must stay at 0 and the recovery commands
// must be unknown. If this "recovers", the S1 test is not testing the fix.
// Usage: HOME=/tmp/nm032-lx-s13 node s13-linux.mjs --key <test key> --out <dir>
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { connectCli, sleep } from './nm032-cli.mjs';

const arg = (k) => process.argv[process.argv.indexOf(`--${k}`) + 1];
const OUT = arg('out');
mkdirSync(OUT, { recursive: true });
let fail = 0;
const step = (ok, msg) => {
  if (!ok) fail++;
  const line = `${new Date().toISOString()} ${ok ? 'PASS' : 'FAIL'} ${msg}`;
  console.log(line);
  appendFileSync(path.join(OUT, 'steps.md'), `- ${line}\n`);
};

const cli = await connectCli();
const ver = await cli.call('version').catch((err) => ({ err: err.message }));
step(true, `S13 app version ${JSON.stringify(ver).slice(0, 120)}`);
const w = await cli.call(`wallet.importKey --file ${arg('key')}`);
step(String(w?.address ?? '').startsWith('7PMp37'), `S13 wallet imported ${String(w?.address).slice(0, 8)}… (owns 5 live nodes on chain)`);
const l0 = await cli.call('nodes.list');
step(l0.length === 0, `S13 nodes.list right after import = ${l0.length}`);
for (const cmd of ['nodes.discover', 'nodes.adopt --ssh-host 20.98.93.220 --ssh-user x --ssh-password x', 'nodes.recoveryServers']) {
  const r = await cli.call(cmd, 120_000).then((v) => ({ ok: v }), (err) => ({ err: err.message }));
  step(Boolean(r.err) && /unknown command/i.test(r.err), `S13 ${cmd.split(' ')[0]} → ${String(r.err ?? JSON.stringify(r.ok)).slice(0, 100)}`);
}
await sleep(60_000); // a start-up sync, if any, has had time to run
const l1 = await cli.call('nodes.list');
step(l1.length === 0, `S13 nodes.list after 60 s = ${l1.length} (control: rc5+ found 5–6 with PDAs)`);
cli.close();
console.log(fail === 0 ? 'S13 control PASS (v0.3.1 recovers nothing)' : `S13 FAIL (${fail})`);
process.exit(fail === 0 ? 0 : 1);
