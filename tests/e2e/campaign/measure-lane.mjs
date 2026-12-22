// ─── Test campaign: one measurement lane (lanes.yml driver=measure) ───
//
//   node tests/e2e/campaign/measure-lane.mjs --keyfile K --public-ip IP --lane N --proxy http://172.17.0.1:18899
//        --counts FILE --cdp 9333 --out measure-lane-N.json [--looking-min 15] [--sessions 6] [--collect-min 15]
//        [--away-min 25] [--variant one|full|history|upgrade|soak]
//
// Variants (both sides of a pair always run the same one):
//   one      the phases below, one local node (eff1, eff2)
//   full     2 local nodes; adds faults (the app's server refuses 429, 503, then hangs, then recovers; the node and
//            client keep theirs) and hidden (window closed to the tray 20 min, then shown again: one read on return)
//   history  a node over SSH on this runner builds a history (paid sessions + withdrawals), then a NEW computer:
//            empty profile, same wallet, the server reconnected (nodes.adopt). Counts the app's first read of the
//            node's earlier withdrawals and checks the ledger it files equals the one the first computer kept
//   upgrade  the old app (--start-old) earns and withdraws, the new one opens the same profile, then the old again:
//            the ledger is equal at each switch, the node stays online, no database or ledger error in the log
//   soak     one node, paid sessions, then --soak-min (240) with nobody there: calls per hour, memory, file sizes
//
// The REAL app (Electron under Xvfb, loaded with tools/rpc-load/app-count.cjs) with a real node in Docker on this
// runner and a real paying client, on devnet. Every RPC call of the app, the node and the test client goes through
// the counting proxy (tools/rpc-load/proxy.mjs on the Docker bridge): the app reaches it on 172.17.0.1, the
// containers from 172.17.0.x. The run is split in phases, each marked in the proxy:
//   setup     settings + wallet import
//   deploy    one wireguard node in local Docker, until online
//   looking   someone at the window: a page a minute (input every 20 s)
//   paid      N paid sessions (nodes.test), 7 s apart
//   collect   the node serving, window open, someone there
//   away      no input at all (the app sees the user away after 5 min), window open
//   removal   withdraw + remove
// The report holds, per phase: proxy counts by source (app / node / client), the app's own counts (database
// statements and commits, store.json writes, screen IPC, outside HTTP) and its settings.rpcUsage.
// Both sides of a before/after pair run THIS file and the same proxy and hook: only the app differs.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AppCli, sleep, waitEndpoint } from '../ci-lib.mjs';

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const KEYFILE = opt('keyfile');
const PUBLIC_IP = opt('public-ip');
const LANE = Number(opt('lane', '0'));
// Where lanes.yml's save-lane-nodes.mjs keeps node keys at the end: written here too, right after each deploy.
const KEEP_KEYS = opt('keep-keys');
const KEEP_LIST = opt('keep-list');
const PROXY = opt('proxy', 'http://172.17.0.1:18899');
const COUNTS = opt('counts');
const CDP_PORT = Number(opt('cdp', '9333'));
const OUT = opt('out', 'measure-lane.json');
/** The chaos-lane report shape, so the campaign summary in lanes.yml reads a measure lane like any other. */
const SUMMARY = opt('summary');
const LOOKING_MIN = Number(opt('looking-min', '15'));
const SESSIONS = Number(opt('sessions', '6'));
const COLLECT_MIN = Number(opt('collect-min', '15'));
const AWAY_MIN = Number(opt('away-min', '25'));
const NETWORK_MIN = Number(opt('network-min', '10'));
const COLD_MIN = Number(opt('cold-min', '3'));
// Below Linux's ephemeral range (32768-60999): at 47020 eff5 lane 6 met an outgoing connection on 47022.
const PORT = Number(opt('port', '21000'));
const VARIANT = opt('variant', 'one');
// many: the phases of `one` with 4 nodes (the lane cap is 5 tDVPN: 4 bonds + sessions), to see what each node adds.
const NODES = Number(opt('nodes', VARIANT === 'full' ? '2' : VARIANT === 'many' ? '4' : '1'));
const BASIC = ['one', 'full', 'many', 'states', 'ssh'].includes(VARIANT);
/** Nodes on a server over SSH (this runner's own sshd), not local Docker. */
const OVER_SSH = VARIANT === 'history' || VARIANT === 'ssh';
const SSH_USER = opt('ssh-user');
const SSH_KEY = opt('ssh-key');
/** Scripts of lanes.yml: stop the app cleanly, start it (new), start the old app on the same profile. */
const STOP_APP = opt('stop-app');
const START_APP = opt('start-app');
const START_OLD = opt('start-old');
/** The app's profile folder (XDG_CONFIG_HOME): history moves it aside for the new computer. */
const PROFILE = opt('profile');
const WINDOW_CMD = opt('window-cmd');
const APP_LOG = opt('app-log');
const SOAK_MIN = Number(opt('soak-min', '240'));
/** Mac: the proxy sees the app from this address and every container from the VM's (node and client together). */
const APP_SOURCE = opt('app-source', '');
const HIDDEN_MIN = Number(opt('hidden-min', '20'));
const HISTORY_SESSIONS = Number(opt('history-sessions', '15'));
// states: a second counting proxy (failover), and the minutes of each state.
const PROXY2 = opt('proxy2', '');
const STATE_MIN = Number(opt('state-min', '5'));
if (!['one', 'full', 'many', 'states', 'ssh', 'history', 'upgrade', 'soak'].includes(VARIANT)) {
  console.error(`unknown variant ${VARIANT}`);
  process.exit(2);
}
if (!KEYFILE || !PUBLIC_IP || !COUNTS) {
  console.error('usage: measure-lane.mjs --keyfile K --public-ip IP --counts FILE [--lane N] [--proxy URL] [--cdp 9333]');
  process.exit(2);
}
const TX_GAP_MS = 7_000;

// ─── The app's CLI ───
let cli;
/** The app password while the locked phase has one set: setting it closes CLI sessions, and a new one must send it. */
let cliPassword;

async function connectCli() {
  for (const until = Date.now() + 180_000; ; await sleep(3_000)) {
    const c = new AppCli(await waitEndpoint());
    try {
      await c.connect(cliPassword);
      cli = c;
      return;
    } catch (err) {
      c.socket?.destroy();
      if (Date.now() > until || !/ECONNREFUSED|ENOENT|no welcome/.test(err.message)) throw err;
    }
  }
}
const call = async (line, ms) => {
  if (!cli?.socket || cli.socket.destroyed || !cli.socket.writable) await connectCli();
  return cli.call(line, ms);
};

