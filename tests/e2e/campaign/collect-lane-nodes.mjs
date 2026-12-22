#!/usr/bin/env node
// ─── Test campaign: finish the removals a lane left behind (plan B3 part 2) ───
//   node tests/e2e/campaign/collect-lane-nodes.mjs --lane N [--max-min 45] [--kill-at withdraw-bond|sweep --restart <sh>]
// Runs against the app started on the lane's restored profile (collect-nodes.yml), at least an hour after the lane,
// so every bond has finished unbonding. Each pass sends each node its next step (collect-step.mjs), one command at a
// time and 12 s apart (the CLI paces withdrawBond/forgetServer at 0.1/s), until the app lists no node.
// Exits 0 when every node is gone, 1 when some are still listed at the deadline (named with stage and last error).
import { execFileSync } from 'node:child_process';
import { connectCli, sleep } from '../../../scripts/e2e/nm032/nm032-cli.mjs';
import { collectDone, collectRpcSettings, collectStep } from './collect-step.mjs';
import { rpc } from '../ci-lib.mjs';

const MINT = 'Hen2LVP6KooGaXEvdSyCHWghsEY4gLLn7wix8z6zHFSa';
const keys = new Set(); // every node key this collect finished: E5 checks each is left empty

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const LANE = Number(opt('lane'));
const MAX_MIN = Number(opt('max-min') ?? 45);
if (!Number.isInteger(LANE) || !(MAX_MIN > 0)) {
  console.error('usage: collect-lane-nodes.mjs --lane N [--max-min 45]');
  process.exit(2);
}
// A5/A6 (memory/TEST-LIST.md): kill -9 the app once, 0-2.5 s after the first node reaches this stage of its bond
// withdrawal, restart it and carry on. The pass rule is unchanged: every node gone, keys empty, the money check.
const KILL_AT = opt('kill-at') ?? 'none';
const RESTART = opt('restart');
if (KILL_AT !== 'none' && (!['withdraw-bond', 'sweep'].includes(KILL_AT) || !RESTART)) {
  console.error('--kill-at withdraw-bond|sweep needs --restart <script>');
  process.exit(2);
}
let killed = KILL_AT === 'none';
const until = Date.now() + MAX_MIN * 60_000;
const short = (n) => `${n.id.slice(0, 8)} (${n.operatorAddress ?? 'no key'})`;
let cli = await connectCli();
let list = [];
async function reconnect() {
  for (const end = Date.now() + 240_000; Date.now() < end; await sleep(3_000)) {
    try {
      cli = await connectCli();
      return;
    } catch (err) {
      console.log(`  waiting for the restarted app: ${String(err.message).slice(0, 80)}`);
    }
  }
  throw new Error('the app did not answer within 4 min of its restart');
}
/** Sends `cmd` without waiting, kills the app as the node reaches KILL_AT (or 60 s pass), restarts it. */
async function killDuring(n, cmd) {
  void cli.call(`${cmd} ${n.id}`, 180_000).catch((err) => console.log(`  ${cmd} cut by the kill: ${String(err.message).slice(0, 80)}`));
  let stage = n.removalStage;
  for (const end = Date.now() + 60_000; Date.now() < end && stage !== KILL_AT; await sleep(200)) {
    const now = ((await cli.call('nodes.list', 30_000)) ?? []).find((x) => x.id === n.id);
    if (!now) break;
    stage = now.removalStage;
  }
  await sleep(Math.round(Math.random() * 2_500));
  execFileSync('bash', [RESTART], { stdio: 'inherit' });
  cli.close();
  killed = true;
  console.log(`lane ${LANE}: KILL -9 at removal stage "${stage ?? 'gone'}" (drawn: ${KILL_AT}) of ${short(n)}, app restarted`);
  await reconnect();
}
try {
  await cli.call(`settings.set --json '${JSON.stringify(collectRpcSettings(process.env.DEVNET_RPC_URL))}'`, 60_000);
  console.log(`lane ${LANE}: RPC set to the devnet server (the lane's proxy is gone)`);
  for (let pass = 1; ; pass += 1) {
    list = (await cli.call('nodes.list', 60_000)) ?? [];
    for (const n of list) if (n.operatorAddress) keys.add(n.operatorAddress);
    if (collectDone(list)) break;
    if (Date.now() > until) break;
    console.log(`lane ${LANE} pass ${pass}: ${list.length} node(s) left`);
    for (const n of list) {
      const cmd = collectStep(n);
      if (!killed && cmd === 'nodes.withdrawBond') {
        await killDuring(n, cmd);
        break; // read the list again from the restarted app
      }
      try {
        const r = await cli.call(`${cmd} ${n.id}`, 180_000);
        const refused = r && typeof r === 'object' && r.ok === false;
        console.log(`  ${short(n)} stage=${n.removalStage ?? '-'}: ${cmd} -> ${refused ? `refused: ${r.error}` : 'ok'}`);
      } catch (err) {
        console.log(`  ${short(n)} stage=${n.removalStage ?? '-'}: ${cmd} -> ${err.message.slice(0, 200)}`);
      }
      await sleep(12_000);
    }
    await sleep(45_000); // the steps started above run in the app; let them land before reading again
  }
} finally {
  cli.close();
}
if (collectDone(list)) {
  console.log(`lane ${LANE}: every node removed`);
  // E5 (memory/TEST-LIST.md): the sweep leaves no dust and closes the key's token account (its rent comes back), read
  // on chain, not from the app.
  await sleep(30_000);
  const left = [];
  for (const k of keys) {
    const sol = Number((await rpc('getBalance', [k, { commitment: 'confirmed' }]))?.value ?? 0);
    const accounts = (await rpc('getTokenAccountsByOwner', [k, { mint: MINT }, { encoding: 'jsonParsed', commitment: 'confirmed' }]))?.value ?? [];
    if (sol > 0 || accounts.length) left.push(`${k}: ${sol} lamports, ${accounts.length} token account(s)`);
  }
  if (left.length) {
    for (const l of left) console.error(`lane ${LANE}: E5 node key not emptied ${l}`);
    process.exit(1);
  }
  console.log(`lane ${LANE}: E5 ${keys.size} node key(s) empty on chain: 0 SOL, no token account`);
  process.exit(0);
}
for (const n of list) {
  console.error(`lane ${LANE}: still listed ${short(n)} stage=${n.removalStage ?? '-'} error=${n.removalError?.message?.slice(0, 200) ?? '-'}`);
}
process.exit(1);
