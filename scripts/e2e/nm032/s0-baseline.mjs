// ─── NM032 S0 steps 1–4: build the fixture on the installed build (v0.3.0 for S0) ───
// Runs ON the Windows box next to the running app (CLI server on). Imports TEST_KEYFILE,
// deploys the 6 fixture nodes sequentially over SSH, starts the 7th and cancels it right
// after its funding tx, then snapshots store.json. Steps 5–9 (hard-kill, zero the file,
// reporter's UI steps, "ports in use") are manual with screenshots: see SCENARIOS.md.
//
// Usage: node s0-baseline.mjs --fixture C:\nm032\fixture.json --out C:\nm032\evidence\S0-v0.3.0
// fixture.json (NOT committed; holds logins):
//   { "keyfile": "C:\\nm032\\nmt-test.json",
//     "hosts": { "h1": { "host": "1.2.3.4", "user": "root", "password": "…" },
//                "h2": { "host": "…", "user": "root", "keyFile": "C:\\nm032\\h2.pem" },
//                "h3": { "host": "…", "user": "root", "password": "…(different)" } } }

import { copyFileSync, existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { connectCli, sleep } from './nm032-cli.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, v, i, a) => (v.startsWith('--') ? [...acc, [v.slice(2), a[i + 1]]] : acc), []),
);
if (!args.fixture || !args.out) {
  console.error('usage: s0-baseline.mjs --fixture <fixture.json> --out <evidence dir>');
  process.exit(2);
}
const fixture = JSON.parse(readFileSync(args.fixture, 'utf8'));
const OUT = args.out;
mkdirSync(OUT, { recursive: true });
const TX_GAP_MS = 7000;
const USER_DATA = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'sentinel-node-manager-solana');

const NODES = [
  { moniker: 'nm032-h1-a', host: 'h1', port: 41000 },
  { moniker: 'nm032-h1-b', host: 'h1', port: 41010 },
  { moniker: 'nm032-h2-a', host: 'h2', port: 41000 },
  { moniker: 'nm032-h2-b', host: 'h2', port: 41010 },
  { moniker: 'nm032-h3-a', host: 'h3', port: 41000 },
  { moniker: 'nm032-h3-b', host: 'h3', port: 41010 },
];
const CANCEL = { moniker: 'nm032-cancel', host: 'h1', port: 41020 };

const record = (obj) => appendFileSync(path.join(OUT, 'records.ndjson'), JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n');
const step = (text) => {
  const line = `${new Date().toISOString()} ${text}`;
  console.log(line);
  appendFileSync(path.join(OUT, 'steps.md'), `- ${line}\n`);
};

// The 2-vCPU, no-GPU box spends both cores painting the deploy UI, which starves the main
// process (SSH handshakes time out at 12 s). Minimize the window (task NM032Min runs
// minimize-app.ps1 inside the desktop session) before every deploy.
function minimizeApp() {
  try {
    execFileSync('powershell', ['-NoProfile', '-Command', 'Start-ScheduledTask NM032Min'], { stdio: 'ignore' });
  } catch (err) {
    step(`WARN could not minimize the app window: ${err.message}`);
  }
}

function sshFlags(h) {
  const c = fixture.hosts[h];
  if (!c) throw new Error(`fixture has no host ${h}`);
  // Never echo the password: it only goes over the pipe to the app.
  const auth = c.keyFile ? ` --ssh-key-file ${c.keyFile}` : ` --ssh-password ${c.password}`;
  return { flags: ` --ssh-host ${c.host} --ssh-user ${c.user || 'root'}${auth} --host ${c.host}`, host: c.host };
}

async function waitPhase(cli, jobId, until, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const st = await cli.call(`deploy.status ${jobId}`);
    if (st) {
      const line = `${st.phase} ${st.percent}%`;
      if (line !== last) console.log(`    · ${line} ${st.message ?? ''}`);
      last = line;
      if (until(st)) return st;
      if (['error', 'cancelled'].includes(st.phase)) throw new Error(`deploy ${st.phase}: ${st.log}`);
    }
    await sleep(3000);
  }
  throw new Error(`deploy ${jobId} timed out`);
}