// ─── The window, over the app's debugging port ───
let page;
let nextId = 1;
const waiting = new Map();
async function connectPage() {
  for (const until = Date.now() + 120_000; ; await sleep(2_000)) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json();
      const t = targets.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
      if (!t) throw new Error('no page target yet');
      page = new WebSocket(t.webSocketDebuggerUrl);
      await new Promise((ok, bad) => {
        page.onopen = ok;
        page.onerror = () => bad(new Error('debugging socket failed'));
      });
      page.onmessage = (m) => {
        const msg = JSON.parse(String(m.data));
        const w = waiting.get(msg.id);
        if (!w) return;
        waiting.delete(msg.id);
        if (msg.error) w.bad(new Error(msg.error.message));
        else w.ok(msg.result);
      };
      return;
    } catch (err) {
      if (Date.now() > until) throw new Error(`the app's window never answered on port ${CDP_PORT}: ${err.message}`);
    }
  }
}
function cdp(method, params = {}, ms = 30_000) {
  const id = nextId++;
  page.send(JSON.stringify({ id, method, params }));
  return new Promise((ok, bad) => {
    waiting.set(id, { ok, bad });
    setTimeout(() => {
      if (waiting.delete(id)) bad(new Error(`${method} timed out`));
    }, ms);
  });
}
async function evaluate(expression, ms = 30_000) {
  const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, ms);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result?.value;
}
/** A real pointer move in the window: the screens and main both take it as someone being there. */
let wiggle = 0;
async function touch() {
  wiggle = (wiggle + 1) % 2;
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 400 + wiggle * 40, y: 300 + wiggle * 20 });
}
// The hook's answer says whether the page settled, when its data showed (readyMs) and what held it (heldBy, slow
// reads): eff5 lane 3's Network screen read 10,025 ms, the settle limit, with no word on why.
const open = (route) => evaluate(`window.__nmInspect.open(${JSON.stringify(route)}).then((r) => JSON.stringify({ hash: location.hash, settled: r?.settled, readyMs: r?.readyMs, heldBy: r?.heldBy, slowReads: (r?.slowReads ?? []).slice(0, 5) }))`, 60_000);

/** What someone looking at the app opens, in order; one a minute. Same list on both sides (routes equal in rc1). */
const PAGES = [
  { name: 'overview' },
  { name: 'nodes' },
  { name: 'node-details', id: '$first', section: 'Overview' },
  { name: 'node-details', id: '$first', section: 'Earnings' },
  { name: 'node-details', id: '$first', section: 'Usage' },
  { name: 'earnings', tab: 'all' },
  { name: 'earnings', tab: 'p2p' },
  { name: 'earnings', tab: 'withdrawals' },
  { name: 'usage', tab: 'Overview' },
  { name: 'wallet' },
  { name: 'network' },
  { name: 'settings' },
  { name: 'activity' },
  { name: 'overview' },
  { name: 'nodes' },
];

