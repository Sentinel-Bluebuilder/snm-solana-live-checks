// ─── NM032 S10: long-history wallets + RPC 429s, read-only discover (nodes.discover --wallet) ───
// Runs ON the Linux box against an app started by lx-app.sh, with s10-429-proxy.mjs listening.
// Points the app's RPC at the proxy, then scans three addresses WITHOUT their keys (no store write):
// the test wallet (control, 8 fundings / 6 nodes), the reporter's funding wallet (27 fund memos),
// and 9enW4x (≥1000 signatures). Records scannedTxs / fundings / found / fundedOnly / seconds per wallet.
// Usage: HOME=/tmp/nm032-lx-s10 node s10-linux.mjs --proxy http://127.0.0.1:18899 --out <dir>
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { connectCli } from './nm032-cli.mjs';

const arg = (k) => process.argv[process.argv.indexOf(`--${k}`) + 1];
const OUT = arg('out');
mkdirSync(OUT, { recursive: true });
const WALLETS = [
  { label: 'test wallet (control)', address: '7PMp37MF7sK9romNNSt6F23ff79WNwVaMwkUtpRNBfUb', expectFound: 5 },
  { label: 'reporter funding wallet', address: '96MHVHmg5EeGrdwvkaLr6yUr9nsk44v5GJgKuW3nxMsS', expectFound: null },
  { label: '9enW4x (>=1000 sigs)', address: '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj', expectFound: null },
];

const APP_LOG = path.join(process.env.HOME, '.config', 'sentinel-node-manager-solana', 'logs', 'app.log');
// The newest `find my nodes: wallet history scanned {"txs":N,"fundings":M}` line in app.log.
const lastScanLine = () => {
  const lines = readFileSync(APP_LOG, 'utf8').split('\n').filter((l) => l.includes('wallet history scanned'));
  const m = lines.at(-1)?.match(/\{.*\}/);
  return m ? JSON.parse(m[0]) : null;
};
const rec = (o) => appendFileSync(path.join(OUT, 'records.ndjson'), `${JSON.stringify({ at: new Date().toISOString(), ...o })}\n`);
const cli = await connectCli();
const set = await cli.call(`settings.set --json ${JSON.stringify(JSON.stringify({ rpcUrls: [arg('proxy')] }))}`);
rec({ kind: 'settings', rpcUrls: set?.rpcUrls });
console.log('rpcUrls', JSON.stringify(set?.rpcUrls));
const listBefore = (await cli.call('nodes.list')).length;
let fail = 0;
for (const w of WALLETS) {
  const t0 = Date.now();
  let r;
  try {
    r = await cli.call(`nodes.discover --wallet ${w.address}`, 1_800_000);
  } catch (err) {
    fail++;
    rec({ kind: 'discover', ...w, error: err.message, seconds: (Date.now() - t0) / 1000 });
    console.log(`FAIL ${w.label}: ${err.message}`);
    continue;
  }
  const seconds = Math.round((Date.now() - t0) / 1000);
  // Result: { found: DiscoveredNode[], fundedOnly, alreadyManaged, scannedTxs }; fundings only in app.log.
  const found = r.found.length;
  const fundings = lastScanLine()?.fundings;
  const noPda = r.found.filter((d) => !d.nodePda).map((d) => d.moniker);
  const checks = [
    [w.expectFound == null || found >= w.expectFound, `found ${found} >= ${w.expectFound}`],
    [noPda.length === 0, `every found entry has a nodePda (missing: ${noPda.join(',') || 'none'})`],
    [fundings == null || found + r.fundedOnly <= fundings, `found + fundedOnly = ${found + r.fundedOnly} <= fundings ${fundings}`],
    [r.alreadyManaged === 0, `alreadyManaged = ${r.alreadyManaged} (read-only scan)`],
  ];
  const ok = checks.every(([c]) => c);
  if (!ok) fail++;
  rec({ kind: 'discover', ...w, seconds, fundings, checks: checks.map(([c, t]) => `${c ? 'ok' : 'FAIL'} ${t}`), result: r });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${w.label}: ${seconds} s, scannedTxs=${r.scannedTxs}, fundings=${fundings}, found=${found}, fundedOnly=${r.fundedOnly}`);
  for (const [c, t] of checks) if (!c) console.log(`   FAIL ${t}`);
}
const listAfter = (await cli.call('nodes.list')).length;
const discovered = (await cli.call('nodes.discovered')).length;
const noWrite = listAfter === listBefore && discovered === 0;
if (!noWrite) fail++;
console.log(`${noWrite ? 'PASS' : 'FAIL'} read-only: nodes.list ${listBefore} → ${listAfter}, nodes.discovered ${discovered} (expect unchanged, 0)`);
rec({ kind: 'read-only', listBefore, listAfter, discovered });
cli.close();
process.exit(fail === 0 ? 0 : 1);
