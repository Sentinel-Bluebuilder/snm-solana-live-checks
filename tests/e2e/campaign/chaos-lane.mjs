// ─── Test campaign: one chaos lane (lanes.yml) ───
//
//   node tests/e2e/campaign/chaos-lane.mjs --keyfile K --ssh-user U --ssh-key PATH --public-ip IP --lane N
//        --rounds 46 [--nodes 2] [--cycle-every 7] [--max-deploys 6] [--base-port 22000]
//        [--restart-app <script>] [--app-pid-file <file>] [--out report.json]
//
// The app runs on this runner with its CLI server on. The lane deploys its nodes ONCE over SSH to this runner, then
// runs rounds against them. Each round does one thing and checks the result through the app AND on chain:
//   restart · stop/start · pricing change · paid session · earnings withdraw · all reads · docker kill · app kill
//   (+ every --cycle-every rounds: remove the oldest node and deploy a new one, within --max-deploys)
// Owner rule 2026-12-21: nothing waits for unbonding, refunds or channel grace. Removed nodes' bonds stay locked.
// A round is PASS, FAIL (a product bug) or VOID (outside cause proven: RPC 429/5xx, runner network). The report says
// which, round by round; the job fails on any FAIL or on VOID above 5 %.

import { execFileSync, execSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AppCli, MINT, PROGRAM_ID, accountInfo, configRoot, rpc, sleep, waitEndpoint } from '../ci-lib.mjs';
import { appRssMb } from './app-memory.mjs';
import { DEPLOY_ENDED, closeCovers, nextDeployFrame, pickRound } from './chaos-menu.mjs';
import { attachWhere, journey, pages } from '../journeys/journey.mjs';

// ─── Args ───
const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const KEYFILE = opt('keyfile');
const SSH_USER = opt('ssh-user');
const SSH_KEY = opt('ssh-key');
const PUBLIC_IP = opt('public-ip');
const LANE = Number(opt('lane', '0'));
const ROUNDS = Number(opt('rounds', '46'));
const NODES = Number(opt('nodes', '2'));
const CYCLE_EVERY = Number(opt('cycle-every', '7'));
const MAX_DEPLOYS = Number(opt('max-deploys', '6'));
// Below Linux's temporary outgoing ports (32768-60999): 47000 sat inside them and a node port could be taken by
// an outgoing connection (data-efficiency lane eff5, fixed there in 72c8c9b).
const BASE_PORT = Number(opt('base-port', '22000'));
// The fault proxy (tools/rpc-load/proxy.mjs) the app's RPC goes through, for the dropSend round; empty = straight to devnet.
const PROXY = opt('proxy', '');
const RESTART_APP = opt('restart-app');
const APP_PID_FILE = opt('app-pid-file');
// A clean stop and a start (damageFile: the app must have written its files before one is damaged).
const STOP_APP = opt('stop-app');
const START_APP = opt('start-app');
const OUT = opt('out', 'chaos-report.json');
// Comma list of round kinds to draw from instead of the full MENU (e.g. killFund,killOpen to prove phase 4b-A).
const ONLY = (opt('menu', '') || '').split(',').map((x) => x.trim()).filter(Boolean);
// C3 (memory/TEST-LIST.md): a Windows lane with no SSH server but a Docker Desktop stand-in (.github/live/docker-desktop-wsl.sh,
// passed here): every node is LOCAL, and the engine rounds quit Docker Desktop or stop its engine instead of restarting a
// server's dockerd. dockerKill (sudo docker on the runner) is not for this mode.
const LOCAL_DOCKER = opt('local-docker', '');
const WHERE = LOCAL_DOCKER ? '--target local'
  : `--target remote --ssh-host 127.0.0.1 --ssh-user ${opt('ssh-user')} --ssh-port 22 --ssh-key-file "${opt('ssh-key')}"`;
const DEADLINE = Date.now() + Number(process.env.SNM_CI_DEADLINE_MIN ?? 330) * 60_000;
if (!KEYFILE || !PUBLIC_IP || (!LOCAL_DOCKER && (!SSH_USER || !SSH_KEY))) {
  console.error('usage: chaos-lane.mjs --keyfile K (--ssh-user U --ssh-key PATH | --local-docker docker-desktop-wsl.sh) --public-ip IP --lane N --rounds 46');
  process.exit(2);
}
const TX_GAP_MS = 7_000;
const VOID_RE = /\b429\b|Too Many Requests|\b50[234]\b|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up/i;
// The app rightly refuses a deploy once the lane's money sits in bonds that unlock an hour after removal, which the
// campaign does not wait for (owner rule 12-21): that round is VOID with the reason, not a product FAIL (rc1 lane 9).
// The same for a test session's escrow (rc8 run 50947100372): node-test.ts refuses it plainly before any client runs.
const BUDGET_RE = /Your wallet needs at least [\d.]+ SOL and [\d.]+ tDVPN to start a node|A test session needs [\d.]+ tDVPN .* and [\d.]+ SOL for its channel/;

// ─── Small helpers ───
let cli;
// A call on a dead socket reconnects first instead of waiting out its timeout (rc1 lanes 2 and 8: one failed reconnect
// after appKill left every later round timing out on a healthy app).
const call = async (line, ms) => {
  if (!cli?.socket || cli.socket.destroyed || !cli.socket.writable) await connectCli();
  return cli.call(line, ms);
};
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const left = () => Math.round((DEADLINE - Date.now()) / 60_000);
const rand = (() => {
  let s = (LANE + 1) * 2654435761 >>> 0; // fixed per lane: a failure replays with the same choices
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
})();
const pick = (arr) => arr[Math.floor(rand() * arr.length)];

async function connectCli() {
  // After a kill -9 the old socket file is still there until the new app replaces it: ECONNREFUSED means "not yet".
  let last;
  for (const until = Date.now() + 180_000; Date.now() < until; await sleep(3_000)) {
    const c = new AppCli(await waitEndpoint());
    try {
      await c.connect();
      cli = c;
      return;
    } catch (err) {
      last = err;
      c.socket?.destroy();
      if (!/ECONNREFUSED|ENOENT|no welcome/.test(err.message)) throw err;
    }
  }
  throw new Error(`the app's CLI did not accept a connection within 180 s: ${last?.message}`);
}

function appRss() {
  if (!APP_PID_FILE) return null;
  try {
    return appRssMb(APP_PID_FILE);
  } catch (err) {
    console.log(`        · memory read failed: ${err.message}`);
    return null;
  }
}

async function waitStatus(nodeId, want, ms = 240_000) {
  let last;
  for (const until = Date.now() + ms; Date.now() < until; await sleep(5_000)) {
    const n = await call(`nodes.get ${nodeId}`).catch((err) => ({ status: `error: ${err.message}` }));
    last = n?.status;
    if (last === want) return n;
  }
  throw new Error(`node ${nodeId.slice(0, 8)} not ${want} after ${ms / 1000} s (last: ${last})`);
}

// ─── Deploy / remove ───
let deploys = 0;
let portSlot = 0;
const live = []; // node ids this lane runs now
const removed = [];

async function deployOne({ protocols = '', port = 0 } = {}) {
  assert(deploys < MAX_DEPLOYS, `deploy cap ${MAX_DEPLOYS} reached`);
  port ||= BASE_PORT + 10 * portSlot++;
  const moniker = `cl${LANE}-${deploys}-${Date.now().toString(36).slice(-4)}`;
  const started = await call(
    `deploy.start --moniker ${moniker} --gb 0.002 --hr 0.001 --lease 0.001 ${protocols ? `--protocols ${protocols}` : '--service wireguard'} --port ${port} ` +
      `--host ${PUBLIC_IP} --skip-port-check --remember ${WHERE}`,
    120_000,
  );
  deploys += 1;
  if (protocols) sixNode = started.nodeId;
  for (const until = Date.now() + 40 * 60_000; Date.now() < until; await sleep(5_000)) {
    const st = await call(`deploy.status ${started.jobId}`);
    if (st?.phase === 'done') break;
    if (st?.phase === 'error' || st?.phase === 'cancelled') throw new Error(`deploy ${st.phase}: ${(st.log ?? '').slice(-400)}`);
  }
  const node = await waitStatus(started.nodeId, 'online', 300_000);
  const pda = node.nodePda;
  assert(pda, 'deployed node has no on-chain address');
  const a = await accountInfo(pda);
  assert(a && a.owner === PROGRAM_ID, `node account ${pda} missing on chain`);
  live.push(started.nodeId);
  return `deployed ${started.nodeId.slice(0, 8)} on port ${port}`;
}

async function removeOne(nodeId) {
  await call(`nodes.remove ${nodeId}`, 180_000);
  for (const until = Date.now() + 5 * 60_000; Date.now() < until; await sleep(5_000)) {
    const list = await call('nodes.list');
    const still = (list ?? []).find((n) => n.id === nodeId);
    if (!still || still.removalStage) break; // removal under way: its later stages are not waited for
  }
  live.splice(live.indexOf(nodeId), 1);
  removed.push(nodeId);
  return `removed ${nodeId.slice(0, 8)} (bond left locked, not waited for)`;
}