// ─── Counts ───
const proxy = async (route, init) => (await fetch(`${PROXY}${route}`, init)).json();
const appCounts = () => {
  try {
    return JSON.parse(readFileSync(COUNTS, 'utf8'));
  } catch (err) {
    return { unreadable: err.message };
  }
};
/** Docker bridge address → container name, sampled through the run (test clients come and go). */
const who = { '172.17.0.1': 'app' };
function sampleContainers() {
  try {
    const ids = execFileSync('docker', ['ps', '-q'], { encoding: 'utf8' }).split(/\s+/).filter(Boolean);
    if (!ids.length) return;
    const out = execFileSync('docker', ['inspect', '-f', '{{.Name}} {{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', ...ids], { encoding: 'utf8' });
    for (const line of out.trim().split('\n')) {
      const [name, ...ips] = line.trim().split(/\s+/);
      for (const ip of ips) if (ip) who[ip] = name.replace(/^\//, '');
    }
  } catch (err) {
    console.log(`      · docker sample failed: ${err.message.split('\n')[0]}`);
  }
}
const sampler = setInterval(sampleContainers, 5_000);

/** The lane's nodes (ids in the app running now). */
let nodeIds = [];
let online = false;
const removedIds = new Set();
const report = { lane: LANE, variant: VARIANT, started: new Date().toISOString(), proxy: PROXY.replace(/\/\/.*@/, '//'), phases: [], errors: [] };
function save() {
  writeFileSync(OUT, JSON.stringify(report, null, 2));
  if (!SUMMARY) return;
  const rounds = report.phases.map((p, n) => ({ n, kind: `measure-${p.phase}`, verdict: p.ok ? 'PASS' : 'FAIL', detail: p.detail, seconds: Math.round(p.minutes * 60) }));
  const count = (v) => rounds.filter((r) => r.verdict === v).length;
  writeFileSync(SUMMARY, JSON.stringify({ lane: LANE, rounds, deploys: nodeIds.length, rssMb: [], summary: { pass: count('PASS'), fail: count('FAIL'), void: 0, total: rounds.length } }, null, 2));
}

/** Anything a phase wants kept in its report entry (set inside fn). */
let phaseExtra;
/** CPU, memory, network and block I/O of each running container (node and test clients), and the node log size. */
function containerStats() {
  try {
    const out = execFileSync('docker', ['stats', '--no-stream', '--format', '{{json .}}'], { encoding: 'utf8', timeout: 60_000 });
    const rows = {};
    for (const line of out.trim().split('\n').filter(Boolean)) {
      const j = JSON.parse(line);
      rows[j.Name] = { cpu: j.CPUPerc, mem: j.MemUsage, net: j.NetIO, block: j.BlockIO, pids: j.PIDs };
    }
    for (const name of Object.keys(rows)) {
      try {
        const logPath = execFileSync('docker', ['inspect', '-f', '{{.LogPath}}', name], { encoding: 'utf8' }).trim();
        const size = logPath ? execFileSync('sudo', ['-n', 'stat', '-c', '%s', logPath], { encoding: 'utf8' }).trim() : '';
        rows[name].logBytes = size ? Number(size) : null;
      } catch (err) {
        rows[name].logBytes = 'unreadable: ' + err.message.split('\n')[0].slice(0, 80);
      }
      // The node's own database (DB12): its growth against the sessions served, for the 128 MB copy cut-off and the
      // 64 MB/h copy budget of node-records.ts. Test clients have no /root/.dvpnd and are skipped.
      try {
        const sizes = execFileSync('docker', ['exec', name, 'sh', '-c', 'cd /root/.dvpnd 2>/dev/null || exit 0; for f in data.db data.db-wal; do [ -f $f ] && wc -c < $f || echo 0; done'],
          { encoding: 'utf8', timeout: 20_000 }).trim().split(/\s+/).filter(Boolean).map(Number);
        if (sizes.length === 2) Object.assign(rows[name], { nodeDbBytes: sizes[0], nodeWalBytes: sizes[1] });
      } catch (err) {
        rows[name].nodeDbBytes = 'unreadable: ' + err.message.split('\n')[0].slice(0, 80);
      }
    }
    return rows;
  } catch (err) {
    return { unreadable: err.message.split('\n')[0].slice(0, 120) };
  }
}

async function phase(name, fn) {
  phaseExtra = undefined;
  await fetch(`${PROXY}/mark?phase=${name}`, { method: 'POST' });
  const appBefore = appCounts();
  const t0 = Date.now();
  let ok = true;
  let detail = '';
  try {
    detail = (await fn()) ?? '';
  } catch (err) {
    ok = false;
    detail = err.message;
    report.errors.push({ phase: name, error: err.message.slice(0, 400) });
  }
  sampleContainers();
  const appAfter = appCounts();
  if (typeof appAfter.since === 'number' && typeof appBefore.since === 'number' && appAfter.since !== appBefore.since) {
    for (const k of Object.keys(appBefore)) delete appBefore[k];
    appBefore.since = -1;
  }
  const minutes = (Date.now() - t0) / 60_000;
  const delta = (k) => (typeof appAfter[k] !== 'number' ? null : appBefore.since === -1 ? appAfter[k] : typeof appBefore[k] === 'number' ? appAfter[k] - appBefore[k] : null);
  const ipc = {};
  for (const [k, v] of Object.entries(appAfter.ipcByChannel ?? {})) {
    const d = v - (appBefore.ipcByChannel?.[k] ?? 0);
    if (d) ipc[k] = d;
  }
  const hosts = {};
  for (const [k, v] of Object.entries(appAfter.httpHosts ?? {})) {
    const d = v - (appBefore.httpHosts?.[k] ?? 0);
    if (d && !k.startsWith('172.17.0.1')) hosts[k] = d;
  }
  // Who: each labelled map of the hook, what this phase added, busiest first (top 15).
  const top = (k, n = 15) => {
    const out = {};
    const rows = Object.entries(appAfter[k] ?? {}).map(([label, v]) => [label, v - (appBefore[k]?.[label] ?? 0)]).filter(([, d]) => d > 0);
    for (const [label, d] of rows.sort((a, b) => b[1] - a[1]).slice(0, n)) out[label] = d;
    return out;
  };
  // Bytes per host this phase (up/down), and the connections still open at its end.
  const netBytes = {};
  for (const [k, v] of Object.entries(appAfter.bytesByHost ?? {})) {
    const b0 = appBefore.bytesByHost?.[k] ?? { up: 0, down: 0 };
    const up = (v.up ?? 0) - (b0.up ?? 0); const down = (v.down ?? 0) - (b0.down ?? 0);
    if (up > 0 || down > 0 || v.open) netBytes[k] = { up, down, open: v.open ?? 0 };
  }
  const cpuSec = {};
  for (const [t, v] of Object.entries(appAfter.cpuSecByType ?? {})) if (typeof v === 'number') cpuSec[t] = +(v - (appBefore.cpuSecByType?.[t] ?? 0)).toFixed(2);
  const usage = await call('settings.rpcUsage', 60_000).catch((err) => ({ error: err.message }));
  // A phase that restarts the app starts its counts again: deltas across a restart mean nothing.
  const restarted = appBefore.since === -1;
  report.phases.push({
    phase: name, ok, detail: String(detail).slice(0, 400), minutes: +minutes.toFixed(2),
    app: {
      sqlStatements: delta('sqlStatements'), sqlCommits: delta('sqlCommits'), storeWrites: delta('storeWrites'),
      ipcCalls: delta('ipcCalls'), ipc, httpOutsideRpc: hosts, systemIdleSecAtEnd: appAfter.systemIdleSec ?? null,
      restarted, window: appAfter.window ?? null, mainRssMb: appAfter.mainRssMb ?? null, appMemMb: appAfter.appMemMb ?? null,
      files: appAfter.files ?? null,
      cpuMainSec: delta('cpuMainMs') === null ? null : +(delta('cpuMainMs') / 1000).toFixed(2), cpuSec,
      // Disk (DB2): write calls (all OS), bytes to the device (Linux), and the largest WAL seen in the phase.
      fsWrites: delta('fsWrites'), fsReads: delta('fsReads'), diskWriteBytes: delta('diskWriteBytes'), diskReadBytes: delta('diskReadBytes'),
      walMaxBytes: Math.max(0, ...(appAfter.series ?? []).filter((x) => x.t >= t0).map((x) => Number(x.walBytes) || 0)),
      idleWakeupsPerSec: appAfter.idleWakeups ?? null,
      netBytes, handles: appAfter.handles ?? null, userDataBytes: appAfter.userDataBytes ?? null,
      // The 30 s samples taken during this phase (memory, CPU, handles, disk): growth per hour comes from these.
      series: (appAfter.series ?? []).filter((x) => x.t >= t0),
    },
    who: {
      rpc: top('rpcByCaller'), docker: top('dockerByCaller'), timers: top('timersByCaller'),
      sqlCommits: top('sqlCommitsByCaller', 10), storeWrites: top('storeWritesByCaller', 10),
      ipcBytes: top('ipcBytes', 10), broadcasts: top('broadcasts', 10), broadcastBytes: top('broadcastBytes', 10),
      ssh: top('sshByCaller'), programs: top('procsByCaller'),
      connections: top('connsByHost', 20), tls: top('tlsByHost', 20), dns: top('dnsByHost', 20),
    },
    extra: phaseExtra,
    containers: containerStats(),
    appRpcUsage: usage,
  });
  console.log(`${ok ? 'OK  ' : 'FAIL'}  ${name.padEnd(8)} ${minutes.toFixed(1)} min  ${String(detail).slice(0, 160)}`);
  save();
}

async function hold(minutes, present) {
  const until = Date.now() + minutes * 60_000;
  while (Date.now() < until) {
    if (present) await touch().catch((err) => console.log(`      · input failed: ${err.message}`));
    await sleep(Math.min(20_000, Math.max(0, until - Date.now())));
  }
}

async function waitStatus(nodeId, want, ms) {
  let last;
  for (const until = Date.now() + ms; Date.now() < until; await sleep(5_000)) {
    await touch().catch(() => undefined);
    const n = await call(`nodes.get ${nodeId}`).catch((err) => ({ status: `error: ${err.message}` }));
    last = n?.status;
    if (last === want) return n;
  }
  throw new Error(`node ${nodeId.slice(0, 8)} not ${want} after ${ms / 1000} s (last: ${last})`);
}

/** Starts the removal of every node of the lane, once each; bonds unlock later and are left for the sweep's ledger. */
async function removeNodes(why) {
  for (const id of nodeIds) {
    if (removedIds.has(id)) continue;
    removedIds.add(id);
    console.log(`      · removing node ${id.slice(0, 8)} (${why})`);
    await call(`nodes.remove ${id}`, 180_000);
    for (const until = Date.now() + 5 * 60_000; Date.now() < until; await sleep(5_000)) {
      const still = ((await call('nodes.list')) ?? []).find((x) => x.id === id);
      if (!still || still.removalStage) break;
    }
    await sleep(TX_GAP_MS);
  }
}
// A crash anywhere still removes the node, so no lane leaves a node running on its money.
process.on('uncaughtException', (err) => void crash(err));
process.on('unhandledRejection', (err) => void crash(err));
let crashing = false;
async function crash(err) {
  if (crashing) return;
  crashing = true;
  console.log(`FAIL  driver crashed: ${err?.stack ?? err}`);
  report.errors.push({ phase: 'driver', error: String(err?.message ?? err).slice(0, 400) });
  try {
    save();
    await removeNodes('driver crashed');
  } catch (e) {
    console.log(`      · removal after the crash failed: ${e.message}`);
  }
  process.exit(1);
}

// ─── Run ───
const container = (ip) => /^172\.17\.0\.(?!1$)\d+$/.test(ip);
/** app / node / client from the proxy's source address; on a Mac, vm (node and client behind the VM's address). */
const kindOf = (ip) => (APP_SOURCE ? (ip === APP_SOURCE ? 'app' : 'vm') : !container(ip) ? 'app' : /^sentinel-sol-/.test(who[ip] ?? '') ? 'node' : 'client');
function bySourceKind(bySource = {}) {
  const out = { app: { calls: 0, refused: 0 }, node: { calls: 0, refused: 0 }, client: { calls: 0, refused: 0 }, vm: { calls: 0, refused: 0 } };
  for (const [ip, c] of Object.entries(bySource)) {
    out[kindOf(ip)].calls += c.calls;
    out[kindOf(ip)].refused += c.refused;
  }
  return out;
}
const appMethods = (bySource = {}) => {
  const m = {};
  for (const [ip, c] of Object.entries(bySource)) if (kindOf(ip) === 'app') for (const [k, v] of Object.entries(c.methods)) m[k] = (m[k] ?? 0) + v;
  return m;
};
const run = (script) => execFileSync('bash', [script], { stdio: 'inherit', env: process.env });

/** Stop the app cleanly and start `script` (the same profile unless moved), then reconnect CLI and window. */
/** Waits until the stopped app's debugging port answers no more. eff7 lane 6: the new app started 1.5 s after the old
 *  one quit, found the port still held ("bind() failed: Address already in use") and never opened it. */
async function portFreed() {
  for (const until = Date.now() + 60_000; Date.now() < until; await sleep(1_000)) {
    try {
      await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(2_000) });
    } catch (err) {
      if (err?.name !== 'TimeoutError') return;
    }
  }
  console.log(`      · port ${CDP_PORT} still answered 60 s after the app was stopped`);
}

