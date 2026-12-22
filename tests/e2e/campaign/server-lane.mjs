#!/usr/bin/env node
// B1 (memory/TEST-LIST.md): one real deploy to a fresh server of one Linux distribution (a KVM VM booted by
// .github/live/server-vm.sh), driven through the app's CLI as the deploy screen would, then removed.
// Pass: the deploy ends "done" and the node runs and is listed on chain, then Remove takes it off chain and returns the
// key's SOL within fees; or the deploy ends in an error whose message is one plain sentence (cause, next step), no money
// is lost, and Remove clears the record. Never: a deploy that sits in a phase, a raw command output, money gone.
//   node server-lane.mjs --keyfile <lane.json> --distro <name> --ssh-port 2222 --ssh-user snm --ssh-key <file>
//                        --public-ip <ip> --lane <n> --out <report.json> [--service wireguard]
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { AppCli, accountInfo, rpc, sleep, waitEndpoint } from '../ci-lib.mjs';

// ─── Args ───
const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const KEYFILE = opt('keyfile');
const DISTRO = opt('distro');
const SSH_PORT = opt('ssh-port', '2222');
const SSH_USER = opt('ssh-user', 'snm');
const SSH_KEY = opt('ssh-key');
const PUBLIC_IP = opt('public-ip');
const LANE = Number(opt('lane', '0'));
const OUT = opt('out', 'server-lane.json');
const SERVICE = opt('service', 'wireguard');
// B7: the command that rebuilds the VM at the same address (server-vm.sh run again); empty = no rebuild check.
const REKEY_CMD = opt('rekey', '');
// The whole deploy, Docker install and image build inside a 2-CPU VM included.
const DEPLOY_MS = 40 * 60_000;

