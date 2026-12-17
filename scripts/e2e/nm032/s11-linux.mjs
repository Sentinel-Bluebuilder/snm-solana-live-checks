// ─── NM032 S11: Linux RC headless via the CLI server — discover, then adopt host-1 ───
// Runs ON the Linux box against an app started by lx-app.sh (throwaway HOME). Read-only for the chain:
// imports the test wallet, scans, adopts host-1 WITHOUT --remember, lists, and exits. The caller stops the
// app right after (lx-app.sh stop), so the Win11 app stays the only manager of these nodes.
// Usage: HOME=/tmp/nm032-lx-s11 node s11-linux.mjs --key <test wallet key> --h1 <h1.json {host,user,password}> --out <dir>
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { connectCli, sleep } from './nm032-cli.mjs';

const arg = (k) => process.argv[process.argv.indexOf(`--${k}`) + 1];
const OUT = arg('out');
mkdirSync(OUT, { recursive: true });
const h1 = JSON.parse(readFileSync(arg('h1'), 'utf8'));
const TEST_WALLET = '7PMp37MF7sK9romNNSt6F23ff79WNwVaMwkUtpRNBfUb';
// S0 records: host-1 nodes and the full PDA map (h3-b is being removed on the Win11 box, so it may be gone).
const S0 = {
  'nm032-h1-a': { pda: 'CHsfwv2o2AhgpLcedv51XyisYeBAHmzzyCfWFWCpMPGQ', id: 'c2428dd3-f36f-40db-bd26-997e8948d004' },
  'nm032-h1-b': { pda: '4DGXeuUvESmKeHsUgEQiXLQtb2zfiYGHK5L3QzKp81jc', id: '0d42b7fd-becb-436c-a4e6-761a8577aac6' },
  'nm032-h2-a': { pda: '6DcDoJFyG3wm44frSxLchmyyHrywCfEt56C9Sf3oPcxe' },
  'nm032-h2-b': { pda: '4C1KYC7MbMvfqLg49eUW1Ya8evkZLbNEErLCN4fF8BV8' },
  'nm032-h3-a': { pda: 'GQairLxF6BJmrvwjtiErLs7zzDdSR2rdM7JvxNqtnR8' },
  'nm032-h3-b': { pda: '4BSzRCbeJwSLwWYuXF8LRLFDehfEQD4jQgtr9WmoQtEn' },
};

let fail = 0;
const step = (ok, msg, data) => {
  if (!ok) fail++;
  const line = `${new Date().toISOString()} ${ok ? 'PASS' : 'FAIL'} ${msg}`;
  console.log(line);
  appendFileSync(path.join(OUT, 'steps.md'), `- ${line}\n`);
  if (data !== undefined) appendFileSync(path.join(OUT, 'records.ndjson'), `${JSON.stringify({ at: new Date().toISOString(), msg, data })}\n`);
};

const cli = await connectCli();
const w = await cli.call(`wallet.importKey --file ${arg('key')}`);
step(w?.address === TEST_WALLET, `S11 wallet imported (${w?.address})`);

const t0 = Date.now();
await cli.call('nodes.discover', 600_000);
const found = (await cli.call('nodes.discovered')).filter((d) => !d.noNodeOnChain);
const wrong = found.filter((d) => S0[d.moniker]?.pda !== d.nodePda);
const stray = found.filter((d) => /probe|cancel/.test(d.moniker));
step(found.length >= 5 && wrong.length === 0 && stray.length === 0,
  `S11 discover: ${found.length} found in ${Math.round((Date.now() - t0) / 1000)} s, PDA mismatches ${wrong.length}, probe/cancel listed ${stray.length}`,
  found.map((d) => ({ moniker: d.moniker, pda: d.nodePda, host: d.host })));

const r = await cli.call(`nodes.adopt --ssh-host ${h1.host} --ssh-user ${h1.user} --ssh-password ${h1.password}`, 600_000);
step(r?.outcome === 'reconnected', `S11 adopt host-1 → ${r?.outcome}`, { outcome: r?.outcome, nodes: r?.nodes ?? r?.recovered });
await sleep(3000);
const list = await cli.call('nodes.list');
for (const m of ['nm032-h1-a', 'nm032-h1-b']) {
  const n = list.find((x) => x.moniker === m);
  step(n && n.nodePda === S0[m].pda && n.id === S0[m].id, `S11 ${m}: id ${n?.id} pda ${n?.nodePda}`);
}
const logins = await cli.call('logins.list');
step(logins.length === 0, `S11 no login remembered (adopt ran without --remember): ${logins.length}`);
cli.close();
console.log(fail === 0 ? 'S11 PASS' : `S11 FAIL (${fail})`);
process.exit(fail === 0 ? 0 : 1);