async function restartWith(script, between) {
  try {
    cli?.close();
  } catch (err) {
    console.log(`      · CLI close: ${err.message}`);
  }
  cli = undefined;
  try {
    page?.close();
  } catch (err) {
    console.log(`      · window socket close: ${err.message}`);
  }
  run(STOP_APP);
  await portFreed();
  if (between) await between();
  run(script);
  await connectCli();
  await connectPage();
}

/** The app keeps at most 3 nodes on this computer: variant many puts the rest on the runner over SSH. */
const LOCAL_MAX = 3;

async function deployNode(i) {
  const moniker = `ms${LANE}${i}-${Date.now().toString(36).slice(-4)}`;
  const where = OVER_SSH || i >= LOCAL_MAX
    ? `--target remote --remember --ssh-host 127.0.0.1 --ssh-user ${SSH_USER} --ssh-port 22 --ssh-key-file "${SSH_KEY}"`
    : '--target local';
  const line = (w) => `deploy.start ${w} --moniker ${moniker} --gb 0.002 --hr 0.001 --lease 0.001 ` +
    `--service wireguard --port ${PORT + 10 * i} --host ${PUBLIC_IP} --skip-port-check`;
  // v0.4.0-rc1 has no --remember on deploy.start (it keeps the login with the node anyway): refused before anything moves.
  const started = await call(line(where), 120_000).catch((err) => {
    if (!/Unknown flag --remember/.test(err.message)) throw err;
    return call(line(where.replace('--remember ', '')), 120_000);
  });
  nodeIds.push(started.nodeId);
  for (const until = Date.now() + 40 * 60_000; ; await sleep(5_000)) {
    if (Date.now() > until) throw new Error('deploy did not finish in 40 min');
    await touch().catch(() => undefined);
    const st = await call(`deploy.status ${started.jobId}`);
    if (st?.phase === 'done') break;
    if (st?.phase === 'error' || st?.phase === 'cancelled') throw new Error(`deploy ${st.phase}: ${(st.log ?? '').slice(-300)}`);
  }
  await waitStatus(started.nodeId, 'online', 300_000);
  return started.nodeId;
}

/** Revenue held for the node on chain now (tDVPN): nodes.status reads it live; nodes.get has no such field. */
/** nodes.status health is { state, label, tone, detail }: the state (online, stopped, ...). */
/** A word for the node's health, whatever shape this app version answers with (a string, or nested objects). */
const healthOf = (st) => {
  let v = st?.health;
  for (let i = 0; i < 3 && v && typeof v === 'object'; i++) v = v.state ?? v.kind ?? v.level ?? v.label ?? v.status ?? JSON.stringify(v).slice(0, 60);
  return typeof v === 'string' ? v : '?';
};
const revenueOf = async (id) => Number((await call(`nodes.status ${id}`, 120_000))?.revenueDVPN ?? 0);
async function withdrawAll() {
  const done = [];
  for (const id of nodeIds) {
    if (removedIds.has(id)) continue;
    const rev = await revenueOf(id);
    if (rev > 0) {
      await call(`nodes.withdraw --nodeId ${id}`, 300_000);
      done.push(`${id.slice(0, 8)} ${rev}`);
      await sleep(TX_GAP_MS);
    }
  }
  return done.length ? `withdrew ${done.join(', ')}` : 'no revenue to withdraw';
}
async function sessions(n) {
  const results = [];
  for (const id of nodeIds) {
    for (let i = 0; i < n; i++) {
      await touch().catch(() => undefined);
      const r = await call(`nodes.test ${id}`, 900_000).catch((err) => ({ ok: false, error: err.message }));
      results.push(r?.ok ? 'ok' : `failed: ${String(r?.error ?? r?.unsupported ?? '?').slice(0, 80)}`);
      await sleep(TX_GAP_MS);
    }
  }
  const good = results.filter((r) => r === 'ok').length;
  if (!good) throw new Error(`no paid session worked: ${results.join('; ')}`);
  return `${good}/${results.length} paid sessions${good < results.length ? `: ${results.filter((r) => r !== 'ok').join('; ')}` : ''}`;
}
/** The ledger as the Earnings page totals it (tDVPN). */
async function ledger() {
  const s = await call('earnings.summary --range all --split none', 120_000);
  const payouts = await call('earnings.payouts --range all', 120_000).catch((err) => ({ error: err.message }));
  return { earned: s?.earned, paid: s?.paid, payouts: s?.payouts, lifetime: s?.lifetime, payoutRows: Array.isArray(payouts) ? payouts.length : payouts?.rows?.length ?? null };
}
const same = (a, b) => Math.abs(Number(a ?? 0) - Number(b ?? 0)) < 0.0000015;
function ledgerDiff(want, got) {
  const bad = ['earned', 'paid', 'lifetime'].filter((k) => !same(want[k], got[k]));
  return bad.length ? bad.map((k) => `${k} ${want[k]} -> ${got[k]}`).join(', ') : '';
}
/** Lines of the app log, after `from` bytes, that name a database or ledger error. */
function logErrorsSince(from) {
  if (!APP_LOG) return [];
  try {
    const text = readFileSync(APP_LOG, 'utf8').slice(from);
    return text.split('\n').filter((l) => /\berror\b/i.test(l) && /sqlite|database|ledger|earn|migrat|schema/i.test(l)).slice(0, 10);
  } catch (err) {
    return [`app log unreadable: ${err.message}`];
  }
}
const logSize = () => {
  try {
    return readFileSync(APP_LOG, 'utf8').length;
  } catch (err) {
    console.log(`      · app log: ${err.message}`);
    return 0;
  }
};
async function lookAround(minutes) {
  const until = Date.now() + minutes * 60_000;
  let opened = 0;
  for (let i = 0; Date.now() < until; i++) {
    const t = Date.now();
    await open(PAGES[i % PAGES.length]).catch((err) => console.log(`      · page ${JSON.stringify(PAGES[i % PAGES.length])}: ${err.message}`));
    opened += 1;
    await hold(Math.max(0, Math.min(60_000 - (Date.now() - t), until - Date.now())) / 60_000, true);
  }
  return `${opened} pages opened`;
}
/**
 * The app's servers: the proxy first. A node deployed over SSH is refused a private address (the app hands it only
 * public servers), so history adds the devnet server second; settings.rpcUsage shows any app call that went there.
 */
// A node on a server needs an RPC it can reach: the counting proxy stays first (the app's own calls), the public one
// second. Variant many puts its 4th node over SSH too (eff5b lanes 6/7: refused, "every RPC server is a private address").
const rpcUrls = () => ((OVER_SSH || NODES > LOCAL_MAX) && process.env.DEVNET_RPC_URL ? [PROXY, process.env.DEVNET_RPC_URL] : [PROXY]);
const windowCmd = (cmd) => writeFileSync(WINDOW_CMD, cmd);

// ─── Run ───
await connectCli();
await connectPage();
// /reset answers plain text, not JSON.
await fetch(`${PROXY}/reset`, { method: 'POST' });
if (VARIANT === 'upgrade') {
  if (!START_OLD || !STOP_APP) throw new Error('upgrade needs --start-old and --stop-app');
  await phase('old-app', async () => {
    await restartWith(START_OLD);
    return 'the old app started on the profile';
  });
}