let cli;
const call = (line, ms = 120_000) => cli.call(line, ms);
const assert = (ok, msg) => {
  if (!ok) throw new Error(msg);
};
async function money() {
  const w = await call('wallet.refreshBalance');
  return { sol: Number(w?.balanceSOL ?? NaN), dvpn: Number(w?.balanceDVPN ?? NaN) };
}
/** One plain sentence for a person: no command output, no stack, no multi-line dump (ui standard). */
function plainMessage(msg) {
  const m = String(msg ?? '');
  const bad = [
    [/\n/, 'more than one line'],
    [/^\s*at\s|\(\/|node_modules|\.ts:\d+/m, 'a stack trace'],
    [/exit (code|status) \d+|stderr|Traceback|E: Unable|dpkg|\$ /i, 'command output'],
    [/…/, 'an ellipsis'],
  ].filter(([re]) => re.test(m)).map(([, why]) => why);
  if (m.length > 320) bad.push(`${m.length} characters`);
  if (!m.trim()) bad.push('empty');
  return bad;
}

const report = { lane: LANE, distro: DISTRO, service: SERVICE, started: new Date().toISOString(), phases: [] };
const save = () => writeFileSync(OUT, JSON.stringify(report, null, 2));

/** One deploy to the VM through the CLI, followed to its end (done, error, cancelled) or DEPLOY_MS. */
async function deployRun(tag) {
  const moniker = `sv${LANE}${tag}-${DISTRO.replace(/[^a-z0-9]/g, '')}`.slice(0, 24);
  const started = await call(
    `deploy.start --target remote --moniker ${moniker} --gb 0.002 --hr 0.001 --lease 0.001 --service ${SERVICE} --port 22000 ` +
      `--host ${PUBLIC_IP} --skip-port-check --remember --ssh-host 127.0.0.1 --ssh-user ${SSH_USER} --ssh-port ${SSH_PORT} ` +
      `--ssh-key-file "${SSH_KEY}"`,
    300_000,
  );
  const t0 = Date.now();
  let st;
  let last = '';
  for (const until = t0 + DEPLOY_MS; Date.now() < until; await sleep(5_000)) {
    st = await call(`deploy.status ${started.jobId}`).catch((err) => {
      console.log(`        · status read failed: ${err.message}`);
      return st;
    });
    const key = `${st?.phase} ${st?.message}`;
    if (st && key !== last) {
      last = key;
      report.phases.push({ tag, s: Math.round((Date.now() - t0) / 1000), phase: st.phase, percent: st.percent, message: st.message });
      console.log(`  ${tag || 'deploy'} ${String(Math.round((Date.now() - t0) / 1000)).padStart(5)} s  ${st.phase} ${st.percent}%  ${st.message}`);
      save();
    }
    if (['done', 'error', 'cancelled'].includes(st?.phase)) break;
  }
  return { st, started, took: Math.round((Date.now() - t0) / 1000) };
}
/** Remove a node and wait until it is past close (unbonding and later are not waited for). */
async function removeNode(nodeId) {
  await sleep(7_000);
  await call(`nodes.remove ${nodeId}`, 600_000);
  let r;
  for (const until = Date.now() + 10 * 60_000; Date.now() < until; await sleep(10_000)) {
    r = (await call('nodes.list')).find((x) => x.id === nodeId);
    if (!r || ['unbonding', 'withdraw-bond', 'sweep', 'done'].includes(r.removalStage)) break;
  }
  assert(!r || ['unbonding', 'withdraw-bond', 'sweep', 'done'].includes(r.removalStage), `Remove stuck at "${r?.removalStage}" after 10 min`);
}
// B7 (memory/TEST-LIST.md): after a good deploy and removal, the VM is rebuilt at the same address (new host keys).
// The next deploy must be refused before money moves, naming the changed key; after ssh.forgetHostKey it works.
async function rekeyCheck() {
  const before = await money();
  execFileSync('bash', ['-c', REKEY_CMD], { stdio: 'inherit', timeout: 15 * 60_000 });
  const refused = await deployRun('-rk');
  assert(refused.st?.phase !== 'done', 'the server was rebuilt with new host keys and the deploy went ahead without a word');
  const msg = String(refused.st?.message ?? '');
  assert(/host key|identity|fingerprint/i.test(msg), `rebuilt server refused, but the message does not name the host key: "${msg}"`);
  const bad = plainMessage(msg);
  assert(!bad.length, `host key refusal not plain (${bad.join(', ')}): "${msg.slice(0, 200)}"`);
  const stray = (await call('nodes.list')).find((x) => x.id === refused.started.nodeId);
  if (stray) await call(`nodes.remove ${refused.started.nodeId}`, 600_000).catch((err) => console.log(`        · stray record: ${err.message}`));
  const mid = await money();
  assert(before.sol - mid.sol < 0.001 && before.dvpn - mid.dvpn < 0.01, `host key refusal moved money: ${before.sol} → ${mid.sol} SOL`);
  await call(`ssh.forgetHostKey --host 127.0.0.1 --port ${SSH_PORT}`);
  const again = await deployRun('-rk2');
  assert(again.st?.phase === 'done', `after ssh.forgetHostKey the deploy ended "${again.st?.phase}: ${again.st?.message}"`);
  await removeNode(again.started.nodeId);
  return `rebuilt server: refused with "${msg}", no money moved; after ssh.forgetHostKey deployed in ${again.took} s and removed`;
}

async function run() {
  cli = new AppCli(await waitEndpoint());
  await cli.connect();
  await call(`settings.set --json '${JSON.stringify({ rpcUrls: [process.env.DEVNET_RPC_URL, 'https://api.devnet.solana.com'].filter(Boolean) })}'`);
  const wallet = await call(`wallet.importKey --file "${KEYFILE}"`);
  console.log(`lane ${LANE} ${DISTRO}: wallet ${wallet?.address}`);
  const before = await money();
  assert(before.sol >= 0.07 && before.dvpn >= 1.05, `lane wallet too low for one deploy: ${before.sol} SOL ${before.dvpn} tDVPN`);

  const { st, started, took } = await deployRun('');
  report.deploySeconds = took;
  assert(['done', 'error'].includes(st?.phase), `deploy still in "${st?.phase} ${st?.percent}% ${st?.message}" after ${took} s`);

  const node = (await call('nodes.list')).find((x) => x.id === started.nodeId);
  // B6: sudo that asks a password must be refused in the server checks, before any money moves (ssh.ts noSudoError).
  const mustRefuse = DISTRO.endsWith(':sudopw');
  assert(!(mustRefuse && st.phase === 'done'), 'a sudo that asks a password was accepted: the deploy ran');
  if (st.phase === 'done') {
    assert(node, 'deploy done, but the node is not in the list');
    let n;
    for (const until = Date.now() + 5 * 60_000; Date.now() < until; await sleep(10_000)) {
      n = await call(`nodes.get ${started.nodeId}`);
      if (n?.status === 'online') break;
    }
    assert(n?.status === 'online', `deploy done, node reads "${n?.status}" 5 min later`);
    assert(n.nodePda && (await accountInfo(n.nodePda)), 'deploy done, no node account on chain');
    await removeNode(started.nodeId);
    assert(!(await accountInfo(n.nodePda)), 'removed, but the node account is still open on chain');
    const after = await money();
    // The bond (1 tDVPN) unlocks after the unbonding time, not waited for (owner rule). Until then the node key keeps
    // its SOL (gas for the bond withdrawal; swept after it, node-manager.ts removal stages) and the unbonding account
    // holds about 0.002 SOL of rent: wallet + node key must be back within fees.
    const keySol = node?.operatorAddress ? Number((await rpc('getBalance', [node.operatorAddress, { commitment: 'confirmed' }]))?.value ?? 0) / 1e9 : 0;
    assert(before.sol - (after.sol + keySol) < 0.02, `SOL not returned: ${before.sol} → wallet ${after.sol} + node key ${keySol}`);
    report.keptOnNodeKey = keySol;
    const first = `deployed in ${took} s, online and listed${st.message ? ` ("${st.message}")` : ''}; removed, node account closed, SOL back within fees (${keySol} on the node key until the bond is withdrawn)`;
    return REKEY_CMD ? `${first}; ${await rekeyCheck()}` : first;
  }

  // An error: it must say what is wrong in one plain sentence, and leave no money behind.
  // The status title is always "Deployment failed"; the cause the person reads (toast, event, log) is the error line
  // (deploy.ts: push('error', 0, 'Deployment failed', `[time] ${msg}`)). Judge that line (alpine, smoke 50917886529).
  // The last log ENTRY (from its "[time]" on), not its last line: a raw multi-line error (apt output) must be judged whole.
  const cause = String(st.log ?? '').trim().split(/\n(?=\[)/).pop()?.replace(/^\[[^\]]*\]\s*/, '').trim() || st.message;
  report.error = cause;
  const bad = plainMessage(cause);
  if (node) {
    await sleep(7_000);
    // A deploy refused before any money moved drops its own record (servers lane 23): nothing to remove then.
    await call(`nodes.remove ${started.nodeId}`, 600_000).catch(async (err) => {
      if (!(await call('nodes.list')).some((x) => x.id === started.nodeId)) return;
      throw new Error(`deploy failed ("${st.message}"), then Remove failed: ${err.message}`);
    });
    for (const until = Date.now() + 10 * 60_000; Date.now() < until; await sleep(10_000)) {
      const r = (await call('nodes.list')).find((x) => x.id === started.nodeId);
      if (!r || ['unbonding', 'withdraw-bond', 'sweep', 'done'].includes(r.removalStage)) break;
    }
  }
  const after = await money();
  const lostSol = before.sol - after.sol;
  const lostDvpn = before.dvpn - after.dvpn;
  // A bond already sent stays locked (not waited for); anything else beyond fees is lost money.
  assert(lostSol < 0.02 && (lostDvpn < 0.01 || Math.abs(lostDvpn - 1) < 0.01),
    `deploy failed ("${st.message}"); money not back: ${before.sol} SOL ${before.dvpn} tDVPN → ${after.sol} SOL ${after.dvpn} tDVPN`);
  if (mustRefuse) {
    assert(lostSol < 0.001 && lostDvpn < 0.01, `sudo with a password refused only after money moved: ${lostSol} SOL ${lostDvpn} tDVPN`);
    assert(/sudo/i.test(st.message), `sudo with a password refused, but the message does not say sudo: "${st.message}"`);
  }
  assert(!bad.length, `deploy failed with a message that is not plain (${bad.join(', ')}): "${st.message.slice(0, 300)}"`);
  // A refusal with a plain message is the app working; the distro itself is then a support question for the owner.
  return `REFUSED in ${took} s with a plain message: "${cause}"; money back`;
}

let verdict = 'PASS';
let detail;
try {
  detail = await run();
  if (detail.startsWith('REFUSED')) verdict = 'REFUSED';
} catch (err) {
  verdict = 'FAIL';
  detail = err.message;
}
report.verdict = verdict;
report.detail = detail;
report.finished = new Date().toISOString();
save();
cli?.close();
console.log(`${verdict} lane ${LANE} ${DISTRO} (${SERVICE}): ${detail}`);
process.exit(verdict === 'FAIL' ? 1 : 0);