async function main() {
  const cli = await connectCli();
  // Installed version is recorded by box-install.ps1 (ProductVersion); here just prove the server answers.
  writeFileSync(path.join(OUT, 'system-report.json'), JSON.stringify(await cli.call('system.report'), null, 2));
  step('connected to the app CLI server (system.report saved)');

  const wallet = await cli.call(`wallet.importKey --file ${fixture.keyfile}`);
  step(`wallet imported: ${wallet?.address ?? JSON.stringify(wallet).slice(0, 80)}`);
  record({ kind: 'wallet', address: wallet?.address });

  for (const n of NODES) {
    const { flags, host } = sshFlags(n.host);
    const existing = (await cli.call('nodes.list')).find((x) => x.moniker === n.moniker);
    if (existing) {
      step(`skip ${n.moniker}: already deployed (resume), nodeId ${existing.id}`);
      continue;
    }
    // A deploy that fails before funding (SSH handshake timeout) costs nothing: retry it.
    let started;
    let done;
    for (let attempt = 1; attempt <= 3 && !done; attempt++) {
      minimizeApp();
      step(`deploy ${n.moniker} on ${n.host} (${host}) port ${n.port} (attempt ${attempt})`);
      started = await cli.call(`deploy.start --target remote --moniker ${n.moniker} --gb 0.002 --hr 0.001 --lease 0.001 --service wireguard --port ${n.port}${flags}`, 120_000);
      try {
        done = await waitPhase(cli, started.jobId, (st) => st.phase === 'done', 45 * 60_000);
      } catch (err) {
        const preFunding = /does not answer over SSH|handshake/i.test(err.message);
        step(`  attempt ${attempt} failed${preFunding ? ' before funding' : ''}: ${err.message.slice(0, 200)}`);
        if (!preFunding || attempt === 3) throw err;
        await sleep(30_000);
      }
    }
    const node = await cli.call(`nodes.get ${started.nodeId}`);
    record({ kind: 'node', moniker: n.moniker, hostKey: n.host, host, port: n.port, nodeId: started.nodeId, operator: node?.operatorAddress, nodePda: node?.nodePda, txSig: done.txSig });
    step(`  done: nodeId ${started.nodeId} pda ${node?.nodePda}`);
    await sleep(TX_GAP_MS);
  }

  {
    const { flags, host } = sshFlags(CANCEL.host);
    minimizeApp();
    step(`deploy ${CANCEL.moniker} on ${CANCEL.host} (${host}) port ${CANCEL.port}, cancel after funding`);
    const started = await cli.call(`deploy.start --target remote --moniker ${CANCEL.moniker} --gb 0.002 --hr 0.001 --service wireguard --port ${CANCEL.port}${flags}`, 120_000);
    const pre = await cli.call(`nodes.get ${started.nodeId}`);
    const st = await waitPhase(cli, started.jobId, (s) => Boolean(s.txSig) || s.percent >= 40, 10 * 60_000);
    const cancelled = await cli.call(`deploy.cancel ${started.jobId}`);
    record({ kind: 'cancelled', moniker: CANCEL.moniker, operator: pre?.operatorAddress, fundSig: st.txSig, cancelReturned: cancelled });
    step(`  cancelled=${cancelled} operator ${pre?.operatorAddress} fund sig ${st.txSig}`);
  }

  await sleep(10_000);
  const list = await cli.call('nodes.list');
  writeFileSync(path.join(OUT, 'nodes-list.json'), JSON.stringify(list, null, 2));
  step(`nodes.list count = ${Array.isArray(list) ? list.length : 'n/a'} (expect 6)`);
  cli.close();

  const storeFile = path.join(USER_DATA, 'store.json');
  if (!existsSync(storeFile)) throw new Error(`no store.json at ${storeFile}`);
  copyFileSync(storeFile, path.join(OUT, '00-store-before.json'));
  copyFileSync(storeFile, 'C:\\nm032\\golden-store.json');
  step('store.json snapshotted → 00-store-before.json + C:\\nm032\\golden-store.json (S12 golden)');
  step('NEXT (manual, screenshots): S0 step 5 hard-kill + zero store.json, then steps 6–9 per SCENARIOS.md');
}

main().catch((err) => {
  step(`FAILED: ${err?.message ?? err}`);
  process.exit(1);
});