await phase('setup', async () => {
  await call(`settings.set --json '${JSON.stringify({ rpcUrls: rpcUrls() })}'`);
  const w = await call(`wallet.importKey --file "${KEYFILE}"`);
  await touch();
  return `wallet ${String(w?.address ?? '?').slice(0, 6)}…, every RPC through the proxy`;
});

// Each node key is saved as soon as the node exists, in the files save-lane-nodes.mjs writes at the end: a CLI that
// stops answering later (eff5b lane 2, rc1 locked for good) no longer leaves a bond with the runner. The end save
// overwrites these when the CLI still answers; when it cannot connect, these stay.
async function keepNodeKeys() {
  if (!KEEP_KEYS || !KEEP_LIST) return;
  mkdirSync(KEEP_KEYS, { recursive: true, mode: 0o700 });
  const operators = [];
  const nodes = [];
  for (const n of (await call('nodes.list', 60_000)) ?? []) {
    if (!n.operatorAddress) continue;
    try {
      // Saved after each deploy: a key written by an earlier call is kept (the export refuses to write over it).
      const file = path.join(KEEP_KEYS, `${n.operatorAddress}.json`);
      if (!(statSync(file, { throwIfNoEntry: false })?.size > 0)) await call(`nodes.exportKey ${n.id} --file ${file}`, 30_000);
      operators.push(n.operatorAddress);
      nodes.push({ id: n.id, operator: n.operatorAddress, removalStage: n.removalStage ?? null });
    } catch (err) {
      console.log(`      · key of ${n.id.slice(0, 8)} not saved yet: ${err.message}`);
    }
  }
  mkdirSync(path.dirname(KEEP_LIST), { recursive: true });
  writeFileSync(KEEP_LIST, JSON.stringify({ lane: LANE, operators, nodes }, null, 2));
}

await phase('deploy', async () => {
  const out = [];
  for (let i = 0; i < NODES; i++) {
    try {
      out.push(`${(await deployNode(i)).slice(0, 8)} online`);
    } finally {
      await keepNodeKeys().catch((err) => console.log(`      · node keys not saved yet: ${err.message}`));
    }
    await sleep(TX_GAP_MS);
  }
  online = true;
  return `${OVER_SSH ? 'over SSH: ' : ''}node ${out.join(', ')}`;
});
if (!online) {
  await removeNodes('deploy failed').catch((err) => console.log(`      · removal failed: ${err.message}`));
  report.finished = new Date().toISOString();
  report.stats = await proxy('/stats');
  report.sources = who;
  save();
  console.log('no node online: measurement stops after deploy');
  process.exit(1);
}

if (BASIC) {
  await phase('looking', () => lookAround(LOOKING_MIN));
}

if (VARIANT !== 'history') {
  await phase('paid', async () => {
    await open({ name: 'node-details', id: '$first', section: 'Overview' }).catch((err) => console.log(`      · node page: ${err.message}`));
    return sessions(SESSIONS);
  });
}

if (BASIC) {
  await phase('collect', async () => {
    await open({ name: 'overview' }).catch((err) => console.log(`      · overview: ${err.message}`));
    await hold(COLLECT_MIN, true);
    return `${COLLECT_MIN} min serving, someone at the window`;
  });
}

// ─── full: faults on the app's server, then the window hidden ───
if (VARIANT === 'full') {
  for (const [fail, minutes] of [['429', 3], ['503', 3], ['hang', 2]]) {
    await phase(`fault-${fail}`, async () => {
      await fetch(`${PROXY}/mode?fail=${fail}&scope=app`, { method: 'POST' });
      await hold(minutes, true);
      const st = await proxy('/stats');
      const k = bySourceKind(st.byPhase?.[`fault-${fail}`]);
      phaseExtra = { bySource: k, appMethods: appMethods(st.byPhase?.[`fault-${fail}`]) };
      return `server ${fail} for the app ${minutes} min: app ${k.app.calls} calls (${(k.app.calls / minutes).toFixed(1)}/min), node ${k.node.calls}, client ${k.client.calls}`;
    });
  }
  await phase('recover', async () => {
    const t0 = Date.now();
    await fetch(`${PROXY}/mode?fail=none`, { method: 'POST' });
    let firstGood;
    for (const until = t0 + 5 * 60_000; Date.now() < until && firstGood === undefined; await sleep(2_000)) {
      await touch().catch(() => undefined);
      const st = await proxy('/stats');
      const t = Math.max(0, ...Object.entries(st.okAt ?? {}).filter(([ip]) => kindOf(ip) === 'app').map(([, at]) => at));
      if (t > t0) firstGood = Math.round((t - t0) / 1000);
    }
    await hold(Math.max(0, 5 * 60_000 - (Date.now() - t0)) / 60_000, true);
    const health = [];
    for (const id of nodeIds) health.push(`${id.slice(0, 8)} ${healthOf(await call(`nodes.status ${id}`, 120_000))}`);
    phaseExtra = { firstGoodAnswerSec: firstGood ?? null, health };
    if (firstGood === undefined) throw new Error(`no good answer to the app within 5 min of the server coming back (${health.join(', ')})`);
    return `first good answer ${firstGood} s after the server came back; nodes ${health.join(', ')}`;
  });
  if (WINDOW_CMD) {
    await phase('hidden', async () => {
      await open({ name: 'overview' }).catch((err) => console.log(`      · overview: ${err.message}`));
      windowCmd('hide');
      await sleep(6_000);
      const hiddenAtStart = await evaluate('document.hidden').catch((err) => `unknown: ${err.message}`);
      await hold(HIDDEN_MIN, false);
      const hiddenAtEnd = await evaluate('document.hidden').catch((err) => `unknown: ${err.message}`);
      phaseExtra = { hiddenAtStart, hiddenAtEnd, window: appCounts().window ?? null };
      if (hiddenAtStart !== true || hiddenAtEnd !== true) throw new Error(`window closed to the tray but document.hidden was ${hiddenAtStart} / ${hiddenAtEnd}`);
      return `${HIDDEN_MIN} min closed to the tray (document.hidden true)`;
    });
    await phase('return', async () => {
      windowCmd('show');
      await sleep(3_000);
      await touch().catch(() => undefined);
      await hold(3, true);
      return `window shown again, 3 min someone there (document.hidden ${await evaluate('document.hidden').catch((err) => err.message)})`;
    });
  }
}

if (BASIC) {
  await phase('away', async () => {
    await open({ name: 'overview' }).catch((err) => console.log(`      · overview: ${err.message}`));
    await hold(AWAY_MIN, false);
    const hidden = await evaluate('document.hidden').catch((err) => `unknown: ${err.message}`);
    return `${AWAY_MIN} min without input (document.hidden ${hidden}, system idle ${appCounts().systemIdleSec} s)`;
  });
}

// ─── The Network page open: the program-wide node scan (10 credits a call) at the page's pace ───
if (VARIANT === 'full') {
  await phase('network-page', async () => {
    await open({ name: 'network' });
    await hold(NETWORK_MIN, true);
    return `${NETWORK_MIN} min on the Network page, someone there`;
  });
}