// ─── Round actions: each returns a detail string or throws ───
const ACTIONS = {
  async restart(id) {
    await call(`nodes.restart ${id}`, 180_000);
    await waitStatus(id, 'online');
    return 'restarted, online again';
  },
  async stopStart(id) {
    await call(`nodes.stop ${id}`, 120_000);
    await waitStatus(id, 'offline', 120_000);
    await call(`nodes.start ${id}`, 180_000);
    await waitStatus(id, 'online');
    return 'stopped, started, online';
  },
  async pricing(id) {
    const gb = (0.001 + Math.floor(rand() * 9) / 1000).toFixed(3);
    await call(`nodes.updatePricing --nodeId ${id} --gb ${gb} --hr 0.001`, 300_000);
    for (const until = Date.now() + 4 * 60_000; Date.now() < until; await sleep(10_000)) {
      const c = await call(`nodes.chain ${id}`);
      const perGb = Number(c?.prices?.perGb ?? NaN); // base units, 6 decimals
      if (Number.isFinite(perGb) && Math.abs(perGb / 1e6 - Number(gb)) < 1e-9) return `price ${gb}/GB on chain`;
    }
    throw new Error(`price ${gb}/GB not on chain after 4 min`);
  },
  async session(id) {
    const r = await call(`nodes.test ${id}`, 900_000);
    assert(r?.ok, r?.error ?? r?.unsupported ?? 'session failed');
    assert(Number(r.downloadedBytes) > 0, 'no bytes through the tunnel');
    assert(Number(r.revenueAfter) > Number(r.revenueBefore), `revenue did not grow (${r.revenueBefore} → ${r.revenueAfter})`);
    return `${r.downloadedBytes} B, revenue ${r.revenueBefore} → ${r.revenueAfter}`;
  },
  async withdraw(id) {
    // nodes.status reads the revenue live; nodes.get (the stored node) has no revenueDVPN, so this round never withdrew.
    const n = await call(`nodes.status ${id}`, 120_000);
    const rev = Number(n?.revenueDVPN ?? 0);
    if (!(rev > 0)) return 'no revenue yet: nothing to withdraw (checked)';
    await call(`nodes.withdraw --nodeId ${id}`, 300_000);
    return `withdrew ${rev}`;
  },
  async reads(id) {
    const cmds = ['nodes.list', 'earnings.summary', 'earnings.nodes', `earnings.payouts --nodeId ${id}`, 'usage.summary',
      `network.node ${id}`, `nodes.status ${id}`, 'wallet.get', 'program.status', 'settings.rpcUsage'];
    for (const c of cmds) await call(c, 120_000);
    const list = await call('nodes.list');
    for (const l of live) assert((list ?? []).some((n) => n.id === l), `nodes.list lost node ${l.slice(0, 8)}`);
    return `${cmds.length} reads, all ${live.length} live nodes listed`;
  },
  async dockerKill(id) {
    assert(!LOCAL_DOCKER, 'dockerKill kills through sudo docker on a Linux host; a --local-docker lane uses engineDeploy/engineRemove');
    const name = `sentinel-sol-${id.slice(0, 12)}`;
    // Docker's own view, not the app's record: the record said "online" while the container was not running, and the
    // next kill failed on it (rc1 lane 9, rounds 5 and 20).
    const state = () => {
      try {
        return execFileSync('sudo', ['-n', 'docker', 'inspect', '-f', '{{.State.Status}} restarts={{.RestartCount}} exit={{.State.ExitCode}} err={{.State.Error}}', name], { stdio: 'pipe' }).toString().trim();
      } catch (err) {
        return `inspect failed: ${String(err.stderr ?? err.message).trim().slice(0, 200)}`;
      }
    };
    const before = state();
    assert(before.startsWith('running'), `node container not running before the kill (${before}); the app record says ${(await call(`nodes.get ${id}`)).status}`);
    try {
      execFileSync('sudo', ['-n', 'docker', 'kill', name], { stdio: 'pipe' });
    } catch (err) {
      throw new Error(`docker kill failed: ${String(err.stderr ?? err.message).trim().slice(0, 300)} (state ${state()})`);
    }
    await sleep(20_000);
    const n = await call(`nodes.get ${id}`);
    // Docker counts `docker kill` as a manual stop: unless-stopped does not bring the container back, so the node stays
    // down until Restart. What must hold: the app does not call a dead node Online, and Restart brings it back.
    const after = state();
    const st = await call(`nodes.status ${id}`, 180_000).catch((err) => ({ error: err.message }));
    if (!after.startsWith('running')) {
      assert(st.health?.state !== 'online', `the app shows Online for a node whose container is ${after}`);
    }
    if (!after.startsWith('running') || st.answers !== true) await call(`nodes.restart ${id}`, 180_000);
    await waitStatus(id, 'online');
    // Back means the daemon answers again, not only the record.
    let answers = false;
    for (const until = Date.now() + 240_000; !answers && Date.now() < until; ) {
      answers = (await call(`nodes.status ${id}`, 180_000).catch(() => ({}))).answers === true;
      if (!answers) await sleep(10_000);
    }
    assert(answers, `node did not answer within 4 min after the kill (container ${state()})`);
    return `container killed (was ${before}, then ${after}); app said ${st.health?.state ?? n.status}; daemon answers again (${state()})`;
  },
  // P3-1: Docker reports a paused container as running. The app must not call a paused node Online, and must say
  // so; unpaused, the node answers again with no Restart.
  async dockerPause(id) {
    if (LOCAL_DOCKER) return 'skipped: pauses through sudo docker on a Linux host (checked)';
    const name = `sentinel-sol-${id.slice(0, 12)}`;
    const docker = (...a) => execFileSync('sudo', ['-n', 'docker', ...a], { stdio: 'pipe' }).toString().trim();
    const before = docker('inspect', '-f', '{{.State.Status}}', name);
    if (before !== 'running') return `skipped: container ${before} before the pause (checked)`;
    docker('pause', name);
    let st;
    try {
      await sleep(5_000);
      st = await call(`nodes.status ${id}`, 180_000).catch((err) => ({ error: err.message }));
      assert(st.answers !== true, `the app says the node answers while its container is paused (${docker('inspect', '-f', '{{.State.Status}}', name)})`);
      assert(st.health?.state !== 'online', `the app shows Online for a paused node: ${JSON.stringify(st.health ?? {}).slice(0, 200)}`);
      assert(/paused/i.test(String(st.error ?? '')), `the app does not say the container is paused: ${String(st.error ?? '').slice(0, 160)}`);
    } finally {
      docker('unpause', name);
    }
    let answers = false;
    for (const until = Date.now() + 240_000; !answers && Date.now() < until; ) {
      answers = (await call(`nodes.status ${id}`, 180_000).catch(() => ({}))).answers === true;
      if (!answers) await sleep(10_000);
    }
    assert(answers, 'the node did not answer within 4 min of the unpause');
    await waitStatus(id, 'online');
    return `paused: answers=${st.answers}, health ${st.health?.state ?? '?'}, said "${String(st.error).slice(0, 60)}"; unpaused: answers again, online`;
  },
  async appKill() {
    if (!RESTART_APP) return 'skipped: no --restart-app (checked)';
    const before = (await call('nodes.list')).map((n) => n.id).sort().join(',');
    cli.close();
    execFileSync('bash', [RESTART_APP], { stdio: 'inherit' }); // kill -9 the app, start it again
    await connectCli();
    const after = (await call('nodes.list')).map((n) => n.id).sort().join(',');
    assert(before === after, `node list changed across kill -9: ${before} → ${after}`);
    for (const l of live) await waitStatus(l, 'online', 300_000);
    return 'app kill -9 and restart: same nodes, all online';
  },
  // FINAL-TEST-PLAN journey 18 "deploy cancelled / app closed during a deploy": they need a funded wallet, which only
  // the lanes hold. Both stop the deploy in its preflight (SSH, Docker, ports), before any payment: nothing is spent.
  async cancelDeploy() {
    const before = await money();
    const { jobId, nodeId, port } = await startSpareDeploy('cx');
    const ok = await call(`deploy.cancel ${jobId}`);
    assert(ok === true, `deploy.cancel answered ${JSON.stringify(ok)}, want true`);
    await gone(nodeId, 'the cancelled deploy');
    await sameMoney(before, 'a deploy cancelled before payment');
    assert(!containerOf(nodeId), `the cancelled deploy left container ${containerOf(nodeId)}`);
    return `cancelled in preflight (port ${port}): record gone, no container, wallet unchanged`;
  },
  async cutDeploy() {
    if (!RESTART_APP) return 'skipped: no --restart-app (checked)';
    const before = await money();
    const { nodeId, port } = await startSpareDeploy('ck');
    cli.close();
    execFileSync('bash', [RESTART_APP], { stdio: 'inherit' }); // kill -9 mid-deploy, start the app again
    await connectCli();
    // Not opened on chain: the app must call it "Deploy failed" (settleCutDeploy), never leave it Starting for good.
    let n;
    for (const until = Date.now() + 6 * 60_000; Date.now() < until; await sleep(10_000)) {
      n = (await call('nodes.list')).find((x) => x.id === nodeId);
      if (!n || n.status === 'error') break;
    }
    assert(!n || n.status === 'error', `a deploy cut before payment still reads ${n?.status} after 6 min, want error (Deploy failed)`);
    assert(!n?.registeredOnChain, 'a deploy cut before payment is marked as opened on chain');
    if (n) await call(`nodes.remove ${nodeId}`, 180_000);
    await gone(nodeId, 'the cut deploy after Remove');
    await sameMoney(before, 'a deploy cut before payment');
    for (const l of live) await waitStatus(l, 'online', 300_000);
    return `app killed in preflight (port ${port}): ${n ? 'Deploy failed, removed' : 'record gone'}, wallet unchanged, ${live.length} nodes online`;
  },
  // Phase 4b-A (memory/CATEGORY-HUNT.md): the app killed at a chosen stage of a PAID deploy. cutDeploy only ever cut
  // in preflight, before money moved. killFund: after the node key is funded, before open_node; the record must
  // become "Deploy failed", Remove must sweep the key and the wallet must get its SOL and tDVPN back (fees only).
  async killFund() {
    return killDeployAt('kf', (st) => st.phase === 'keygen' || (st.phase === 'fund' && st.percent >= 40), 'funded, not opened');
  },
  // killOpen: after "Node opened on chain", before the daemon lists itself. The node exists on chain with its bond:
  // the record must say so (registeredOnChain), and Start must bring it online; it then joins the lane's live nodes.
  async killOpen() {
    return killDeployAt('ko', (st) => st.phase === 'starting' || st.phase === 'verifying' || (st.phase === 'configure' && st.percent >= 74), 'opened on chain');
  },
  // Phase 6b A5 (memory/TEST-LIST.md): kill -9 at the first removal stage seen. Removal stages are saved and resume after a
  // restart (types.ts RemovalStage): within 8 min the record must be gone or past close (unbonding and later, not waited
  // for), with the node account closed on chain. A kill before any stage was saved is the user's Remove not taken: the
  // node must still run, and Remove again must work.
  async killRemove(id) {
    if (!RESTART_APP) return 'skipped: no --restart-app (checked)';
    const node = (await call('nodes.list')).find((x) => x.id === id);
    const pending = call(`nodes.remove ${id}`, 180_000).catch((err) => `remove call cut: ${String(err.message).slice(0, 80)}`);
    // Kill at a drawn stage (run 50900001887: "first stage seen" was always redeem), or the first one after it.
    const order = ['redeem', 'stop', 'delist', 'close'];
    const target = order[Math.floor(rand() * order.length)];
    let stage;
    for (const until = Date.now() + 3 * 60_000; Date.now() < until; await sleep(200)) {
      stage = (await call('nodes.list')).find((x) => x.id === id)?.removalStage;
      if (stage && (!order.includes(stage) || order.indexOf(stage) >= order.indexOf(target))) break;
    }
    await killAndRestart();
    void pending;
    live.splice(live.indexOf(id), 1);
    const killedAt = stage ? `removal stage "${stage}" (drawn: ${target})` : 'before any removal stage was saved';
    if (!stage) {
      const n = (await call('nodes.list')).find((x) => x.id === id);
      if (n && !n.removalStage) {
        await waitStatus(id, 'online', 300_000);
        await removeOne(id);
        return `killed ${killedAt}: Remove not taken, node still online; Remove again started the removal`;
      }
    }
    let n;
    const past = ['unbonding', 'withdraw-bond', 'sweep', 'done'];
    for (const until = Date.now() + 8 * 60_000; Date.now() < until; await sleep(10_000)) {
      n = (await call('nodes.list')).find((x) => x.id === id);
      if (!n || past.includes(n.removalStage)) break;
    }
    assert(!n || past.includes(n.removalStage), `killed at ${killedAt}: removal stuck at "${n?.removalStage}" 8 min after the restart`);
    if (node?.nodePda) assert(!(await accountInfo(node.nodePda)), `killed at ${killedAt}: the record moved on, the node account is still open on chain`);
    removed.push(id);
    for (const l of live) await waitStatus(l, 'online', 300_000);
    return `killed at ${killedAt}: removal resumed to ${n ? `"${n.removalStage}"` : 'gone'}, node account closed`;
  },
  // A6: kill -9 0-4 s into a withdraw of earnings (two transactions: revenue to the node key, then key to the wallet).
  // tDVPN has no fees, so wallet + node revenue + node key must add up to the same amount before, between and after;
  // the user's second Withdraw must finish it, and nothing is ever paid twice.
  async killWithdraw(id) {
    if (!RESTART_APP) return 'skipped: no --restart-app (checked)';
    if (!(Number((await call(`nodes.status ${id}`, 120_000))?.revenueDVPN ?? 0) > 0)) await ACTIONS.session(id);
    const key = (await call('nodes.list')).find((x) => x.id === id)?.operatorAddress;
    assert(key, 'node has no key address');
    const total = async () => {
      const [w, st, k] = [await money(), await call(`nodes.status ${id}`, 120_000), await tokenBalance(key)];
      return { wallet: w.dvpn, revenue: Number(st?.revenueDVPN ?? 0), key: k };
    };
    const before = await total();
    assert(before.revenue > 0, 'no revenue to withdraw after a paid session');
    const pending = call(`nodes.withdraw --nodeId ${id}`, 300_000).catch((err) => `withdraw call cut: ${String(err.message).slice(0, 80)}`);
    const waitMs = Math.round(rand() * 4000);
    await sleep(waitMs);
    await killAndRestart();
    void pending;
    await sleep(45_000); // a transaction already sent lands, or expires
    const mid = await total();
    const sum = (x) => x.wallet + x.revenue + x.key;
    assert(Math.abs(sum(mid) - sum(before)) < 1e-6, `killed ${waitMs} ms into a withdraw: tDVPN not conserved ${JSON.stringify(before)} → ${JSON.stringify(mid)}`);
    if (mid.revenue > 0 || mid.key > 0) await call(`nodes.withdraw --nodeId ${id}`, 300_000);
    const after = await total();
    assert(after.revenue === 0 && after.key < 1e-6, `the second Withdraw left ${after.revenue} revenue and ${after.key} on the node key`);
    assert(Math.abs(after.wallet - sum(before)) < 1e-6, `wallet ${before.wallet} → ${after.wallet}, expected ${sum(before)} (paid twice or lost)`);
    await waitStatus(id, 'online', 300_000);
    return `killed ${waitMs} ms into a withdraw: wallet+revenue+key conserved; ${mid.revenue > 0 || mid.key > 0 ? 'the second Withdraw finished it' : 'it had finished'}; +${(after.wallet - before.wallet).toFixed(6)} tDVPN once`;
  },
  // A6: kill -9 0-3 s into a send of 0.01 tDVPN to a key of this lane (swept back on removal): it lands once or not at all.
  async killSend(id) {
    if (!RESTART_APP) return 'skipped: no --restart-app (checked)';
    const to = (await call('nodes.list')).find((x) => x.id === id)?.operatorAddress;
    assert(to, 'node has no key address');
    const [w0, t0] = [(await money()).dvpn, await tokenBalance(to)];
    const pending = call(`wallet.send --to ${to} --amount 0.01`, 180_000).catch((err) => `send call cut: ${String(err.message).slice(0, 80)}`);
    const waitMs = Math.round(rand() * 3000);
    await sleep(waitMs);
    await killAndRestart();
    void pending;
    await sleep(45_000);
    const [w1, t1] = [(await money()).dvpn, await tokenBalance(to)];
    const got = Math.round((t1 - t0) * 1e6) / 1e6;
    assert(got === 0 || got === 0.01, `killed ${waitMs} ms into a send of 0.01: the key received ${got}`);
    assert(Math.abs(w0 - w1 - got) < 1e-6, `wallet ${w0} → ${w1} but the key received ${got}`);
    for (const l of live) await waitStatus(l, 'online', 300_000);
    return `killed ${waitMs} ms into a send: ${got ? 'landed once' : 'not sent'}, wallet matches`;
  },
  // D2 (memory/TEST-LIST.md): a send of 0.01 tDVPN whose answer the proxy cuts after the chain took it. The app must find
  // out by itself (solana-client.ts checks the signature before any retry): the transfer lands exactly once, and the
  // answer is success or "unconfirmed" with the signature, never a plain failure that would make the user send again.
  async dropSend(id) {
    if (!PROXY) return 'skipped: no --proxy (checked)';
    const to = (await call('nodes.list')).find((x) => x.id === id)?.operatorAddress;
    assert(to, 'node has no key address');
    const [w0, t0] = [(await money()).dvpn, await tokenBalance(to)];
    const mode = (q) => fetch(`${PROXY}/mode?${q}`, { method: 'POST' }).then((r) => r.text());
    await mode('fail=drop-send&scope=all&times=1');
    let r;
    try {
      r = await call(`wallet.send --to ${to} --amount 0.01`, 300_000).catch((err) => ({ thrown: String(err.message) }));
    } finally {
      await mode('fail=none');
    }
    await sleep(30_000);
    const [w1, t1] = [(await money()).dvpn, await tokenBalance(to)];
    const got = Math.round((t1 - t0) * 1e6) / 1e6;
    const answer = r?.thrown ? `error "${r.thrown.slice(0, 120)}"` : `ok=${r?.ok} code=${r?.errorCode ?? '-'}`;
    assert(got === 0 || got === 0.01, `answer cut after the send: the key received ${got} (${answer})`);
    assert(Math.abs(w0 - w1 - got) < 1e-6, `wallet ${w0} → ${w1} but the key received ${got}`);
    if (got) {
      const told = r?.ok === true || (r?.errorCode === 'unconfirmed' && r?.txHash) || /not confirmed|may have arrived|unconfirmed/i.test(r?.thrown ?? '');
      assert(told, `the send landed, but the app answered ${answer}: a plain failure makes the user pay again`);
    } else {
      assert(r?.ok !== true, `the app said sent, but nothing arrived (${answer})`);
    }
    return `answer cut: landed ${got ? 'once' : 'not at all'}; the app answered ${answer}`;
  },
  // killOpened: while open_node is in flight ("Opening the node on chain", 64 %), after 0-2.5 s: the transaction may be
  // on chain before the record says registeredOnChain. Between 74 % and 80 % nothing is written (deploy.ts), so a kill
  // there equals killOpen's 80 % kill; run 50887465923 showed 74 % cannot be caught by reads anyway.
  // F1 (memory/TEST-LIST.md): one node serving all six protocols (its own port block above the lane's, 47900), then a
  // paid client session through each protocol in turn: bytes through the tunnel and the node's revenue grows each time.
  // A client the runner cannot run is reported by name (nodes.test "unsupported"), never counted as a pass.
  async sixProtocols() {
    const all = ['wireguard', 'amneziawg', 'v2ray', 'xray', 'openvpn', 'hysteria2'];
    if (!sixNode || !live.includes(sixNode)) await deployOne({ protocols: all.join(','), port: BASE_PORT + 900 });
    const got = [];
    const bad = [];
    for (const svc of all) {
      const r = await call(`nodes.test ${sixNode} --service ${svc}`, 900_000).catch((err) => ({ ok: false, error: err.message }));
      if (r?.ok && Number(r.downloadedBytes) > 0 && Number(r.revenueAfter) > Number(r.revenueBefore)) got.push(`${svc} ${r.downloadedBytes} B`);
      else bad.push(`${svc}: ${String(r?.unsupported ?? r?.error ?? `bytes ${r?.downloadedBytes}, revenue ${r?.revenueBefore} → ${r?.revenueAfter}`).slice(0, 140)}`);
      await sleep(TX_GAP_MS);
    }
    assert(!bad.length, `six-protocol node: ${got.length}/6 sessions worked (${got.join(', ')}); failed: ${bad.join(' | ')}`);
    return `six-protocol node: a paid session through every protocol (${got.join(', ')})`;
  },
  // H1 (memory/TEST-LIST.md): stop the app cleanly, damage one of its own data files (cut in half, random bytes, or
  // empty: drawn), start it again. It must start (the CLI answers within 3 min), keep every node in the list (store.json
  // is restored from its rolling backup; any other file must not touch the list), still read the wallet, and keep a
  // damaged store.json aside. Then the whole profile is put back as it was and the app restarted.
  async damageFile() {
    if (!STOP_APP || !START_APP) return 'skipped: no --stop-app/--start-app (checked)';
    const dir = profileDir();
    const files = dataFiles(dir);
    assert(files.length, `no data files found in ${dir}`);
    const file = files[Math.floor(rand() * files.length)];
    const how = ['half', 'garbage', 'empty'][Math.floor(rand() * 3)];
    const before = (await call('nodes.list')).map((n) => n.id).sort();
    const walletBefore = (await call('wallet.get'))?.address;
    cli.close();
    execFileSync('bash', [STOP_APP], { stdio: 'inherit' });
    const keep = path.join(path.dirname(dir), `${path.basename(dir)}.before-damage`);
    rmSync(keep, { recursive: true, force: true });
    cpSync(dir, keep, { recursive: true });
    const full = path.join(dir, file);
    const bytes = readFileSync(full);
    const damaged = how === 'half' ? bytes.subarray(0, Math.floor(bytes.length / 2))
      : how === 'empty' ? Buffer.alloc(0)
      : Buffer.from(Array.from({ length: Math.max(64, Math.min(bytes.length, 4096)) }, () => Math.floor(rand() * 256)));
    writeFileSync(full, damaged);
    const what = `${file} ${how} (${bytes.length} → ${damaged.length} B)`;
    let problem = '';
    try {
      execFileSync('bash', [START_APP], { stdio: 'inherit' });
      await connectCli();
      const after = (await call('nodes.list')).map((n) => n.id).sort();
      const missing = before.filter((x) => !after.includes(x));
      if (missing.length) problem = `node list lost ${missing.length} of ${before.length} node(s)`;
      const w = await call('wallet.get').catch((err) => ({ error: err.message }));
      if (!problem && w?.address !== walletBefore) problem = `wallet reads ${w?.address ?? w?.error}, was ${walletBefore}`;
      if (!problem && file === 'store.json' && !readdirSync(dir).some((f) => f.startsWith('store.json.damaged-'))) {
        problem = 'the damaged store.json was not kept aside';
      }
      // P10: a damaged earnings ledger (metrics/*.sqlite) is kept as it is and told to the page as a failure (C8 of the
      // Earnings plan: "0 earned" would be a wrong figure). Earnings must answer or refuse in a sentence, never hang.
      if (!problem && file.startsWith('metrics') && file.endsWith('.sqlite')) {
        const e = await call('earnings.summary', 120_000).then(() => 'ok', (err) => err.message);
        if (/timed? ?out/i.test(e)) problem = 'earnings got no answer after the ledger damage';
        else if (e !== 'ok' && /\n|^\s*at\s|SQLITE_/.test(e)) problem = `earnings refused with raw text after the ledger damage: ${String(e).slice(0, 120)}`;
      }
    } catch (err) {
      problem = `the app did not come back: ${err.message}`;
    }
    // Put the profile back exactly as it was, whatever happened.
    cli?.close();
    execFileSync('bash', [STOP_APP], { stdio: 'inherit' });
    rmSync(dir, { recursive: true, force: true });
    cpSync(keep, dir, { recursive: true });
    rmSync(keep, { recursive: true, force: true });
    execFileSync('bash', [START_APP], { stdio: 'inherit' });
    await connectCli();
    for (const l of live) await waitStatus(l, 'online', 300_000);
    assert(!problem, `${what}: ${problem}`);
    return `${what}: the app started, ${before.length} node(s) kept, wallet reads; profile put back`;
  },
  // G1 (memory/TEST-LIST.md): a real double click on "Confirm and send" in the window (the app's own debugging port,
  // app-start.sh --remote-debugging-port=9333). 0.000001 tDVPN to this lane's node key must leave once: the node key
  // gains exactly that and the wallet loses exactly that.
  async windowDoubleSend(id) {
    const to = (await call('nodes.list')).find((x) => x.id === id)?.operatorAddress;
    if (!to) return 'node has no key address yet (checked)';
    // On a miss, say what the debugging port shows (run 50961775762: 60 s with no matching page, cause unknown).
    const page = await attachWhere(9333, '!!window.api && !!document.querySelector(".nav-item")', { ms: 60_000, what: 'the app window', width: 1280, height: 720 })
      .catch(async (err) => {
        const seen = await pages(9333, `JSON.stringify({ api: !!window.api, nav: !!document.querySelector('.nav-item'), url: location.href.slice(0, 60), text: document.body?.innerText.slice(0, 80) })`)
          .then((l) => l.map((x) => x.value ?? 'no answer').join(' ; ') || 'no page target', (e) => `port unreadable: ${e.message}`);
        throw new Error(`${err.message}; the port shows: ${seen}`);
      });
    const t = journey({ page, outDir: process.env.RUNNER_TEMP || '.', size: 'lane' });
    const DIALOG = 'dialog.wl-dialog[open]';
    const [w0, k0] = [(await money()).dvpn, await tokenBalance(to)];
    try {
      // Each deploy through the CLI shows the node's recovery phrase sheet in the window (SeedPhraseModal), over
      // everything (run 50943459014: "Wallet is covered by DIV.fixed inset-0 z-50"), and a new lane profile shows the
      // first-run welcome until Skip (run 50955600810: "covered by DIV.ob-scrim"). Closed as a person would.
      for (let i = 0; i < 10; i++) {
        const shut = await page.js(`(${closeCovers})(document)`);
        if (shut === 'none') break;
        assert(shut === 'closed', `the window could not be uncovered (${shut})`);
        await sleep(800);
      }
      await t.click('Wallet', { sel: '.nav-item' });
      await t.until(`!!document.querySelector('.wl-actions')`, 'Wallet page', 20_000);
      await t.click('Send', { within: '.wl-actions', sel: 'button' });
      await t.until(`!!document.querySelector('${DIALOG}')`, 'Send funds dialog', 10_000);
      await t.type(`${DIALOG} input[placeholder="Solana wallet address"]`, to);
      await t.type(`${DIALOG} #wl-token`, '0.000001');
      await t.click('Review transfer', { within: DIALOG, sel: 'button' });
      const box = await t.locate('Confirm and send', { within: DIALOG, sel: 'button' });
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      // Two presses as a person's double click makes them: clickCount 1 then 2, no wait between.
      for (const clickCount of [1, 2]) {
        await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount });
        await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount });
      }
      await t.until(`/Transfer (confirmed|not confirmed)/.test(document.querySelector('${DIALOG} h2')?.textContent ?? '')`, 'the send result', 120_000);
      const title = await page.js(`document.querySelector('${DIALOG} h2')?.textContent.trim()`);
      assert(title === 'Transfer confirmed', `double-clicked send ended "${title}"`);
    } finally {
      for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch((err) => console.log(`escape: ${err.message}`));
      page.close?.();
    }
    await sleep(15_000);
    const [w1, k1] = [(await money()).dvpn, await tokenBalance(to)];
    const got = Math.round((k1 - k0) * 1e6);
    const left = Math.round((w0 - w1) * 1e6);
    assert(got === 1 && left === 1, `double click on Confirm and send: the node key got ${got / 1e6}, the wallet lost ${left / 1e6} (want 0.000001 once)`);
    return 'double click on "Confirm and send" in the window: 0.000001 tDVPN left once';
  },
  // A6/E3/P5/P7 (memory/TEST-LIST.md): Claim all through the window, its Withdraw confirm double-clicked. Every live node
  // with earnings (a paid session first where there are none) is withdrawn exactly once: wallet + earnings + node keys
  // conserved, every node's earnings 0 after, the wallet up by their sum, and the window says how many it withdrew.
  async claimAll() {
    const nodes = live.slice(0, 4);
    if (nodes.length < 2) return 'skipped: fewer than 2 live nodes (checked)';
    for (const id of nodes) {
      if (!(Number((await call(`nodes.status ${id}`, 120_000))?.revenueDVPN ?? 0) > 0)) await ACTIONS.session(id);
    }
    const list = await call('nodes.list');
    const keys = nodes.map((id) => list.find((x) => x.id === id)?.operatorAddress);
    assert(keys.every(Boolean), 'a node has no key address');
    const total = async () => {
      const wallet = (await money()).dvpn;
      let revenue = 0;
      let key = 0;
      for (const [i, id] of nodes.entries()) {
        revenue += Number((await call(`nodes.status ${id}`, 120_000))?.revenueDVPN ?? 0);
        key += await tokenBalance(keys[i]);
      }
      return { wallet, revenue, key };
    };
    const before = await total();
    assert(before.revenue > 0, 'no earnings to claim after paid sessions');
    const page = await attachWhere(9333, '!!window.api && !!document.querySelector(".nav-item")', { ms: 60_000, what: 'the app window', width: 1280, height: 720 });
    const t = journey({ page, outDir: process.env.RUNNER_TEMP || '.', size: 'lane' });
    let said = '';
    try {
      for (let i = 0; i < 10; i++) {
        const shut = await page.js(`(${closeCovers})(document)`);
        if (shut === 'none') break;
        assert(shut === 'closed', `the window could not be uncovered (${shut})`);
        await sleep(800);
      }
      await t.click('Earnings', { sel: '.nav-item' });
      await t.until(`!!document.querySelector('.claim-button:not([disabled])')`, 'Claim all enabled', 120_000);
      await t.click('Claim all', { sel: '.claim-button' });
      await t.until(`!!document.querySelector('.confirm[role=alertdialog]')`, 'the Withdraw question', 10_000);
      const box = await t.locate('Withdraw', { within: '.confirm[role=alertdialog]', sel: 'button' });
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      for (const clickCount of [1, 2]) {
        await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount });
        await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount });
      }
      await t.until(`[...document.querySelectorAll('.toast')].some((e) => /Withdrew/.test(e.textContent))`, 'the Claim all result', 15 * 60_000);
      said = await page.js(`[...document.querySelectorAll('.toast')].map((e) => e.textContent.trim()).find((x) => /Withdrew/.test(x)) ?? ''`);
    } finally {
      page.close?.();
    }
    await sleep(20_000);
    const after = await total();
    const sum = (x) => x.wallet + x.revenue + x.key;
    assert(Math.abs(sum(after) - sum(before)) < 1e-6, `Claim all: tDVPN not conserved ${JSON.stringify(before)} → ${JSON.stringify(after)}`);
    assert(after.revenue < 1e-6 && after.key < 1e-6, `Claim all left ${after.revenue} earned and ${after.key} on node keys (said "${said}")`);
    assert(Math.abs(after.wallet - before.wallet - before.revenue - before.key) < 1e-6, `wallet ${before.wallet} → ${after.wallet}, expected +${before.revenue + before.key}`);
    assert(/Withdrew .* from \d+ node/.test(said) && !/failed/.test(said), `the window said "${said}"`);
    for (const id of nodes) await waitStatus(id, 'online', 300_000);
    return `Claim all over ${nodes.length} nodes, Withdraw double-clicked: +${(after.wallet - before.wallet).toFixed(6)} tDVPN once; window: "${said.slice(0, 80)}"`;
  },
  // J9 (memory/TEST-LIST.md): the window and the CLI give the same answer for the same read, back to back: the wallet,
  // every node's record and the earnings summary (top-level numbers). Moving values (times, ages) are left out.
  async windowVsCli() {
    const page = await attachWhere(9333, '!!window.api', { ms: 60_000, what: 'the app window', width: 1280, height: 720 });
    const diffs = [];
    // start/end: the summary's range is "now minus 30 days" at each call (run 50943459014: a few ms apart).
    const MOVING = /at$|time|^ts$|ago|latency|seen|updated|uptime|readat|checked|elapsed|ms$|^since|^start$|^end$/i;
    const compare = (what, a, b) => {
      for (const k of Object.keys(a ?? {})) {
        if (MOVING.test(k) || !(k in (b ?? {}))) continue;
        const [x, y] = [a[k], b[k]];
        if (x === null || ['string', 'number', 'boolean'].includes(typeof x)) {
          if (typeof x === 'number' && typeof y === 'number' ? Math.abs(x - y) > 1e-9 : x !== y) diffs.push(`${what}.${k}: window ${JSON.stringify(x)}, CLI ${JSON.stringify(y)}`);
        }
      }
    };
    try {
      compare('wallet', await page.js('window.api.wallet.get()', 30_000), await call('wallet.get'));
      const [wn, cn] = [await page.js('window.api.nodes.list()', 30_000), await call('nodes.list')];
      const ids = (l) => (l ?? []).map((n) => n.id).sort().join(',');
      if (ids(wn) !== ids(cn)) diffs.push(`node ids: window ${ids(wn)}, CLI ${ids(cn)}`);
      for (const n of wn ?? []) compare(`node ${n.id.slice(0, 8)}`, n, (cn ?? []).find((x) => x.id === n.id));
      compare('earnings 30d', await page.js(`window.api.earnings.summary({ range: '30d', split: 'hosting' })`, 60_000),
        await call('earnings.summary --range 30d --split hosting', 120_000));
    } finally {
      page.close?.();
    }
    assert(!diffs.length, `window and CLI differ: ${diffs.slice(0, 6).join('; ')}`);
    return 'window and CLI agree on the wallet, every node record and the 30-day earnings';
  },
  // G6 (memory/TEST-LIST.md): the person logs out and signs in with another (empty) wallet while a deploy runs, then
  // comes back. The deploy ends within 10 min (done for the first wallet, or a plain failure), the other wallet is never
  // charged, and back on the first wallet the node is either online or removable: nothing is stranded.
  async switchDuringDeploy() {
    assert(deploys < MAX_DEPLOYS, `deploy cap ${MAX_DEPLOYS} reached`);
    const me = (await call('wallet.get'))?.address;
    const port = BASE_PORT + 10 * portSlot++;
    const started = await call(`deploy.start --moniker cl${LANE}-sw-${Date.now().toString(36).slice(-4)} --gb 0.002 --hr 0.001 --lease 0.001 ` +
      `--service wireguard --port ${port} --host ${PUBLIC_IP} --skip-port-check --remember ${WHERE}`, 120_000);
    deploys += 1;
    for (const until = Date.now() + 10 * 60_000; Date.now() < until; await sleep(300)) {
      const st = await call(`deploy.status ${started.jobId}`).catch(() => null);
      if (!st || ['fund', 'keygen', 'configure', 'done', 'error'].includes(st.phase)) break;
    }
    const otherFile = path.join(process.env.RUNNER_TEMP || '.', `other-${LANE}.json`);
    const { Keypair } = await import('@solana/web3.js');
    writeFileSync(otherFile, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
    const out = await call('wallet.logout').then(() => 'logged out', (err) => `logout refused: ${String(err.message).slice(0, 120)}`);
    let other = null;
    if (out === 'logged out') other = (await call(`wallet.importKey --file "${otherFile}"`))?.address;
    // Under the other wallet the job is not that wallet's (run 50936464241: every deploy.status failed for 10 min). Note
    // what it answers, give the deploy 3 min to run on, then come back and wait for its end under the lane wallet.
    const underOther = await call(`deploy.status ${started.jobId}`).then((r) => `status ${r?.phase}`, (err) => `refused: ${String(err.message).slice(0, 80)}`);
    await sleep(180_000);
    let otherMoney = null;
    if (other) {
      otherMoney = await money();
      await call('wallet.logout');
      await call(`wallet.importKey --file "${KEYFILE}"`);
    }
    rmSync(otherFile, { force: true });
    assert((await call('wallet.get'))?.address === me, 'could not sign back in with the lane wallet');
    let st;
    let lastErr = '';
    for (const until = Date.now() + 10 * 60_000; Date.now() < until; await sleep(5_000)) {
      st = await call(`deploy.status ${started.jobId}`).catch((err) => {
        lastErr = String(err.message).slice(0, 120);
        return st;
      });
      if (st && ['done', 'error', 'cancelled'].includes(st.phase)) break;
    }
    // A finished deploy's last frame is kept 60 s only (deploy.ts): one that ended during the 3 min under the other
    // wallet has no status any more (run 50943459014), so its end is read from the node record.
    let ended = st?.phase;
    if (!ended) {
      const rec = (await call('nodes.list')).find((x) => x.id === started.nodeId);
      ended = !rec ? 'cancelled' : rec.status === 'online' ? 'done' : rec.status === 'error' ? 'error' : `unknown (record "${rec.status}"${lastErr ? `, deploy.status: ${lastErr}` : ''})`;
    }
    assert(['done', 'error', 'cancelled'].includes(ended), `deploy still "${ended}" 10 min after coming back to the lane wallet (under the other wallet: ${underOther})`);
    if (otherMoney) assert(otherMoney.sol === 0 && otherMoney.dvpn === 0, `the other wallet shows ${otherMoney.sol} SOL ${otherMoney.dvpn} tDVPN after the switch`);
    const n = (await call('nodes.list')).find((x) => x.id === started.nodeId);
    let fate = 'no record left (money back before funding)';
    if (n) {
      const on = await waitStatus(started.nodeId, 'online', 240_000).then(() => true, () => false);
      if (on) {
        live.push(started.nodeId);
        fate = 'node online on the first wallet';
      } else {
        await call(`nodes.remove ${started.nodeId}`, 600_000);
        let left;
        for (const until = Date.now() + 5 * 60_000; Date.now() < until; await sleep(10_000)) {
          left = (await call('nodes.list')).find((x) => x.id === started.nodeId);
          if (!left || left.removalStage === 'unbonding') break;
        }
        assert(!left || left.removalStage === 'unbonding', `removal after the wallet switch stuck at "${left?.removalStage ?? left?.status}"`);
        fate = `node read "${n.status}", removed (${left ? 'bond unbonding' : 'record gone'})`;
      }
    }
    return `${out}${other ? `, other wallet signed in (deploy.status there: ${underOther})` : ''} mid-deploy: deploy ended "${ended}"; back on the lane wallet: ${fate}`;
  },
  // G6 removal half (memory/TEST-LIST.md): log out and sign in another wallet while a removal runs. The removal
  // reaches unbonding (or is gone) within 10 min of coming back, the other wallet is never charged, and the lane
  // wallet is signed in again with the node list whole.
  async switchDuringRemove(id) {
    const me = (await call('wallet.get'))?.address;
    const others = (await call('nodes.list')).map((n) => n.id).filter((x) => x !== id).sort().join(',');
    const pending = call(`nodes.remove ${id}`, 600_000).catch((err) => `remove call: ${String(err.message).slice(0, 80)}`);
    let stage;
    for (const until = Date.now() + 3 * 60_000; Date.now() < until; await sleep(300)) {
      stage = (await call('nodes.list')).find((x) => x.id === id)?.removalStage;
      if (stage) break;
    }
    const otherFile = path.join(process.env.RUNNER_TEMP || '.', `other-${LANE}.json`);
    const { Keypair } = await import('@solana/web3.js');
    writeFileSync(otherFile, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
    const out = await call('wallet.logout').then(() => 'logged out', (err) => `logout refused: ${String(err.message).slice(0, 120)}`);
    let otherMoney = null;
    let listUnderOther = null;
    if (out === 'logged out') {
      await call(`wallet.importKey --file "${otherFile}"`);
      listUnderOther = (await call('nodes.list').catch(() => [])).some((x) => x.id === id);
      await sleep(120_000);
      otherMoney = await money();
      await call('wallet.logout');
      await call(`wallet.importKey --file "${KEYFILE}"`);
    }
    rmSync(otherFile, { force: true });
    live.splice(live.indexOf(id), 1);
    assert((await call('wallet.get'))?.address === me, 'could not sign back in with the lane wallet');
    const said = await Promise.race([pending, sleep(1_000).then(() => 'still running')]);
    let n;
    const past = ['unbonding', 'withdraw-bond', 'sweep', 'done'];
    for (const until = Date.now() + 10 * 60_000; Date.now() < until; await sleep(10_000)) {
      n = (await call('nodes.list')).find((x) => x.id === id);
      if (!n || past.includes(n.removalStage)) break;
      // A removal the switch stopped is picked up again by Remove, as a person would press it.
      if (n.removalError) await call(`nodes.remove ${id}`, 600_000).catch((err) => console.log(`  remove again: ${String(err.message).slice(0, 160)}`));
    }
    assert(!n || past.includes(n.removalStage), `removal stuck at "${n?.removalStage}" (error: ${n?.removalError?.message?.slice(0, 120) ?? '-'}) 10 min after coming back`);
    if (otherMoney) assert(otherMoney.sol === 0 && otherMoney.dvpn === 0, `the other wallet shows ${otherMoney.sol} SOL ${otherMoney.dvpn} tDVPN after the switch`);
    assert(listUnderOther !== true, 'the other wallet listed the lane wallet\'s node');
    const after = (await call('nodes.list')).map((x) => x.id).filter((x) => x !== id).sort().join(',');
    assert(after === others, 'the other nodes of the lane wallet changed across the switch');
    return `${out} at removal stage "${stage ?? 'none yet'}", other wallet signed in 2 min (node not listed there, nothing charged); back: removal ${n ? `at "${n.removalStage}"` : 'finished'}${typeof said === 'string' ? ` (${said})` : ''}`;
  },
  // D5 (memory/TEST-LIST.md): a wallet with no SOL at all. Deploy and send are refused at once, by name (SOL, how
  // much), before anything is paid or half done; no raw program error. Free: the empty wallet is made here and dropped.
  async emptyWallet() {
    const me = (await call('wallet.get'))?.address;
    const nodesBefore = (await call('nodes.list')).map((n) => n.id).sort().join(',');
    const file = path.join(process.env.RUNNER_TEMP || '.', `empty-${LANE}.json`);
    const { Keypair } = await import('@solana/web3.js');
    writeFileSync(file, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
    const RAW = /Simulation failed|custom program error|0x[0-9a-f]{1,4}\b|insufficient lamports|AccountNotFound|Attempt to debit/i;
    const said = [];
    const problems = [];
    try {
      await call('wallet.logout');
      await call(`wallet.importKey --file "${file}"`);
      const t = Date.now();
      const dep = await call(`deploy.start --moniker cl${LANE}-empty --gb 0.002 --hr 0.001 --lease 0.001 --service wireguard ` +
        `--port ${BASE_PORT + 10 * portSlot++} --host ${PUBLIC_IP} --skip-port-check ${WHERE}`, 120_000)
        .then((r) => (r?.ok === false ? `refused: ${r.error}` : `accepted (job ${r?.jobId})`), (err) => `refused: ${err.message}`);
      said.push(`deploy ${Math.round((Date.now() - t) / 1000)} s`);
      if (!/^refused: .*needs at least [\d.]+ SOL/.test(dep)) problems.push(`deploy with no SOL: ${dep.slice(0, 200)}`);
      else if (RAW.test(dep)) problems.push(`deploy refusal shows a raw error: ${dep.slice(0, 200)}`);
      const jobs = await call('deploy.status').catch(() => []);
      if (Array.isArray(jobs) && jobs.filter(Boolean).length) problems.push(`the refused deploy left ${jobs.length} job(s) listed`);
      const send = await call(`wallet.send --to ${me} --amount 0.01`, 120_000)
        .then((r) => (r?.ok === false ? `refused: ${r.error}` : `answered ${JSON.stringify(r).slice(0, 80)}`), (err) => `refused: ${err.message}`);
      if (!/^refused: .*(SOL|fee|tDVPN|balance|enough)/i.test(send)) problems.push(`send with no SOL: ${send.slice(0, 200)}`);
      else if (RAW.test(send)) problems.push(`send refusal shows a raw error: ${send.slice(0, 200)}`);
      said.push(`send: ${send.slice(9, 90)}`);
    } finally {
      await call('wallet.logout').catch((err) => problems.push(`logout from the empty wallet: ${err.message}`));
      await call(`wallet.importKey --file "${KEYFILE}"`);
      rmSync(file, { force: true });
    }
    assert((await call('wallet.get'))?.address === me, 'could not sign back in with the lane wallet');
    assert((await call('nodes.list')).map((n) => n.id).sort().join(',') === nodesBefore, 'the node list changed across the empty wallet');
    assert(!problems.length, problems.join('; '));
    return `empty wallet: deploy and send refused by name (${said.join('; ')}); lane wallet and its nodes back`;
  },
  // B11 (memory/TEST-LIST.md): many nodes on one server, port blocks packed end to end and of mixed sizes (one
  // protocol = 5 ports; every third node runs two protocols, a block of its own size). Fills the lane up to
  // --max-deploys (12 = 10 more nodes, 22 = 20). Before each deploy, one into the block just used must be refused
  // before any money moves. Then every node of the lane is online at once.
  async denseHost() {
    const n = MAX_DEPLOYS - deploys;
    if (n < 3) return `skipped: ${n} deploy(s) left under --max-deploys (checked)`;
    let port = BASE_PORT + 2000;
    const t = Date.now();
    const sizes = [];
    for (let i = 0; i < n; i++) {
      if (i > 0) {
        const before = await money();
        const r = await call(`deploy.start --moniker cl${LANE}-overlap --gb 0.002 --hr 0.001 --lease 0.001 --service wireguard ` +
          `--port ${port - 1} --host ${PUBLIC_IP} --skip-port-check ${WHERE}`, 120_000)
          .then((x) => (x?.ok === false ? `refused: ${x.error}` : `accepted (job ${x?.jobId})`), (err) => `refused: ${err.message}`);
        assert(r.startsWith('refused'), `a deploy into the port block of node ${i} was not refused: ${r.slice(0, 160)}`);
        await sameMoney(before, 'the refused overlapping deploy');
      }
      const protocols = i % 3 === 2 ? 'wireguard,v2ray' : '';
      await deployOne({ protocols, port });
      if (protocols) sixNode = undefined; // two protocols, not the six of sixProtocols
      const rec = (await call('nodes.list')).find((x) => x.id === live[live.length - 1]);
      const size = Number(rec?.portCount) || 5;
      sizes.push(size);
      port += size;
    }
    const list = await call('nodes.list');
    const ours = list.filter((x) => live.includes(x.id));
    const notOnline = ours.filter((x) => x.status !== 'online').map((x) => `${x.id.slice(0, 8)} ${x.status}`);
    assert(!notOnline.length, `with ${ours.length} nodes on the host, not online: ${notOnline.join(', ')}`);
    return `${n} more nodes on this host (${ours.length} running at once), port blocks of ${[...new Set(sizes)].join(' and ')} packed end to end, ` +
      `each overlapping deploy refused before money; all online after ${Math.round((Date.now() - t) / 60_000)} min`;
  },
  // D8 (memory/TEST-LIST.md): "Find my nodes" over a wallet history of thousands of transactions (the devnet funder,
  // about 9,000, read only: needs no key and saves nothing). The scan pages it all within 10 min, counts what an
  // independent read counts, and the app answers other calls while it runs. No money moves.
  async longHistory() {
    const ADDRESS = '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj';
    let count = 0;
    for (let before; ; ) {
      const page = await rpc('getSignaturesForAddress', [ADDRESS, { limit: 1000, ...(before ? { before } : {}) }]);
      count += page.length;
      if (page.length < 1000) break;
      before = page[page.length - 1].signature;
    }
    assert(count > 2000, `the long-history address has only ${count} transactions: not a long history`);
    const nodesBefore = (await call('nodes.list')).map((n) => n.id).sort().join(',');
    const t = Date.now();
    const scan = call(`nodes.discover --wallet ${ADDRESS}`, 900_000);
    const slow = [];
    for (let i = 0; i < 3; i++) {
      await sleep(20_000);
      const t1 = Date.now();
      await call('wallet.get', 60_000);
      if (Date.now() - t1 > 10_000) slow.push(`wallet.get ${Math.round((Date.now() - t1) / 1000)} s`);
    }
    const r = await scan;
    const sec = Math.round((Date.now() - t) / 1000);
    assert(sec <= 600, `the scan of ${count} transactions took ${sec} s`);
    assert(!r?.incomplete, `the scan says it is incomplete: ${String(r?.incomplete).slice(0, 160)}`);
    assert(Number(r?.scannedTxs) >= count * 0.98, `the scan read ${r?.scannedTxs} transactions, the chain lists ${count}`);
    assert(!slow.length, `the app was slow to answer during the scan: ${slow.join(', ')}`);
    assert((await call('nodes.list')).map((n) => n.id).sort().join(',') === nodesBefore, 'a read-only scan changed the node list');
    return `Find my nodes over ${count} transactions: read ${r.scannedTxs} in ${sec} s, the app answered meanwhile, nothing saved`;
  },
  // C2 (memory/TEST-LIST.md): the Docker engine that runs this lane's nodes is stopped (service and socket) with
  // nodes in the profile. Every read still answers within a minute, no node keeps reading "online" for 5 min, the app
  // does not crash, and once the engine is back every node is online again (its container restarts with the engine).
  async engineOff() {
    if (LOCAL_DOCKER || process.platform !== 'linux') return 'skipped: Linux host engine only (checked)';
    const sh = (cmd) => execFileSync('bash', ['-c', cmd], { stdio: 'inherit' });
    const ids = (await call('nodes.list')).map((n) => n.id);
    let problem = '';
    const notes = [];
    sh('sudo systemctl stop docker.socket docker.service');
    try {
      for (const c of ['nodes.list', 'wallet.refreshBalance', 'earnings.summary', ...live.map((id) => `nodes.status ${id}`)]) {
        const t = Date.now();
        const r = await call(c, 90_000).then(() => 'answer', (err) => (/timed? ?out/i.test(err.message) ? 'hang' : 'error'));
        const sec = Math.round((Date.now() - t) / 1000);
        if (r === 'hang' || sec > 60) {
          problem = `engine off: ${c} gave no answer for ${sec} s`;
          break;
        }
      }
      if (!problem && live.length) {
        let shown;
        let seen;
        for (const until = Date.now() + 5 * 60_000; Date.now() < until; await sleep(10_000)) {
          shown = await call(`nodes.get ${live[0]}`).catch((err) => ({ status: `error: ${err.message}` }));
          if (shown?.status !== 'online') break;
          seen = await call(`nodes.status ${live[0]}`, 90_000).catch((err) => ({ error: err.message }));
        }
        const facts = seen && JSON.stringify({ answers: seen.answers, publicEndpointDown: seen.publicEndpointDown, health: seen.health?.label ?? seen.health, error: String(seen.error ?? '').slice(0, 120) });
        if (shown?.status === 'online') problem = `engine off: the node still reads "online" after 5 min (status read: ${facts})`;
        else notes.push(`node reads "${shown?.status}" with the engine off`);
      }
      const left = (await call('nodes.list')).map((n) => n.id);
      if (!problem && ids.some((x) => !left.includes(x))) problem = 'engine off: nodes dropped from the list';
    } finally {
      sh('sudo systemctl start docker.socket docker.service');
    }
    if (!problem) {
      for (const l of live) {
        try {
          await waitStatus(l, 'online', 300_000);
        } catch (err) {
          problem = `engine back: ${err.message}`;
          break;
        }
      }
    }
    assert(!problem, problem);
    return `engine stopped: reads answered, ${notes.join(', ') || 'no node to watch'}; engine back: ${live.length} node(s) online`;
  },
  // C7 (memory/TEST-LIST.md): this computer's disk is full under the app's profile (Linux: the profile on a tmpfs
  // with no room left). The app starts or stops with a message, a settings save is answered (saved or refused, never
  // a hang), the node list and wallet survive, every JSON file still parses, and once there is room again the app
  // starts and the change can be saved. The real profile is put back afterwards.
  async diskFull() {
    if (process.platform !== 'linux' || !STOP_APP || !START_APP) return 'skipped: Linux with --stop-app/--start-app only (checked)';
    const dir = profileDir();
    const before = (await call('nodes.list')).map((n) => n.id).sort();
    const walletBefore = (await call('wallet.get'))?.address;
    cli.close();
    execFileSync('bash', [STOP_APP], { stdio: 'inherit' });
    const keep = path.join(path.dirname(dir), `${path.basename(dir)}.before-full`);
    rmSync(keep, { recursive: true, force: true });
    cpSync(dir, keep, { recursive: true });
    const used = Number(execFileSync('du', ['-sk', dir]).toString().split(/\s/)[0]);
    const sh = (cmd) => execFileSync('bash', ['-c', cmd], { stdio: 'inherit' });
    let problem = '';
    let note = '';
    try {
      sh(`sudo mount -t tmpfs -o size=${used + 2048}k,uid=$(id -u),gid=$(id -g),mode=0700 snm-full '${dir}'`);
      sh(`cp -a '${keep}/.' '${dir}/' && (dd if=/dev/zero of='${dir}/.filler' bs=64k 2>/dev/null || true) && df -k '${dir}' | tail -1`);
      let up = true;
      const logFile = path.join(process.env.RUNNER_TEMP || '.', 'app.log');
      const logFrom = existsSync(logFile) ? statSync(logFile).size : 0;
      try {
        execFileSync('bash', [START_APP], { stdio: 'inherit' });
        await connectCli();
      } catch (err) {
        up = false;
        // P4: not starting on a full disk is fine only when the app says why (a dialog, also on stderr); a process
        // with no window and nothing said is the silent start C7 was.
        const said = existsSync(logFile) ? readFileSync(logFile, 'utf8').slice(logFrom) : '';
        if (!/cannot start|is full|cannot write to its data folder/i.test(said)) {
          const tail = said.trim().split('\n').slice(-3).join(' | ').slice(0, 200);
          problem = `disk full: the app did not start and said nothing about the disk (${String(err.message).slice(0, 60)}; log: ${tail || 'empty'})`;
        }
        note = `disk full: the app refused to start, saying why`;
        try {
          execFileSync('bash', [STOP_APP], { stdio: 'inherit' });
        } catch (stopErr) {
          console.log(`stop after refused start: ${stopErr.message}`);
        }
      }
      if (up) {
        const r = await call(`settings.set --json '${JSON.stringify({ rpcMaxPerSecond: 7 })}'`, 60_000)
          .then(() => 'saved', (err) => (/timed? ?out/i.test(err.message) ? 'hang' : `refused: ${String(err.message).slice(0, 120)}`));
        if (r === 'hang') problem = 'disk full: a settings save got no answer in 60 s';
        note = `disk full: app up, settings save ${r}`;
        const ids = (await call('nodes.list')).map((n) => n.id).sort();
        if (!problem && before.some((x) => !ids.includes(x))) problem = 'disk full: nodes missing from the list';
        cli.close();
        execFileSync('bash', [STOP_APP], { stdio: 'inherit' });
      }
      for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
        const body = readFileSync(path.join(dir, f), 'utf8');
        try {
          if (body.trim()) JSON.parse(body);
        } catch (err) {
          if (!problem) problem = `disk full: ${f} left unreadable (${err.message})`;
        }
      }
      // Room again: the same profile, filler gone.
      rmSync(path.join(dir, '.filler'), { force: true });
      execFileSync('bash', [START_APP], { stdio: 'inherit' });
      await connectCli();
      const ids = (await call('nodes.list')).map((n) => n.id).sort();
      if (!problem && before.some((x) => !ids.includes(x))) problem = 'room again: nodes missing from the list';
      const w = await call('wallet.get').catch((err) => ({ error: err.message }));
      if (!problem && w?.address !== walletBefore) problem = `room again: wallet reads ${w?.address ?? w?.error}`;
      await call(`settings.set --json '${JSON.stringify({ rpcMaxPerSecond: 0 })}'`).catch((err) => {
        if (!problem) problem = `room again: settings save refused: ${err.message}`;
      });
    } catch (err) {
      problem = problem || `disk full round: ${err.message}`;
    } finally {
      cli?.close();
      try {
        execFileSync('bash', [STOP_APP], { stdio: 'inherit' });
      } catch (err) {
        console.log(`stop before restore: ${err.message}`);
      }
      sh(`sudo umount '${dir}' || sudo umount -l '${dir}' || true`);
      rmSync(dir, { recursive: true, force: true });
      cpSync(keep, dir, { recursive: true });
      rmSync(keep, { recursive: true, force: true });
      execFileSync('bash', [START_APP], { stdio: 'inherit' });
      await connectCli();
    }
    for (const l of live) await waitStatus(l, 'online', 300_000);
    assert(!problem, problem);
    return `${note}; JSON files whole, ${before.length} node(s) and the wallet kept, saves work once there is room; profile put back`;
  },
  // C7 (memory/TEST-LIST.md), second half: the profile folder is read-only (Linux: chmod a-w on the folder and its
  // files). The app starts or stops with a message, a settings save is answered (never a hang), and once the folder is
  // writable again the app starts with every node and the wallet, and saves work.
  async readOnlyProfile() {
    if (process.platform !== 'linux' || !STOP_APP || !START_APP) return 'skipped: Linux with --stop-app/--start-app only (checked)';
    const dir = profileDir();
    const before = (await call('nodes.list')).map((n) => n.id).sort();
    const walletBefore = (await call('wallet.get'))?.address;
    const sh = (cmd) => execFileSync('bash', ['-c', cmd], { stdio: 'inherit' });
    cli.close();
    execFileSync('bash', [STOP_APP], { stdio: 'inherit' });
    let problem = '';
    let note = '';
    try {
      sh(`chmod -R a-w '${dir}'`);
      let up = true;
      const logFile = path.join(process.env.RUNNER_TEMP || '.', 'app.log');
      const logFrom = existsSync(logFile) ? statSync(logFile).size : 0;
      try {
        execFileSync('bash', [START_APP], { stdio: 'inherit' });
        await connectCli();
      } catch (err) {
        up = false;
        // Not starting is fine; starting silently is not (run 50955600810: the app left with nothing on screen).
        // The app says why on stderr and in a dialog (profile-check.ts); the dialog keeps it running.
        const said = existsSync(logFile) ? readFileSync(logFile, 'utf8').slice(logFrom) : '';
        let alive = true;
        try {
          execFileSync('pgrep', ['-f', '[Ee]lectron \\. --no-sandbox'], { stdio: 'ignore' });
        } catch (gone) {
          alive = !gone;
        }
        if (!/cannot write to its data folder/.test(said)) {
          const tail = said.trim().split('\n').slice(-3).join(' | ').slice(0, 200);
          problem = `read-only: the app ${alive ? 'never answered' : 'left'} and said nothing about its data folder (${String(err.message).slice(0, 60)}; log: ${tail || 'empty'})`;
        }
        note = `read-only: the app refused to start, naming the data folder${alive ? ', its dialog open' : ''}`;
        execFileSync('bash', [STOP_APP], { stdio: 'inherit' });
      }
      if (up) {
        const r = await call(`settings.set --json '${JSON.stringify({ rpcMaxPerSecond: 7 })}'`, 60_000)
          .then(() => 'saved', (err) => (/timed? ?out/i.test(err.message) ? 'hang' : `refused: ${String(err.message).slice(0, 120)}`));
        if (r === 'hang') problem = 'read-only: a settings save got no answer in 60 s';
        note = `read-only: app up, settings save ${r}`;
        cli.close();
        execFileSync('bash', [STOP_APP], { stdio: 'inherit' });
      }
    } catch (err) {
      problem = problem || `read-only round: ${err.message}`;
    } finally {
      sh(`chmod -R u+w '${dir}'`);
    }
    execFileSync('bash', [START_APP], { stdio: 'inherit' });
    await connectCli();
    const ids = (await call('nodes.list')).map((n) => n.id).sort();
    if (!problem && before.some((x) => !ids.includes(x))) problem = 'writable again: nodes missing from the list';
    const w = await call('wallet.get').catch((err) => ({ error: err.message }));
    if (!problem && w?.address !== walletBefore) problem = `writable again: wallet reads ${w?.address ?? w?.error}`;
    await call(`settings.set --json '${JSON.stringify({ rpcMaxPerSecond: 0 })}'`).catch((err) => {
      if (!problem) problem = `writable again: settings save refused: ${err.message}`;
    });
    for (const l of live) await waitStatus(l, 'online', 300_000);
    assert(!problem, problem);
    return `${note}; writable again: ${before.length} node(s) and the wallet kept, saves work`;
  },
  // C5 (memory/TEST-LIST.md): the app starts with no way to the chain (its only RPC is the fault proxy, hanging every
  // call), then the network comes back. The CLI comes up, reads answer within 2 min (an answer or a plain error, never
  // a hang), every node is still listed, and once the network is back the balance reads right without a restart.
  async offlineStart() {
    if (!PROXY || !STOP_APP || !START_APP) return 'skipped: needs --proxy, --stop-app and --start-app (checked)';
    const mode = (q) => fetch(`${PROXY}/mode?${q}`, { method: 'POST' }).then((r) => r.text());
    const before = (await call('nodes.list')).map((n) => n.id).sort();
    const m0 = await money();
    await call(`settings.set --json '${JSON.stringify({ rpcUrls: [PROXY] })}'`);
    await mode('fail=hang&scope=all');
    let problem = '';
    let note = '';
    try {
      cli.close();
      execFileSync('bash', [STOP_APP], { stdio: 'inherit' });
      const t0 = Date.now();
      execFileSync('bash', [START_APP], { stdio: 'inherit' });
      await connectCli();
      note = `CLI up in ${Math.round((Date.now() - t0) / 1000)} s offline`;
      const after = (await call('nodes.list')).map((n) => n.id).sort();
      const missing = before.filter((x) => !after.includes(x));
      if (missing.length) problem = `offline start lost ${missing.length} of ${before.length} node(s) from the list`;
      // H5b (sweep-H): the first chain call after an offline start is a deploy's balance check; it must answer (a
      // refusal: nothing can be checked or funded offline) within a minute. A job id instead is cancelled at once.
      {
        const t = Date.now();
        const r = await call(`deploy.start --moniker cl${LANE}-off --gb 0.002 --hr 0.001 --lease 0.001 --service wireguard --port ${BASE_PORT + 800} ` +
          `--host ${PUBLIC_IP} --skip-port-check ${WHERE}`, 150_000)
          .then((x) => x, (err) => ({ refused: err.message }));
        const sec = Math.round((Date.now() - t) / 1000);
        if (r?.jobId) {
          await call(`deploy.cancel ${r.jobId}`).catch((err) => console.log(`cancel offline deploy: ${err.message}`));
          problem = `offline: deploy.start began a deploy (job ${r.jobId.slice(0, 8)}) with no way to check the balance`;
        } else if (/timed? ?out/i.test(r?.refused ?? '') || sec > 60) {
          problem = `offline: the first deploy.start gave no answer for ${sec} s (H5b)`;
        } else note += `; first deploy.start offline refused in ${sec} s`;
      }
      for (const c of ['wallet.refreshBalance', 'earnings.summary']) {
        if (problem) break;
        const t = Date.now();
        const r = await call(c, 150_000).then(() => 'answer', (err) => (/timed? ?out/i.test(err.message) ? 'hang' : 'error'));
        const sec = Math.round((Date.now() - t) / 1000);
        if (r === 'hang' || sec > 120) problem = `${c} offline: no answer for ${sec} s`;
        else note += `; ${c} offline: ${r} in ${sec} s`;
      }
      await mode('fail=none');
      if (!problem) {
        let back = null;
        for (const until = Date.now() + 120_000; Date.now() < until && !back; await sleep(10_000)) {
          const m = await money().catch(() => null);
          if (m && Math.abs(m.sol - m0.sol) < 0.001 && Math.abs(m.dvpn - m0.dvpn) < 1e-6) back = m;
        }
        if (!back) problem = `network back: the balance did not read ${m0.sol} SOL ${m0.dvpn} tDVPN within 2 min without a restart`;
      }
    } catch (err) {
      problem = `offline start: ${err.message}`;
    } finally {
      await mode('fail=none').catch((err) => console.log(`proxy reset failed: ${err.message}`));
      await call(`settings.set --json '${JSON.stringify({ rpcUrls: [PROXY, process.env.DEVNET_RPC_URL, 'https://api.devnet.solana.com'].filter(Boolean) })}'`)
        .catch((err) => console.log(`RPC list not restored: ${err.message}`));
    }
    for (const l of live) await waitStatus(l, 'online', 300_000);
    assert(!problem, problem);
    return `${note}; ${before.length} node(s) listed; balance right once the network was back, no restart`;
  },
  // D4 (memory/TEST-LIST.md): a send signed with an expired blockhash (proxy stale-hash: the next blockhash answer is
  // one at least 90 s old), or whose confirmation answers come 90 s late (slow-confirm). 0.01 tDVPN to this lane's node
  // key lands exactly once or not at all, and the app's answer says which: never twice, never "ok" with nothing landed.
  async staleSend(id) {
    if (!PROXY) return 'skipped: no --proxy (checked)';
    const to = (await call('nodes.list')).find((x) => x.id === id)?.operatorAddress;
    assert(to, 'node has no key address');
    // D9: stale-reads, an RPC lagging 60 s behind on every balance and account read while the send runs.
    const fault = ['stale-hash', 'slow-confirm', 'stale-reads'][Math.floor(rand() * 3)];
    const mode = (q) => fetch(`${PROXY}/mode?${q}`, { method: 'POST' }).then((r) => r.text());
    // stale-hash needs a blockhash the proxy saw 90 s ago: make the app read one, then wait.
    if (fault === 'stale-hash') {
      await call('wallet.refreshBalance').catch((err) => console.log(`warm-up read: ${err.message}`));
      await call(`wallet.send --to ${to} --amount 0.000001`, 180_000).catch((err) => console.log(`warm-up send: ${err.message}`));
      await sleep(95_000);
    }
    // stale-reads needs reads the proxy saw 60 s ago: the wallet's and the node key's.
    if (fault === 'stale-reads') {
      await call('wallet.refreshBalance').catch((err) => console.log(`warm-up read: ${err.message}`));
      await call(`nodes.status ${id}`).catch((err) => console.log(`warm-up read: ${err.message}`));
      await sleep(65_000);
    }
    const [t0, w0] = [await tokenBalance(to), (await money()).dvpn];
    await mode(`fail=${fault}&scope=app&times=1`);
    let answer;
    try {
      answer = await call(`wallet.send --to ${to} --amount 0.01`, 300_000).then((r) => (r?.ok === false ? `refused: ${r.error}` : 'ok'), (err) => `error: ${String(err.message).slice(0, 160)}`);
    } finally {
      await mode('fail=none');
    }
    await sleep(30_000);
    const got = Math.round(((await tokenBalance(to)) - t0) * 1e6) / 1e6;
    const w1 = (await money()).dvpn;
    assert(got === 0 || got === 0.01, `${fault}: the node key received ${got} for one send of 0.01`);
    assert(Math.abs(w0 - w1 - got) < 1e-6, `${fault}: wallet ${w0} → ${w1}, node key +${got}`);
    assert(!(answer === 'ok' && got === 0), `${fault}: the app answered ok, nothing landed`);
    return `${fault}: send ${got ? 'landed once' : 'did not land'}; the app answered ${answer.slice(0, 120)}`;
  },
  // D1 (memory/TEST-LIST.md): the first RPC (the fault proxy) answers every call with 429, 503, or never (hang), drawn.
  // The app must carry on through its next RPC: reads answer, a 0.01 tDVPN send to a node key of this lane lands once,
  // and once the fault clears, everything answers through the first RPC again.
  async rpcFault(id) {
    if (!PROXY) return 'skipped: no --proxy (checked)';
    const to = (await call('nodes.list')).find((x) => x.id === id)?.operatorAddress;
    assert(to, 'node has no key address');
    // D3: 'slow' is a first RPC that answers everything, 8 s late: reads and the send must still be done in time.
    const fault = ['429', '503', 'hang', 'slow'][Math.floor(rand() * 4)];
    const mode = (q) => fetch(`${PROXY}/mode?${q}`, { method: 'POST' }).then((r) => r.text());
    const t0 = await tokenBalance(to);
    const w0 = (await money()).dvpn;
    await mode(`fail=${fault}&scope=all`);
    const slow = [];
    try {
      for (const c of ['wallet.refreshBalance', `nodes.status ${id}`, 'earnings.summary', `network.node ${id}`]) {
        const t = Date.now();
        await call(c, 180_000);
        const sec = Math.round((Date.now() - t) / 1000);
        if (sec > 60) slow.push(`${c.split(' ')[0]} ${sec} s`);
      }
      await call(`wallet.send --to ${to} --amount 0.01`, 300_000);
    } finally {
      await mode('fail=none');
    }
    await sleep(20_000);
    const got = Math.round(((await tokenBalance(to)) - t0) * 1e6) / 1e6;
    const w1 = (await money()).dvpn;
    assert(got === 0.01, `RPC ${fault}: the send reported ok, the key received ${got}`);
    assert(Math.abs(w0 - w1 - 0.01) < 1e-6, `RPC ${fault}: wallet ${w0} → ${w1} for one send of 0.01`);
    assert(!slow.length, `RPC ${fault}: the app fell back, but slowly (${slow.join(', ')})`);
    return `first RPC ${fault}: reads and a send went through the next RPC, landed once`;
  },
  // G2 (memory/TEST-LIST.md): two withdraws of the same node's earnings sent at once (as the window and the CLI would).
  // Earnings leave once: wallet + node revenue + node key are conserved, the wallet gains the revenue once, and the
  // second answer is a success with nothing left or a plain refusal.
  async twinWithdraw(id) {
    if (!(Number((await call(`nodes.status ${id}`, 120_000))?.revenueDVPN ?? 0) > 0)) await ACTIONS.session(id);
    const key = (await call('nodes.list')).find((x) => x.id === id)?.operatorAddress;
    const total = async () => {
      const [w, st, k] = [await money(), await call(`nodes.status ${id}`, 120_000), await tokenBalance(key)];
      return { wallet: w.dvpn, revenue: Number(st?.revenueDVPN ?? 0), key: k };
    };
    const before = await total();
    assert(before.revenue > 0, 'no revenue to withdraw after a paid session');
    const one = () => cli.run(`nodes.withdraw --nodeId ${id}`, 300_000).catch((err) => ({ ok: false, error: err.message }));
    const answers = await Promise.all([one(), one()]);
    await sleep(20_000);
    const after = await total();
    const sum = (x) => x.wallet + x.revenue + x.key;
    assert(Math.abs(sum(after) - sum(before)) < 1e-6, `two withdraws at once: tDVPN not conserved ${JSON.stringify(before)} → ${JSON.stringify(after)}`);
    assert(after.wallet - before.wallet <= before.revenue + before.key + 1e-6, `two withdraws at once paid ${after.wallet - before.wallet}, more than the ${before.revenue} earned`);
    const said = answers.map((a) => (a.ok ? 'ok' : `refused "${String(a.error).slice(0, 100)}"`));
    const bad = answers.filter((a) => !a.ok).map((a) => String(a.error)).filter((e) => /\n|^\s*at\s|Error: [A-Z][a-zA-Z]+Error/.test(e));
    assert(!bad.length, `a refusal is not plain: ${bad[0]?.slice(0, 200)}`);
    assert(answers.some((a) => a.ok), `both withdraws refused: ${said.join(' / ')}`);
    return `two withdraws at once: ${said.join(' / ')}; +${(after.wallet - before.wallet).toFixed(6)} tDVPN once`;
  },
  // G4: two deploys to the same server sent at once (deploy.ts locks per host). Both must finish, or the second is
  // refused in a plain sentence before money moves; every node the chain has is in the list and runs.
  async twinDeploy() {
    assert(deploys + 2 <= MAX_DEPLOYS, `deploy cap ${MAX_DEPLOYS} reached`);
    const before = await money();
    const results = await Promise.all([deployOne().catch((err) => ({ err })), deployOne().catch((err) => ({ err }))]);
    const errs = results.filter((r) => r?.err).map((r) => String(r.err.message));
    const list = await call('nodes.list');
    for (const n of list ?? []) {
      if (n.nodePda && !n.removalStage && (await accountInfo(n.nodePda))) {
        assert(live.includes(n.id) || n.status === 'online', `node ${n.id.slice(0, 8)} is on chain but neither live nor online (${n.status})`);
      }
    }
    if (errs.length === 2) throw new Error(`both deploys failed: ${errs.map((e) => e.slice(0, 150)).join(' | ')}`);
    if (errs.length === 1) {
      assert(!/\n|^\s*at\s/.test(errs[0]), `second deploy refused with a raw message: ${errs[0].slice(0, 200)}`);
      const after = await money();
      // One node paid: 0.06 SOL seed + 1 tDVPN bond, plus fees. A second payment would show twice that.
      assert(before.dvpn - after.dvpn < 1.5, `one deploy refused, yet ${before.dvpn - after.dvpn} tDVPN left the wallet`);
      return `two deploys at once: one done, the other refused: "${errs[0].slice(0, 160)}"`;
    }
    return `two deploys at once to the same server: both done (${results.join('; ')})`;
  },
  // L2 (memory/TEST-LIST.md): crash the app (SIGSEGV, so Crashpad writes a real dump) while a new node's key is being
  // made (keygen, or configure after it: the status carries the phrase on one frame only, deploy.ts `carry`, so a poll
  // can miss it, rc-6b-round3; the key stays in memory to the end; the CLI shows the phrase only as redacted). Every dump written since must hold neither the lane
  // wallet's secret key nor the new node's: a local dump in clear would bypass the app password's sealing. Keys are
  // compared as bytes and never printed; the dumps are deleted. The node is then judged as killFund judges it.
  async crashDump() {
    const crash = {};
    const verdict = await killDeployAt('cd', (st) => !!st.mnemonicForBackup || st.phase === 'configure', 'new node key made, phrase in memory (keygen or configure)', { fast: true, crash });
    const secrets = [Buffer.from(JSON.parse(readFileSync(KEYFILE, 'utf8')).slice(0, 32))];
    const dumps = [];
    const walk = (d, pick) => {
      for (const e of existsSync(d) ? readdirSync(d, { withFileTypes: true }) : []) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f, pick);
        else pick(f, e.name);
      }
    };
    walk(path.join(profileDir(), 'nodes'), (f, name) => {
      if (!/\.json$/.test(name) || !/keys/.test(f) || statSync(f).mtimeMs < crash.since - 15 * 60_000) return;
      try {
        const a = JSON.parse(readFileSync(f, 'utf8'));
        if (Array.isArray(a) && a.length === 64) secrets.push(Buffer.from(a.slice(0, 32)));
      } catch (err) {
        console.log(`        · ${name}: not a key file (${err.message.slice(0, 60)})`);
      }
    });
    walk(path.join(profileDir(), 'Crashpad'), (f, name) => {
      if (/\.dmp$/.test(name) && statSync(f).mtimeMs >= crash.since - 60_000) dumps.push(f);
    });
    if (!dumps.length) return `${verdict}; the crash left no dump: nothing to leak (checked)`;
    const hits = [];
    for (const f of dumps) {
      const raw = readFileSync(f);
      const n = secrets.filter((k) => raw.indexOf(k) >= 0).length;
      if (n) hits.push(`${path.basename(f)}: ${n} key(s)`);
      rmSync(f, { force: true }); // never left on the runner
    }
    assert(!hits.length, `a crash dump holds a secret key in clear (${hits.join(', ')}; ${secrets.length} keys looked for)`);
    return `${verdict}; ${dumps.length} crash dump(s) hold none of ${secrets.length} secret keys`;
  },
  // E3 (memory/TEST-LIST.md): withdraw part of a node's earnings to another address (another node key of this lane,
  // swept back on its removal). Exactly that amount arrives there; the rest stays earned; the wallet does not move.
  async withdrawPartial(id) {
    if (!(Number((await call(`nodes.status ${id}`, 120_000))?.revenueDVPN ?? 0) > 0)) await ACTIONS.session(id);
    const list = await call('nodes.list');
    const me = list.find((x) => x.id === id);
    const other = list.find((x) => x.id !== id && x.operatorAddress && live.includes(x.id));
    if (!other) return 'only one live node: no other address of this lane to send to (checked)';
    const rev0 = Number((await call(`nodes.status ${id}`, 120_000))?.revenueDVPN ?? 0);
    assert(rev0 > 0, 'no revenue to withdraw after a paid session');
    // Half, cut to whole base units (6 decimals) so the arithmetic is exact.
    const amount = Math.floor((rev0 / 2) * 1e6) / 1e6;
    if (!(amount > 0)) return `revenue ${rev0} too small to split (checked)`;
    const [w0, d0, k0] = [(await money()).dvpn, await tokenBalance(other.operatorAddress), await tokenBalance(me.operatorAddress)];
    await call(`nodes.withdraw --nodeId ${id} --amount ${amount} --to ${other.operatorAddress}`, 300_000);
    await sleep(15_000);
    const [w1, d1, k1] = [(await money()).dvpn, await tokenBalance(other.operatorAddress), await tokenBalance(me.operatorAddress)];
    const rev1 = Number((await call(`nodes.status ${id}`, 120_000))?.revenueDVPN ?? 0);
    const got = Math.round((d1 - d0) * 1e6) / 1e6;
    assert(got === amount, `withdrew ${amount} to another address; it received ${got}`);
    assert(Math.abs(w1 - w0) < 1e-6, `a withdraw to another address moved the wallet: ${w0} → ${w1}`);
    assert(Math.abs(rev1 + (k1 - k0) - (rev0 - amount)) < 1e-6, `revenue ${rev0} − ${amount} should leave ${rev0 - amount} earned (now ${rev1}, node key ${k0} → ${k1})`);
    return `withdrew ${amount} of ${rev0} to another address: it arrived exactly, ${rev1} still earned, wallet unchanged`;
  },
  // E2 (memory/TEST-LIST.md): after a paid session, the node's recorded receipts match the chain's, one for one
  // (earnings.verifyReceipts: matched only; nothing only on the chain, only in the record, or different).
  async receipts(id) {
    await ACTIONS.session(id);
    let r;
    let n;
    for (let i = 0; i < 6; i++) {
      await sleep(15_000);
      r = await call(`earnings.verifyReceipts --range 24h --nodeId ${id}`, 300_000);
      n = (r?.nodes ?? []).find((x) => x.nodeId === id);
      if (n && n.history === 'checked' && n.matched > 0 && !n.chainOnly && !n.recordOnly && !n.different && !n.unreadable) break;
    }
    assert(n, `verifyReceipts has no row for node ${id}`);
    assert(n.history === 'checked', `receipts not checked: history ${n.history}`);
    assert(n.matched > 0, 'no receipt matched after a paid session');
    assert(!n.chainOnly && !n.recordOnly && !n.different && !n.unreadable,
      `receipts differ from the chain: ${n.chainOnly} only on the chain, ${n.recordOnly} only in the record, ${n.different} different, ${n.unreadable} unreadable`);
    return `${n.matched} receipt(s) match the chain one for one`;
  },
  // D6 (memory/TEST-LIST.md): sends at the edges, to this lane's own node key (swept back on its removal).
  // The smallest unit with a 512-byte emoji memo and with an empty memo land exactly; a 513-byte memo, an amount
  // below the smallest unit and 0 are refused by name and move nothing.
  async sendEdges(id) {
    const to = (await call('nodes.list')).find((x) => x.id === id)?.operatorAddress;
    if (!to) return 'node has no key address yet (checked)';
    const send = async (args) => {
      try {
        return await call(`wallet.send --to ${to} ${args}`, 180_000);
      } catch (err) {
        return { ok: false, error: String(err.message) };
      }
    };
    // 512 bytes of emoji is within the size limit but more than the Memo program can escape for its log (it runs out of
    // compute: run 50936464241). The app must refuse that by name with nothing moved; 512 plain bytes and a short emoji
    // memo must land.
    const memo512 = '🚀'.repeat(127) + 'abcd';
    const memo513 = memo512 + 'e';
    const plain512 = 'snm-'.repeat(128);
    const emojiShort = 'ok 🚀🌍✅ ' + 'é'.repeat(8);
    assert(Buffer.byteLength(memo512) === 512 && Buffer.byteLength(memo513) === 513 && plain512.length === 512, 'memo sizes built wrong');
    const out = [];
    for (const [what, args, want] of [
      ['513-byte memo', `--amount 0.000001 --memo "${memo513}"`, /512 bytes/],
      ['below the smallest unit', '--amount 0.0000001', /smallest (unit|step)/],
      ['zero', '--amount 0', /greater than 0|nothing to send|both 0/i],
      ['512-byte emoji memo', `--amount 0.000001 --memo "${memo512}"`, /memo.*(emoji|special characters)/i],
    ]) {
      const w0 = await money();
      const r = await send(args);
      assert(r?.ok === false, `${what}: sent (${JSON.stringify(r).slice(0, 120)})`);
      assert(want.test(String(r.error ?? '')), `${what}: refused without naming why: ${String(r.error).slice(0, 160)}`);
      await sameMoney(w0, `a refused send (${what})`);
      out.push(`${what} refused`);
      await sleep(7_000);
    }
    for (const [what, args] of [
      // D7: the largest transaction the app builds: SOL transfer + token account create + token transfer + 512-byte memo.
      ['512-byte plain memo with SOL (largest send)', `--amount 0.000001 --sol 0.000001 --memo "${plain512}"`],
      ['short emoji memo', `--amount 0.000001 --memo "${emojiShort}"`],
      ['empty memo', '--amount 0.000001 --memo ""'],
    ]) {
      const d0 = await tokenBalance(to);
      const r = await send(args);
      assert(r?.ok !== false, `${what}: refused: ${String(r?.error).slice(0, 160)}`);
      await sleep(10_000);
      const got = Math.round(((await tokenBalance(to)) - d0) * 1e6);
      assert(got === 1, `${what}: sent 0.000001, the node key received ${got / 1e6}`);
      out.push(`${what} landed exactly`);
      await sleep(7_000);
    }
    return out.join('; ');
  },
  async killOpened() {
    return killDeployAt('kx', (st) => st.phase === 'configure' && st.percent >= 64, 'open_node in flight', { jitterMs: 2500 });
  },
  // A4 (memory/TEST-LIST.md): kill -9 before any money moves, at a drawn early point: Docker check, the server preflight
  // (SSH, firewall, ports) or the image download/build. The record must settle (never "Starting"), Remove must work and
  // the wallet must be unchanged within fees. Keygen is killFund's point, verifying killOpen's.
  // The Docker check takes milliseconds and a cached image makes "image build" just as short (rc-6b-round3: all
  // missed at 100 ms polling), so the image is untagged first (running nodes keep theirs) and the download is real.
  async killEarly() {
    const points = [
      ['server preflight', (st) => st.phase === 'preflight'],
      ['image download', (st) => st.phase === 'image-build'],
    ];
    const [name, at] = points[Math.floor(rand() * points.length)];
    if (name === 'image download') {
      const tag = readFileSync(new URL('../../../src/shared/prebuilt-image-tag.ts', import.meta.url), 'utf8').match(/'([^']+)'/)?.[1];
      assert(tag, 'node image tag not found in src/shared/prebuilt-image-tag.ts');
      try {
        execSync(`docker rmi -f '${tag}'`, { stdio: 'pipe' });
      } catch (err) {
        console.log(`untag ${tag}: ${String(err.stderr || err.message).trim().slice(0, 120)} (the download may still be cached)`);
      }
    }
    return killDeployAt('ke', at, name, { fast: true });
  },
  // A11 (memory/TEST-LIST.md): the server's Docker engine restarted (systemctl restart docker, over the lane's SSH login,
  // so the Linux runner and the Windows WSL2 server run the same round) at a drawn point of a PAID deploy: in preflight,
  // after the node key is funded, or while the container starts. The deploy must end (done or a plain error) within
  // 20 min, never sit in a phase. Then the chain judges: node account present = the record says so and the node runs
  // (Start if needed); absent = Remove gives the key's money back within fees. Every other live node is online again.
  async engineDeploy() {
    assert(deploys < MAX_DEPLOYS, `deploy cap ${MAX_DEPLOYS} reached`);
    const points = [
      ['preflight', (st) => ['docker-check', 'image-build'].includes(st.phase)],
      ['funded', (st) => st.phase === 'keygen' || (st.phase === 'fund' && st.percent >= 40)],
      ['container start', (st) => st.phase === 'starting' || st.phase === 'verifying'],
    ];
    const [label, at] = pick(points);
    const before = await money();
    const port = BASE_PORT + 10 * portSlot++;
    const moniker = `cl${LANE}-ed-${Date.now().toString(36).slice(-4)}`;
    const started = await call(
      `deploy.start --moniker ${moniker} --gb 0.002 --hr 0.001 --lease 0.001 --service wireguard --port ${port} ` +
        `--host ${PUBLIC_IP} --skip-port-check --remember ${WHERE}`,
      120_000,
    );
    deploys += 1;
    let st;
    let restartedAt = '';
    for (const until = Date.now() + 30 * 60_000; Date.now() < until; await sleep(300)) {
      st = await call(`deploy.status ${started.jobId}`).catch(() => st);
      if (!st) continue;
      if (['done', 'error', 'cancelled'].includes(st.phase)) break;
      if (at(st)) {
        restartedAt = `${st.phase} ${st.percent}% "${st.message}"`;
        restartEngine();
        break;
      }
    }
    // A fast phase can be missed by the reads: the round then restarts the engine after the deploy, which still checks
    // that the nodes come back, and says so.
    if (!restartedAt) {
      restartedAt = `after the deploy ended at "${st?.phase}" (the ${label} point passed between two reads)`;
      restartEngine();
    }
    for (const until = Date.now() + 20 * 60_000; Date.now() < until && !DEPLOY_ENDED.includes(st?.phase); await sleep(5_000)) {
      st = nextDeployFrame(st, await call(`deploy.status ${started.jobId}`).catch(() => undefined));
    }
    assert(DEPLOY_ENDED.includes(st?.phase), `engine restarted at ${restartedAt}: deploy still at "${st?.phase}" after 20 min`);
    const said = st.expired
      ? 'deploy ended while the engine restart held the driver (its last frame expired, message not seen)'
      : st.phase === 'done' ? 'deploy done' : `deploy ${st.phase}: "${String(st.message ?? '').slice(0, 120)}"`;
    assert(!/\bat [\w.<>]+ \(|ECONNREFUSED|\/var\/run\/docker\.sock|\[object /.test(String(st.message ?? '')), `engine restarted at ${restartedAt}: raw text in the answer: ${said}`);
    let n;
    for (const until = Date.now() + 6 * 60_000; Date.now() < until; await sleep(10_000)) {
      n = (await call('nodes.list')).find((x) => x.id === started.nodeId);
      if (!n || !['loading', 'starting'].includes(n.status)) break;
    }
    const onChain = n?.nodePda ? !!(await accountInfo(n.nodePda)) : false;
    if (!onChain) {
      assert(!n?.registeredOnChain, `engine restarted at ${restartedAt}: record says opened on chain, the chain has no node account`);
      if (n) await call(`nodes.remove ${started.nodeId}`, 180_000);
      await gone(started.nodeId, `engine restarted at ${restartedAt}, then Remove`);
      const after = await money();
      assert(Math.abs(after.sol - before.sol) < 0.01 && Math.abs(after.dvpn - before.dvpn) < 0.5,
        `engine restarted at ${restartedAt}: money not back after Remove: ${before.sol} SOL ${before.dvpn} tDVPN → ${after.sol} SOL ${after.dvpn} tDVPN`);
      for (const l of live) await waitStatus(l, 'online', 300_000);
      return `engine restarted at ${restartedAt}: ${said}; not opened, Remove gave the money back within fees; ${live.length} nodes online`;
    }
    assert(n, `engine restarted at ${restartedAt}: node on chain but its record vanished`);
    assert(n.registeredOnChain, `engine restarted at ${restartedAt}: node is on chain but the record does not say so (status ${n.status})`);
    if (n.status !== 'online') await call(`nodes.start ${started.nodeId}`, 180_000);
    await waitStatus(started.nodeId, 'online', 300_000);
    live.push(started.nodeId);
    for (const l of live) await waitStatus(l, 'online', 300_000);
    return `engine restarted at ${restartedAt}: ${said}; on chain, online, kept; ${live.length} nodes online`;
  },
  // A11: the engine restarted at the first removal stage seen. Within 8 min the record must be gone or past close with the
  // node account closed; a removal the restart broke may stop with a plain error, and Remove again must then finish it.
  async engineRemove(id) {
    const node = (await call('nodes.list')).find((x) => x.id === id);
    const pending = call(`nodes.remove ${id}`, 300_000).then(() => 'answered', (err) => `remove answered: ${String(err.message).slice(0, 120)}`);
    let stage;
    for (const until = Date.now() + 3 * 60_000; Date.now() < until; await sleep(300)) {
      stage = (await call('nodes.list')).find((x) => x.id === id)?.removalStage;
      if (stage) break;
    }
    restartEngine();
    const answer = await pending;
    live.splice(live.indexOf(id), 1);
    const at = stage ? `removal stage "${stage}"` : 'before any removal stage was saved';
    const past = ['unbonding', 'withdraw-bond', 'sweep', 'done'];
    const settle = async () => {
      let n;
      for (const until = Date.now() + 8 * 60_000; Date.now() < until; await sleep(10_000)) {
        n = (await call('nodes.list')).find((x) => x.id === id);
        if (!n || past.includes(n.removalStage) || n.status === 'error') break;
      }
      return n;
    };
    let n = await settle();
    let again = '';
    if (n && !past.includes(n.removalStage)) {
      assert(n.status === 'error' || !n.removalStage, `engine restarted at ${at}: removal stuck at "${n.removalStage}" (${n.status}) 8 min later`);
      await sleep(TX_GAP_MS);
      await call(`nodes.remove ${id}`, 300_000);
      again = '; Remove again';
      n = await settle();
    }
    assert(!n || past.includes(n.removalStage), `engine restarted at ${at}${again}: removal at "${n?.removalStage}" (${n?.status}) after 8 min`);
    if (node?.nodePda) assert(!(await accountInfo(node.nodePda)), `engine restarted at ${at}: the record moved on, the node account is still open on chain`);
    removed.push(id);
    for (const l of live) await waitStatus(l, 'online', 300_000);
    return `engine restarted at ${at} (${answer})${again}: removal ${n ? `at "${n.removalStage}"` : 'done, record gone'}, node account closed; ${live.length} nodes online`;
  },
};
// Weighted: sessions and app kills are the slow ones.
const MENU = ['restart', 'stopStart', 'pricing', 'reads', 'reads', 'dockerKill', 'withdraw', 'session', 'appKill', 'pricing',
  'cancelDeploy', 'cutDeploy', 'killFund', 'killOpen', 'killOpened', 'killEarly', 'sixProtocols', 'damageFile', 'rpcFault', 'twinWithdraw', 'twinDeploy', 'crashDump', 'withdrawPartial', 'receipts', 'sendEdges', 'offlineStart', 'diskFull', 'engineOff', 'windowDoubleSend', 'windowVsCli', 'switchDuringDeploy', 'switchDuringRemove', 'readOnlyProfile', 'staleSend', 'longHistory', 'emptyWallet', 'killRemove', 'killWithdraw', 'killSend', 'claimAll', 'dockerPause'];
for (const k of ONLY) if (!(k in ACTIONS)) throw new Error(`--menu: unknown round ${k}; known: ${Object.keys(ACTIONS).join(',')}`);
const DRAW = ONLY.length ? ONLY : MENU;

// ─── Helpers of the cut-deploy rounds ───
async function money() {
  const w = await call('wallet.refreshBalance');
  return { sol: Number(w?.balanceSOL ?? NaN), dvpn: Number(w?.balanceDVPN ?? NaN) };
}
async function sameMoney(before, what) {
  const after = await money();
  // A payment moves at least 0.06 SOL and the 1 tDVPN bond; a fee-sized drift is not one.
  assert(Math.abs(after.sol - before.sol) < 0.001 && Math.abs(after.dvpn - before.dvpn) < 0.5,
    `${what} moved money: ${before.sol} SOL ${before.dvpn} tDVPN → ${after.sol} SOL ${after.dvpn} tDVPN`);
}
// --remember as the deploy screens do by default (8ca2df7): without it every app kill left each node waiting for a
// Reconnect, and every later restart/stop/session/price round on it failed (rc2 lanes 2 and 9).
async function startSpareDeploy(tag) {
  const port = BASE_PORT + 10 * portSlot++;
  const moniker = `cl${LANE}-${tag}-${Date.now().toString(36).slice(-4)}`;
  const started = await call(
    `deploy.start --moniker ${moniker} --gb 0.002 --hr 0.001 --lease 0.001 --service wireguard --port ${port} ` +
      `--host ${PUBLIC_IP} --skip-port-check --remember ${WHERE}`,
    120_000,
  );
  const st = await call(`deploy.status ${started.jobId}`).catch(() => null);
  // Funding comes after SSH, Docker, ports and the image check: still in preflight means nothing was paid yet.
  assert(!st || ['connecting', 'preflight', 'docker-check', 'image-build'].includes(st.phase),
    `the deploy was already at "${st?.phase}" when it was to be stopped before payment`);
  return { ...started, port };
}
// Starts a paid deploy, follows deploy.status and kill -9s the app on the first frame `at` accepts, restarts it, then
// judges by what the CHAIN says happened (the kill may land a step later than asked): node account missing means the
// money must come back through Remove; present means the node must come back through Start.
async function killDeployAt(tag, at, want, { jitterMs = 0, fast = false, crash = null } = {}) {
  if (!RESTART_APP) return 'skipped: no --restart-app (checked)';
  assert(deploys < MAX_DEPLOYS, `deploy cap ${MAX_DEPLOYS} reached`);
  const before = await money();
  const port = BASE_PORT + 10 * portSlot++;
  const moniker = `cl${LANE}-${tag}-${Date.now().toString(36).slice(-4)}`;
  const started = await call(
    `deploy.start --moniker ${moniker} --gb 0.002 --hr 0.001 --lease 0.001 --service wireguard --port ${port} ` +
      `--host ${PUBLIC_IP} --skip-port-check --remember ${WHERE}`,
    120_000,
  );
  deploys += 1;
  let st;
  for (const until = Date.now() + 30 * 60_000; Date.now() < until; await sleep(jitterMs || fast ? 100 : 500)) {
    st = await call(`deploy.status ${started.jobId}`).catch(() => st);
    if (!st || at(st)) break;
    if (['done', 'error', 'cancelled'].includes(st.phase)) {
      throw new Error(`deploy reached "${st.phase}" before the kill point (${want}); last: ${(st.log ?? '').slice(-200)}`);
    }
  }
  assert(st && at(st), `deploy never reached the kill point (${want}) in 30 min; last phase ${st?.phase}`);
  // jitterMs: the kill lands 0..jitterMs after the point was seen (432e9c8 only polled faster and never waited).
  const lateMs = jitterMs ? Math.round(rand() * jitterMs) : 0;
  if (lateMs) await sleep(lateMs);
  const killedAt = `${st.phase} ${st.percent}% "${st.message}"${lateMs ? ` +${lateMs} ms` : ''}`;
  cli.close();
  if (crash) {
    // L2: a real crash (SIGSEGV on the main process) so Crashpad writes a dump; the caller searches it.
    crash.since = Date.now();
    execSync("pkill -SEGV -f '[Ee]lectron (-r [^ ]+ )?\\. --no-sandbox' || true");
    await sleep(5_000);
    execFileSync('bash', [RESTART_APP], { stdio: 'inherit' });
  } else {
    execFileSync('bash', [RESTART_APP], { stdio: 'inherit' });
  }
  await connectCli();
  // The record must settle within 6 min: never "Starting"/"loading" for good.
  let n;
  for (const until = Date.now() + 6 * 60_000; Date.now() < until; await sleep(10_000)) {
    n = (await call('nodes.list')).find((x) => x.id === started.nodeId);
    if (!n || !['loading', 'starting'].includes(n.status)) break;
  }
  assert(n, `killed at ${killedAt}: the node record vanished (its key holds money until the sweep)`);
  assert(!['loading', 'starting'].includes(n.status), `killed at ${killedAt}: record still reads ${n.status} after 6 min`);
  const onChain = n.nodePda ? !!(await accountInfo(n.nodePda)) : false;
  if (!onChain) {
    assert(!n.registeredOnChain, `killed at ${killedAt}: record says opened on chain, the chain has no node account`);
    await call(`nodes.remove ${started.nodeId}`, 180_000);
    await gone(started.nodeId, `killed at ${killedAt}, then Remove`);
    // The key was funded: Remove sweeps it. Fees of init + sweep are far below the 0.06 SOL a lost funding would show.
    const after = await money();
    assert(Math.abs(after.sol - before.sol) < 0.01 && Math.abs(after.dvpn - before.dvpn) < 0.5,
      `killed at ${killedAt}: Remove did not return the node key's money: ${before.sol} SOL ${before.dvpn} tDVPN → ${after.sol} SOL ${after.dvpn} tDVPN`);
    for (const l of live) await waitStatus(l, 'online', 300_000);
    return `killed at ${killedAt}: not opened; record ${n.status}, Remove swept the key, wallet back within fees`;
  }
  assert(n.registeredOnChain, `killed at ${killedAt}: node is on chain but the record does not say so (status ${n.status})`);
  // A2 (12-22, run 50877583346): killed at "Node opened on chain", Start left the record "loading" for 5 min, online on
  // the next 5-min check. The round waits 10 min and reports how long it took, so the time is judged, not guessed.
  const t0 = Date.now();
  const was = n.status;
  if (n.status !== 'online') await call(`nodes.start ${started.nodeId}`, 180_000);
  await waitStatus(started.nodeId, 'online', 600_000);
  const tookS = Math.round((Date.now() - t0) / 1000);
  assert(tookS <= 180, `killed at ${killedAt}: record said ${was}; online only ${tookS} s after Start (a stopped node takes under 70 s)`);
  live.push(started.nodeId);
  for (const l of live) await waitStatus(l, 'online', 300_000);
  return `killed at ${killedAt}: opened on chain; record said ${n.status}, Start brought it online, kept as a live node`;
}
// A11: restart the Docker engine of the node server through the lane's SSH login (the runner itself on Linux, the
// WSL2 VM on Windows), then wait until it answers again. systemd's restart returns once dockerd is back up.
// C3: Docker Desktop quit (pipe gone, engine stopped) or its engine stopped (pipe up, 502), held for a drawn 5-60 s,
// then started again; the stand-in script waits until the engine answers. Mac (A11): colima-local.sh, quit = colima stop. Synchronous, like the server restart.
function outageLocal() {
  const [down, up] = pick([['quit', 'start'], ['engine-stop', 'engine-start']]);
  const holdMs = 5_000 + Math.floor(rand() * 55_000);
  const step = (what) => {
    try {
      // colima start took 122 s on macos-15-intel (12-22): 5 min.
      execFileSync('bash', [LOCAL_DOCKER, what], { stdio: 'inherit', timeout: 300_000 });
    } catch (err) {
      throw new Error(`local Docker stand-in ${what} failed: ${String(err.stderr ?? err.message).trim().slice(0, 200)}`);
    }
  };
  step(down);
  console.log(`        · local Docker ${down === 'quit' ? 'quit' : 'engine stopped'} for ${Math.round(holdMs / 1000)} s`);
  execFileSync(process.execPath, ['-e', `setTimeout(()=>{},${holdMs})`]);
  step(up);
}
function onServer(cmd, timeout = 120_000) {
  return execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10',
    '-i', SSH_KEY, `${SSH_USER}@127.0.0.1`, cmd], { stdio: 'pipe', timeout }).toString().trim();
}
function restartEngine() {
  if (LOCAL_DOCKER) return outageLocal();
  try {
    onServer('sudo -n systemctl restart docker');
  } catch (err) {
    throw new Error(`could not restart the server's Docker engine: ${String(err.stderr ?? err.message).trim().slice(0, 200)}`);
  }
  for (let i = 0; i < 30; i++) {
    try {
      onServer('sudo -n docker info --format "{{.ServerVersion}}"', 20_000);
      return;
    } catch (err) {
      console.log(`        · engine not back yet: ${String(err.stderr ?? err.message).trim().slice(0, 80)}`);
      execFileSync(process.execPath, ['-e', 'setTimeout(()=>{},2000)']);
    }
  }
  throw new Error("the server's Docker engine did not come back within 60 s of a restart");
}
let sixNode = null;
/** The app's profile folder: the one under the config root that holds cli-endpoint.json. */
function profileDir() {
  const root = configRoot();
  const d = readdirSync(root).find((x) => existsSync(path.join(root, x, 'cli-endpoint.json')));
  assert(d, `no app profile under ${root}`);
  return path.join(root, d);
}
/** The app's own data files (top level and metrics/): JSON and SQLite, not Chromium's or the CLI endpoint. */
function dataFiles(dir) {
  const skip = new Set(['cli-endpoint.json', 'Local State', 'Preferences']);
  const pick = (sub) => {
    const at = path.join(dir, sub);
    if (!existsSync(at)) return [];
    return readdirSync(at).filter((f) => /\.(json|sqlite|db)$/.test(f) && !skip.has(f) && !f.includes('.damaged-')
      && statSync(path.join(at, f)).isFile() && statSync(path.join(at, f)).size > 0).map((f) => path.join(sub, f));
  };
  return [...pick(''), ...pick('metrics')];
}
async function killAndRestart() {
  cli.close();
  execFileSync('bash', [RESTART_APP], { stdio: 'inherit' }); // kill -9 the app, start it again
  await connectCli();
}
/** tDVPN (Token-2022, 6 decimals) held by an address, read from the chain, not from the app. */
async function tokenBalance(owner) {
  const r = await rpc('getTokenAccountsByOwner', [owner, { mint: MINT }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
  return (r?.value ?? []).reduce((a, x) => a + Number(x.account.data.parsed.info.tokenAmount.uiAmountString ?? 0), 0);
}
async function gone(nodeId, what) {
  for (const until = Date.now() + 3 * 60_000; Date.now() < until; await sleep(5_000)) {
    if (!(await call('nodes.list')).some((x) => x.id === nodeId)) return;
  }
  throw new Error(`${what}: node record ${nodeId.slice(0, 8)} still listed after 3 min`);
}
function containerOf(nodeId) {
  const name = `sentinel-sol-${nodeId.slice(0, 12)}`;
  try {
    return execFileSync('sudo', ['-n', 'docker', 'ps', '-a', '-q', '--filter', `name=${name}`], { stdio: 'pipe' }).toString().trim() ? name : '';
  } catch (err) {
    throw new Error(`docker ps failed: ${String(err.stderr ?? err.message).trim().slice(0, 200)}`);
  }
}

// ─── Run ───
const report = { lane: LANE, started: new Date().toISOString(), rounds: [], deploys: 0, removed: [], left: [], rssMb: [] };
const save = () => writeFileSync(OUT, JSON.stringify(report, null, 2));

async function round(n, kind, fn) {
  const t0 = Date.now();
  let verdict = 'PASS';
  let detail = '';
  try {
    detail = (await fn()) ?? '';
  } catch (err) {
    detail = err.message;
    verdict = VOID_RE.test(detail) ? 'VOID' : 'FAIL';
    if (BUDGET_RE.test(detail)) {
      verdict = 'VOID';
      detail = `lane money is in bonds that unlock after removal (not waited for): ${detail.slice(0, 160)}`;
    }
  }
  const rss = appRss();
  if (rss !== null) report.rssMb.push(rss);
  report.rounds.push({ n, kind, verdict, detail: detail.slice(0, 400), seconds: Math.round((Date.now() - t0) / 1000), rssMb: rss });
  console.log(`${verdict.padEnd(4)}  lane ${LANE} round ${n} ${kind}  ${detail.slice(0, 200)}  (${left()} min left)`);
  save();
  await sleep(TX_GAP_MS);
}

await connectCli();
await call(`settings.set --json '${JSON.stringify({ rpcUrls: [PROXY, process.env.DEVNET_RPC_URL, 'https://api.devnet.solana.com'].filter(Boolean) })}'`);
const wallet = await call(`wallet.importKey --file "${KEYFILE}"`);
console.log(`lane ${LANE} wallet ${wallet?.address}`);
for (let i = 0; i < NODES; i++) await round(0, 'deploy', deployOne);

// A deploy needs 0.06 SOL + 1 tDVPN free; a removed node's bond stays locked for the hour the campaign does not wait.
// A cycle only removes a node when its replacement can be paid, so the lane never spends itself empty (rc1 lane 9:
// 27 rounds refused for money after a cycle removed the last node).
const canDeploy = async () => {
  if (deploys >= MAX_DEPLOYS) return false; // the lane's deploy cap is reached: draw a free round
  const w = await call('wallet.refreshBalance').catch(() => null);
  return !!w && (w.balanceSOL ?? 0) >= 0.07 && (w.balanceDVPN ?? 0) >= 1.05;
};
// A test session holds 0.2 tDVPN escrow and needs 0.01 SOL (node-test.ts); a little over, for the fees of the round.
const canTest = async () => {
  const w = await call('wallet.refreshBalance');
  return (w?.balanceSOL ?? 0) >= 0.012 && (w?.balanceDVPN ?? 0) >= 0.21;
};
let outOfMoney = false;
for (let n = 1; n <= ROUNDS && left() > 25; n++) {
  if (!live.length) {
    if (!(await canDeploy())) {
      outOfMoney = true;
      console.log(`lane ${LANE}: no live node and no money for one (bonds locked, not waited for): rounds end at ${n - 1}`);
      break;
    }
    await round(n, 'deploy', deployOne);
    continue;
  }
  if (n % CYCLE_EVERY === 0 && deploys < MAX_DEPLOYS && (await canDeploy())) {
    await round(n, 'cycle', async () => `${await removeOne(live[0])}; ${await deployOne()}`);
    continue;
  }
  // A deploy round the lane cannot pay for becomes a free one (rc3: 48 VOID rounds refused for money).
  // So does a session round once the lane's tDVPN is in bonds (rc8: 21 session rounds failed on money).
  const kind = await pickRound(DRAW, pick, canDeploy, canTest);
  if (!kind) {
    outOfMoney = true;
    console.log(`lane ${LANE}: only paid rounds asked for (--menu) and no money for one: rounds end at ${n - 1}`);
    break;
  }
  const id = pick(live);
  await round(n, kind, () => ACTIONS[kind](id));
}

// ─── End: remove everything, never wait for unlocks ───
for (const id of [...live]) await round(ROUNDS + 1, 'final-remove', () => removeOne(id));
report.deploys = deploys;
report.removed = removed;
report.left = live;
report.finished = new Date().toISOString();
report.outOfMoney = outOfMoney;
const count = (v) => report.rounds.filter((r) => r.verdict === v).length;
report.summary = { pass: count('PASS'), fail: count('FAIL'), void: count('VOID'), total: report.rounds.length };
save();
cli.close();
const voidPct = report.summary.void / Math.max(1, report.summary.total);
console.log(`LANE ${LANE} ${JSON.stringify(report.summary)} void ${(voidPct * 100).toFixed(1)} %`);
process.exit(report.summary.fail || voidPct > 0.05 ? 1 : 0);