// ─── states: every other state the app can be in, each a few minutes, counted like the rest ───
/** The window's own counters (CDP Performance): DOM nodes, event listeners, JS heap, layouts. */
async function pageMetrics(gc = false) {
  try {
    await cdp('Performance.enable');
    if (gc) await cdp('HeapProfiler.collectGarbage', {}, 60_000).catch((err) => console.log(`      · gc: ${err.message}`));
    const { metrics } = await cdp('Performance.getMetrics');
    const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
    return { nodes: m.Nodes, listeners: m.JSEventListeners, heapMb: +((m.JSHeapUsedSize ?? 0) / 1048576).toFixed(1), layouts: m.LayoutCount, styleRecalcs: m.RecalcStyleCount, documents: m.Documents };
  } catch (err) {
    return { unreadable: err.message };
  }
}
/** Each OS process of the app (main, window, GPU): found by the debugging port on its command line. */
const appPids = () => {
  try {
    const main = execFileSync('pgrep', ['-f', `remote-debugging-port=${CDP_PORT}`], { encoding: 'utf8' }).split(/\s+/).filter(Boolean);
    const kids = main.flatMap((pid) => {
      try { return execFileSync('pgrep', ['-P', pid], { encoding: 'utf8' }).split(/\s+/).filter(Boolean); } catch (err) { return []; }
    });
    return [...new Set([...main, ...kids])];
  } catch (err) {
    console.log(`      · app processes not found: ${err.message.split('\n')[0]}`);
    return [];
  }
};
const sudo = (...args) => execFileSync('sudo', ['-n', ...args], { encoding: 'utf8', timeout: 120_000 });
const PASS = `lane-${LANE}-pw-${Date.now().toString(36)}`;

if (VARIANT === 'ssh' && process.platform === 'linux') {
  // The server's SSH stops answering, then comes back: the app's reconnect pace (SSH sessions per minute).
  await phase('ssh-down', async () => {
    sudo('systemctl', 'stop', 'ssh.socket', 'ssh');
    try {
      await hold(STATE_MIN, true);
    } finally {
      sudo('systemctl', 'start', 'ssh');
    }
    for (const id of nodeIds) await waitStatus(id, 'online', 300_000).catch((err) => console.log(`      · ${id} not online again: ${err.message}`));
    return `SSH on the node's server stopped ${STATE_MIN} min, then started`;
  });
}

if (VARIANT === 'states') {
  // Each screen: how long it takes to open, and what it holds; then 30 visits and back, to see what stays behind.
  await phase('screens', async () => {
    const rows = [];
    for (const pg of PAGES.slice(0, 13)) {
      const t = Date.now();
      let settle = null;
      const err = await open(pg).then((r) => {
        try {
          settle = JSON.parse(r);
        } catch (parseErr) {
          console.log(`      · ${pg.name}: hook answer not read: ${parseErr.message}`);
        }
        return null;
      }, (e) => e.message);
      const openMs = Date.now() - t;
      await hold(0.5, true);
      rows.push({ page: pg.tab ? `${pg.name}/${pg.tab}` : pg.section ? `${pg.name}/${pg.section}` : pg.name, openMs, err, settle, ...(await pageMetrics()) });
    }
    const before = await pageMetrics(true);
    for (let i = 0; i < 30; i++) await open(PAGES[i % 13]).catch((err) => console.log(`      · visit ${i}: ${err.message}`));
    await open({ name: 'overview' }).catch((err) => console.log(`      · overview: ${err.message}`));
    await sleep(5_000);
    const after = await pageMetrics(true);
    phaseExtra = { screens: rows, leak: { before, after } };
    const slow = rows.filter((r) => r.openMs > 3000).map((r) => `${r.page} ${r.openMs} ms`);
    return `13 screens (slowest ${Math.max(...rows.map((r) => r.openMs))} ms${slow.length ? '; over 3 s: ' + slow.join(', ') : ''}); after 30 visits: listeners ${before.listeners} -> ${after.listeners}, DOM ${before.nodes} -> ${after.nodes}, heap ${before.heapMb} -> ${after.heapMb} MB`;
  });

  // A change on chain: how long until the app shows it, and what reading it cost.
  await phase('fresh', async () => {
    const w0 = await call('wallet.get');
    // wallet.get answers balanceSOL (eff5 lane 3 read a field that does not exist: NaN, so "never shown").
    const solOf = (w) => Number(w?.balanceSOL ?? w?.solBalance ?? w?.sol ?? NaN);
    const sol0 = solOf(w0);
    if (!Number.isFinite(sol0)) throw new Error(`wallet.get has no SOL balance: ${JSON.stringify(w0).slice(0, 200)}`);
    const t0 = Date.now();
    const sent = await call(`wallet.send --to ${w0.address} --amount 0 --sol 0.001 --memo lane-${LANE}-fresh`, 120_000);
    const sentAt = Date.now();
    let shownAfterSec = null;
    for (const until = sentAt + 3 * 60_000; Date.now() < until; await sleep(2_000)) {
      await touch().catch(() => undefined);
      const w = await call('wallet.get').catch(() => null);
      const sol = solOf(w);
      if (Number.isFinite(sol) && sol !== sol0) { shownAfterSec = Math.round((Date.now() - sentAt) / 1000); break; }
    }
    await hold(Math.max(0, 3 * 60_000 - (Date.now() - t0)) / 60_000, true);
    phaseExtra = { shownAfterSec, signature: sent?.signature ?? null };
    return shownAfterSec === null ? 'the fee did not show in the balance within 3 min' : `a send to itself showed in the balance after ${shownAfterSec} s`;
  });
  await sleep(TX_GAP_MS);

  // The app password set and the app locked, nobody there.
  // Setting the password (and locking) closes CLI sessions: each step that may close it is retried once on a new
  // session that sends the password. Whatever fails, the password comes off again, or every later phase is refused
  // (eff5 lane 3: "cli socket closed mid-request", then 7 phases and the removal refused, node key not saved).
  const closed = (err) => /socket closed|not connected|ECONNRESET|EPIPE/i.test(err.message);
  const again = async (line) => {
    try {
      return await call(line, 60_000);
    } catch (err) {
      if (!closed(err)) throw err;
      cli?.socket?.destroy();
      return call(line, 60_000);
    }
  };
  await phase('locked', async () => {
    let st;
    try {
      await call(`security.setPassword --password "${PASS}"`, 60_000).catch((err) => { if (!closed(err)) throw err; });
      cliPassword = PASS;
      cli?.socket?.destroy();
      await again('security.lock').catch((err) => { if (!closed(err)) throw err; });
      await hold(STATE_MIN, false);
      st = await again('security.status').catch((err) => ({ error: err.message }));
    } finally {
      await again(`security.unlock --password "${PASS}"`).catch((err) => console.log(`      · unlock: ${err.message}`));
      await again(`security.removePassword --password "${PASS}"`).catch((err) => console.log(`      · password not removed: ${err.message}`));
      cliPassword = undefined;
      cli?.socket?.destroy();
    }
    phaseExtra = { statusWhileLocked: st };
    return `${STATE_MIN} min locked by the app password`;
  });

  // The poll paces at their minimum, then their maximum: obeyed and clamped.
  await phase('intervals', async () => {
    const keys = ['walletRefreshIntervalSec', 'nodeRefreshIntervalSec', 'hiddenRefreshIntervalSec', 'leaseRefreshIntervalSec', 'scanIntervalSec', 'networkRefreshIntervalSec', 'leaseEndIntervalSec', 'rpcCheckIntervalSec'];
    const before = await call('settings.get');
    const marks = {};
    for (const [label, v] of [['min', 1], ['max', 100_000]]) {
      // rc1 clamps a value out of range; main refuses it and names the range ("from 10 to 600"): then that bound.
      for (const k of keys) {
        await call(`settings.set --json '${JSON.stringify({ [k]: v })}'`).catch(async (err) => {
          const range = /from (\d+) to (\d+)/.exec(err.message);
          if (!range) throw err;
          await call(`settings.set --json '${JSON.stringify({ [k]: Number(range[label === 'min' ? 1 : 2]) })}'`);
        });
      }
      const got = await call('settings.get');
      marks[label] = Object.fromEntries(keys.map((k) => [k, got?.[k] ?? null]));
      await fetch(`${PROXY}/mark?phase=intervals-${label}`, { method: 'POST' });
      await open({ name: 'overview' }).catch((err) => console.log(`      · overview: ${err.message}`));
      await hold(STATE_MIN / 2, true);
    }
    await call(`settings.set --json '${JSON.stringify(Object.fromEntries(keys.map((k) => [k, before?.[k] ?? null])))}'`);
    const st = await proxy('/stats');
    phaseExtra = { stored: marks, min: bySourceKind(st.byPhase?.['intervals-min']), max: bySourceKind(st.byPhase?.['intervals-max']) };
    return `paces set to 1 s and 100,000 s: stored as ${JSON.stringify(marks.min).slice(0, 120)} / ${JSON.stringify(marks.max).slice(0, 120)}; app calls ${phaseExtra.min.app.calls} at min, ${phaseExtra.max.app.calls} at max (${STATE_MIN / 2} min each)`;
  });

  // The first server stops answering: the app moves to the second and stays there.
  if (PROXY2) {
    await phase('failover', async () => {
      await fetch(`${PROXY2}/reset`, { method: 'POST' });
      await call(`settings.set --json '${JSON.stringify({ rpcUrls: [PROXY2, PROXY] })}'`);
      await hold(1, true);
      await fetch(`${PROXY2}/mode?fail=hang`, { method: 'POST' });
      await hold(STATE_MIN, true);
      const down = await proxy('/stats').catch(() => ({}));
      const first = await (await fetch(`${PROXY2}/stats`)).json().catch((err) => ({ error: err.message }));
      await fetch(`${PROXY2}/mode?fail=none`, { method: 'POST' });
      await call(`settings.set --json '${JSON.stringify({ rpcUrls: rpcUrls() })}'`);
      const toFirst = Object.values(first.bySource ?? {}).reduce((a, x) => a + (x.calls ?? 0), 0);
      phaseExtra = { firstServerCalls: toFirst, firstServer: first.byMethod ?? null, secondServer: bySourceKind(down.byPhase?.failover) };
      return `first server hung for ${STATE_MIN} min: ${toFirst} calls still sent to it, ${phaseExtra.secondServer.app.calls} to the second`;
    });
  }

  // The window reloaded: everything registered again exactly once.
  await phase('reload', async () => {
    const before = await pageMetrics(true);
    await evaluate('location.reload(), true').catch((err) => console.log(`      · reload: ${err.message}`));
    await sleep(8_000);
    await connectPage();
    await open({ name: 'overview' }).catch((err) => console.log(`      · overview: ${err.message}`));
    await hold(3, true);
    const after = await pageMetrics(true);
    phaseExtra = { before, after };
    return `window reloaded: listeners ${before.listeners} -> ${after.listeners}, heap ${before.heapMb} -> ${after.heapMb} MB`;
  });

  // The window closed to the tray, another program asking the CLI every 10 s.
  if (WINDOW_CMD) {
    await phase('cli-poll', async () => {
      windowCmd('hide');
      let asked = 0;
      for (const until = Date.now() + STATE_MIN * 60_000; Date.now() < until; await sleep(10_000)) {
        await call('nodes.list').catch((err) => console.log(`      · nodes.list: ${err.message}`));
        await call('wallet.get').catch((err) => console.log(`      · wallet.get: ${err.message}`));
        asked += 2;
      }
      windowCmd('show');
      await sleep(3_000);
      return `window in the tray, ${asked} CLI questions in ${STATE_MIN} min (nodes.list + wallet.get every 10 s)`;
    });
  }

  // Sleep and wake: every app process stopped (as a closed laptop stops them), then running again.
  if (process.platform === 'linux' || process.platform === 'darwin') {
    await phase('suspend', async () => {
      const pids = appPids();
      if (!pids.length) throw new Error('no app process found to stop');
      execFileSync('kill', ['-STOP', ...pids]);
      await sleep(10 * 60_000);
      execFileSync('kill', ['-CONT', ...pids]);
      const woke = Date.now();
      await fetch(`${PROXY}/mark?phase=wake`, { method: 'POST' });
      await hold(3, false);
      const st = await proxy('/stats');
      phaseExtra = { pids: pids.length, wake: bySourceKind(st.byPhase?.wake), wakeMinutes: +((Date.now() - woke) / 60_000).toFixed(1) };
      return `${pids.length} processes asleep 10 min; the 3 min after waking: app ${phaseExtra.wake.app.calls} calls`;
    });
  }

  // A slow, lossy line between the app and its server (500 ms each way, 5% lost): no early timeouts, no storm.
  if (process.platform === 'linux') {
    await phase('net-slow', async () => {
      const port = new URL(PROXY).port || '80';
      const tc = (...a) => sudo('tc', ...a);
      tc('qdisc', 'add', 'dev', 'lo', 'root', 'handle', '1:', 'prio');
      try {
        tc('filter', 'add', 'dev', 'lo', 'parent', '1:0', 'protocol', 'ip', 'u32', 'match', 'ip', 'dport', port, '0xffff', 'flowid', '1:3');
        tc('qdisc', 'add', 'dev', 'lo', 'parent', '1:3', 'handle', '30:', 'netem', 'delay', '500ms', 'loss', '5%');
        await open({ name: 'overview' }).catch((err) => console.log(`      · overview: ${err.message}`));
        await hold(STATE_MIN, true);
      } finally {
        tc('qdisc', 'del', 'dev', 'lo', 'root');
      }
      return `${STATE_MIN} min with 500 ms delay and 5% loss to the server`;
    });
  }

  // HNS on: what the node downloads and holds (container stats), and what the app does meanwhile.
  await phase('hns', async () => {
    const id = nodeIds[0];
    await call(`nodes.setHns ${id} on`, 300_000);
    await hold(2 * STATE_MIN, false);
    const stats = containerStats();
    await call(`nodes.setHns ${id} off`, 300_000);
    phaseExtra = { containers: stats };
    return `HNS on ${2 * STATE_MIN} min on ${id.slice(0, 8)}`;
  });

  // Docker stopped (the node with it), then back: the app's retry pace while it is gone.
  if (process.platform === 'linux') {
    await phase('docker-down', async () => {
      sudo('systemctl', 'stop', 'docker.socket', 'docker');
      try {
        await hold(STATE_MIN, true);
      } finally {
        sudo('systemctl', 'start', 'docker');
      }
      for (const id of nodeIds) await call(`nodes.start ${id}`, 300_000).catch((err) => console.log(`      · start ${id}: ${err.message}`));
      for (const id of nodeIds) await waitStatus(id, 'online', 300_000).catch((err) => console.log(`      · ${id} not online again: ${err.message}`));
      return `Docker stopped ${STATE_MIN} min, then started; nodes started again`;
    });
  }

  // Another wallet for a while, then the lane's again: the first one's reads stop, the new one's start once.
  await phase('wallet-switch', async () => {
    await call('wallet.logout', 60_000);
    const other = await call('wallet.create', 60_000);
    await hold(STATE_MIN / 2, true);
    await call('wallet.logout', 60_000);
    await call(`wallet.importKey --file "${KEYFILE}"`, 60_000);
    await hold(STATE_MIN / 2, true);
    const w = await call('wallet.get');
    phaseExtra = { other: String(other?.address ?? '').slice(0, 6), back: String(w?.address ?? '').slice(0, 6) };
    return `${STATE_MIN / 2} min on a new wallet, then ${STATE_MIN / 2} min back on the lane wallet`;
  });
}

// ─── Cold start: the app opened again on the same profile, its first minutes ───
async function coldStart() {
  await phase('cold-start', async () => {
    if (!STOP_APP || !START_APP) throw new Error('cold-start needs --stop-app and --start-app');
    await restartWith(START_APP);
    await open({ name: 'overview' }).catch((err) => console.log(`      · overview: ${err.message}`));
    await hold(COLD_MIN, true);
    return `opened again on the same profile, ${COLD_MIN} min on the overview`;
  });
}
if (BASIC) await coldStart();

// ─── soak: hours with nobody there ───
if (VARIANT === 'soak') {
  await phase('soak', async () => {
    await open({ name: 'overview' }).catch((err) => console.log(`      · overview: ${err.message}`));
    const samples = [];
    const t0 = Date.now();
    for (let m = 0; m < SOAK_MIN; m += 10) {
      await hold(Math.min(10, SOAK_MIN - m), false);
      const st = await proxy('/stats');
      const c = appCounts();
      samples.push({ min: Math.round((Date.now() - t0) / 60_000), rpc: bySourceKind(st.byPhase?.soak), sqlStatements: c.sqlStatements, ipcCalls: c.ipcCalls, mainRssMb: c.mainRssMb, appMemMb: c.appMemMb, files: c.files });
      phaseExtra = { samples };
      save();
    }
    const first = samples[0];
    const last = samples[samples.length - 1];
    return `${SOAK_MIN} min nobody there: app ${last.rpc.app.calls} calls (${(last.rpc.app.calls / (SOAK_MIN / 60)).toFixed(1)}/h), memory ${first.appMemMb} -> ${last.appMemMb} MB`;
  });
}

// The first minutes after a restart once hours of data have piled up.
if (VARIANT === 'soak') await coldStart();

// ─── history: a node with a past, then a new computer ───
if (VARIANT === 'history') {
  let before;
  await phase('build-history', async () => {
    await open({ name: 'node-details', id: '$first', section: 'Overview' }).catch((err) => console.log(`      · node page: ${err.message}`));
    const parts = [];
    const rounds = 3;
    for (let r = 0; r < rounds; r++) {
      parts.push(await sessions(Math.ceil(HISTORY_SESSIONS / rounds)));
      parts.push(await withdrawAll());
    }
    before = await ledger();
    phaseExtra = { ledger: before };
    if (!(before.paid > 0)) throw new Error(`no withdrawal reached the ledger: ${JSON.stringify(before)} (${parts.join('; ')})`);
    return `${parts.join('; ')}; ledger earned ${before.earned}, paid ${before.paid} in ${before.payouts} payouts`;
  });
  if (!before) throw new Error('no history was built');
  await phase('new-computer', async () => {
    if (!PROFILE || !START_APP || !STOP_APP) throw new Error('history needs --profile, --start-app and --stop-app');
    // The first computer's profile is kept aside (its keys are saved at the end like any lane's).
    await restartWith(START_APP, async () => execFileSync('mv', [PROFILE, `${PROFILE}.first-computer`]));
    nodeIds = [];
    await fetch(`${PROXY}/reset`, { method: 'POST' });
    await call(`settings.set --json '${JSON.stringify({ rpcUrls: rpcUrls() })}'`);
    await call(`wallet.importKey --file "${KEYFILE}"`);
    const r = await call(`nodes.adopt --ssh-host 127.0.0.1 --ssh-user ${SSH_USER} --ssh-port 22 --ssh-key-file "${SSH_KEY}"`, 600_000);
    const list = (await call('nodes.list')) ?? [];
    nodeIds = list.map((n) => n.id);
    if (!nodeIds.length) throw new Error(`nodes.adopt recovered nothing: ${JSON.stringify(r).slice(0, 300)}`);
    return `empty profile, same wallet, server reconnected: ${r?.outcome ?? '?'}, ${nodeIds.length} node(s) back`;
  });
  await phase('first-read', async () => {
    let after;
    const t0 = Date.now();
    // The app reads the earlier withdrawals in the background (at most every 10 min); someone is at the window.
    for (const until = t0 + 25 * 60_000; Date.now() < until; ) {
      await lookAround(5);
      after = await ledger();
      if (!ledgerDiff(before, after)) break;
    }
    const st = await proxy('/stats');
    const m = appMethods(st.byPhase?.['first-read']);
    phaseExtra = { ledgerBefore: before, ledgerAfter: after, appMethods: m, minutes: Math.round((Date.now() - t0) / 60_000) };
    const diff = ledgerDiff(before, after);
    if (diff) throw new Error(`the new computer's ledger differs from the first one's: ${diff}`);
    return `ledger equal after ${phaseExtra.minutes} min (earned ${after.earned}, paid ${after.paid}); app getSignaturesForAddress ${m.getSignaturesForAddress ?? 0}, getTransaction ${m.getTransaction ?? 0}, getTokenAccountsByOwner ${m.getTokenAccountsByOwner ?? 0}`;
  });
}

// ─── upgrade: old -> new -> old on one profile ───
if (VARIANT === 'upgrade') {
  let l0;
  await phase('earn-old', async () => {
    const w = await withdrawAll();
    l0 = await ledger();
    phaseExtra = { ledger: l0 };
    return `${w}; ledger earned ${l0.earned}, paid ${l0.paid}`;
  });
  for (const [name, script] of [['to-new', START_APP], ['back-to-old', START_OLD]]) {
    await phase(name, async () => {
      const from = logSize();
      await restartWith(script);
      await hold(10, true);
      const l = await ledger();
      const health = [];
      for (const id of nodeIds) health.push(healthOf(await call(`nodes.status ${id}`, 120_000)));
      const errors = logErrorsSince(from);
      phaseExtra = { ledger: l, health, logErrors: errors };
      const diff = l0 ? ledgerDiff(l0, l) : 'no ledger before';
      if (diff || errors.length || !health.every((h) => h === 'online')) {
        throw new Error(`after the switch: ${diff || 'ledger equal'}; nodes ${health.join(', ')}; log errors ${errors.length}: ${errors.join(' | ').slice(0, 200)}`);
      }
      return `ledger equal (earned ${l.earned}, paid ${l.paid}), nodes ${health.join(', ')}, no database error in the log`;
    });
  }
}

await phase('removal', async () => {
  await touch().catch(() => undefined);
  const out = await withdrawAll();
  await removeNodes('end of measurement');
  return `${out}; removal started for ${nodeIds.length} node(s) (bond unlock not waited for)`;
});

clearInterval(sampler);
report.finished = new Date().toISOString();
report.stats = await proxy('/stats');
report.sources = who;
save();
// Undefined after a restart whose CLI never answered (eff5b lane 2: "reading 'close'" crashed the driver).
cli?.close();
page?.close();
// One line a person can read: calls per minute of each phase, per source.
for (const [ph, bySource] of Object.entries(report.stats.byPhase ?? {})) {
  const mins = report.phases.find((p) => p.phase === ph)?.minutes || 1;
  const parts = Object.entries(bySource).map(([ip, c]) => `${who[ip] ?? ip} ${c.calls} (${(c.calls / mins).toFixed(1)}/min, refused ${c.refused})`);
  console.log(`MEASURE lane ${LANE} ${ph}: ${parts.join(' · ')}`);
}
process.exit(report.errors.length ? 1 : 0);
