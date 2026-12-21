// ─── Test campaign: one measurement lane (lanes.yml driver=measure) ───
//
//   node tests/e2e/campaign/measure-lane.mjs --keyfile K --public-ip IP --lane N --proxy http://172.17.0.1:18899
//        --counts FILE --cdp 9333 --out measure-lane-N.json [--looking-min 15] [--sessions 6] [--collect-min 15]
//        [--away-min 25]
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
import { readFileSync, writeFileSync } from 'node:fs';
import { AppCli, sleep, waitEndpoint } from '../ci-lib.mjs';

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const KEYFILE = opt('keyfile');
const PUBLIC_IP = opt('public-ip');
const LANE = Number(opt('lane', '0'));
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
const PORT = Number(opt('port', '47000'));
if (!KEYFILE || !PUBLIC_IP || !COUNTS) {
  console.error('usage: measure-lane.mjs --keyfile K --public-ip IP --counts FILE [--lane N] [--proxy URL] [--cdp 9333]');
  process.exit(2);
}
const TX_GAP_MS = 7_000;

// ─── The app's CLI ───
let cli;
async function connectCli() {
  for (const until = Date.now() + 180_000; ; await sleep(3_000)) {
    const c = new AppCli(await waitEndpoint());
    try {
      await c.connect();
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
const open = (route) => evaluate(`window.__nmInspect.open(${JSON.stringify(route)}).then(() => location.hash || 'opened')`, 60_000);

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

let nodeId;
let online = false;
let removed = false;
const report = { lane: LANE, started: new Date().toISOString(), proxy: PROXY.replace(/\/\/.*@/, '//'), phases: [], errors: [] };
function save() {
  writeFileSync(OUT, JSON.stringify(report, null, 2));
  if (!SUMMARY) return;
  const rounds = report.phases.map((p, n) => ({ n, kind: `measure-${p.phase}`, verdict: p.ok ? 'PASS' : 'FAIL', detail: p.detail, seconds: Math.round(p.minutes * 60) }));
  const count = (v) => rounds.filter((r) => r.verdict === v).length;
  writeFileSync(SUMMARY, JSON.stringify({ lane: LANE, rounds, deploys: nodeId ? 1 : 0, rssMb: [], summary: { pass: count('PASS'), fail: count('FAIL'), void: 0, total: rounds.length } }, null, 2));
}

async function phase(name, fn) {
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
  const minutes = (Date.now() - t0) / 60_000;
  const delta = (k) => (typeof appAfter[k] === 'number' && typeof appBefore[k] === 'number' ? appAfter[k] - appBefore[k] : null);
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
  const usage = await call('settings.rpcUsage', 60_000).catch((err) => ({ error: err.message }));
  report.phases.push({
    phase: name, ok, detail: String(detail).slice(0, 400), minutes: +minutes.toFixed(2),
    app: {
      sqlStatements: delta('sqlStatements'), sqlCommits: delta('sqlCommits'), storeWrites: delta('storeWrites'),
      ipcCalls: delta('ipcCalls'), ipc, httpOutsideRpc: hosts, systemIdleSecAtEnd: appAfter.systemIdleSec ?? null,
    },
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

/** Starts the removal of the lane's node, once; the bond unlocks later and is left for the sweep's ledger. */
async function removeNode(why) {
  if (!nodeId || removed) return;
  removed = true;
  console.log(`      · removing node ${nodeId.slice(0, 8)} (${why})`);
  await call(`nodes.remove ${nodeId}`, 180_000);
  for (const until = Date.now() + 5 * 60_000; Date.now() < until; await sleep(5_000)) {
    const still = ((await call('nodes.list')) ?? []).find((x) => x.id === nodeId);
    if (!still || still.removalStage) break;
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
    await removeNode('driver crashed');
  } catch (e) {
    console.log(`      · removal after the crash failed: ${e.message}`);
  }
  process.exit(1);
}

// ─── Run ───
await connectCli();
await connectPage();
// /reset answers plain text, not JSON.
await fetch(`${PROXY}/reset`, { method: 'POST' });

await phase('setup', async () => {
  await call(`settings.set --json '${JSON.stringify({ rpcUrls: [PROXY] })}'`);
  const w = await call(`wallet.importKey --file "${KEYFILE}"`);
  await touch();
  return `wallet ${String(w?.address ?? '?').slice(0, 6)}…, every RPC through the proxy`;
});

await phase('deploy', async () => {
  const started = await call(
    `deploy.start --target local --moniker ms${LANE}-${Date.now().toString(36).slice(-4)} --gb 0.002 --hr 0.001 --lease 0.001 ` +
      `--service wireguard --port ${PORT} --host ${PUBLIC_IP} --skip-port-check`,
    120_000,
  );
  nodeId = started.nodeId;
  for (const until = Date.now() + 40 * 60_000; ; await sleep(5_000)) {
    if (Date.now() > until) throw new Error('deploy did not finish in 40 min');
    await touch().catch(() => undefined);
    const st = await call(`deploy.status ${started.jobId}`);
    if (st?.phase === 'done') break;
    if (st?.phase === 'error' || st?.phase === 'cancelled') throw new Error(`deploy ${st.phase}: ${(st.log ?? '').slice(-300)}`);
  }
  await waitStatus(nodeId, 'online', 300_000);
  online = true;
  return `node ${nodeId.slice(0, 8)} online`;
});
if (!online) {
  await removeNode('deploy failed').catch((err) => console.log(`      · removal failed: ${err.message}`));
  report.finished = new Date().toISOString();
  report.stats = await proxy('/stats');
  report.sources = who;
  save();
  console.log('no node online: measurement stops after deploy');
  process.exit(1);
}

await phase('looking', async () => {
  const until = Date.now() + LOOKING_MIN * 60_000;
  let opened = 0;
  for (let i = 0; Date.now() < until; i++) {
    const t = Date.now();
    await open(PAGES[i % PAGES.length]).catch((err) => console.log(`      · page ${JSON.stringify(PAGES[i % PAGES.length])}: ${err.message}`));
    opened += 1;
    await hold(Math.max(0, 60_000 - (Date.now() - t)) / 60_000, true);
  }
  return `${opened} pages opened`;
});

await phase('paid', async () => {
  await open({ name: 'node-details', id: '$first', section: 'Overview' }).catch((err) => console.log(`      · node page: ${err.message}`));
  const results = [];
  for (let i = 0; i < SESSIONS; i++) {
    await touch().catch(() => undefined);
    const r = await call(`nodes.test ${nodeId}`, 900_000).catch((err) => ({ ok: false, error: err.message }));
    results.push(r?.ok ? `ok ${r.downloadedBytes} B` : `failed: ${String(r?.error ?? r?.unsupported ?? '?').slice(0, 80)}`);
    await sleep(TX_GAP_MS);
  }
  const good = results.filter((r) => r.startsWith('ok')).length;
  if (!good) throw new Error(`no paid session worked: ${results.join('; ')}`);
  return `${good}/${SESSIONS} paid sessions: ${results.join('; ')}`;
});

await phase('collect', async () => {
  await open({ name: 'overview' }).catch((err) => console.log(`      · overview: ${err.message}`));
  await hold(COLLECT_MIN, true);
  return `${COLLECT_MIN} min serving, someone at the window`;
});

await phase('away', async () => {
  await open({ name: 'overview' }).catch((err) => console.log(`      · overview: ${err.message}`));
  await hold(AWAY_MIN, false);
  const hidden = await evaluate('document.hidden').catch((err) => `unknown: ${err.message}`);
  return `${AWAY_MIN} min without input (document.hidden ${hidden}, system idle ${appCounts().systemIdleSec} s)`;
});

await phase('removal', async () => {
  await touch().catch(() => undefined);
  const n = await call(`nodes.get ${nodeId}`);
  const rev = Number(n?.revenueDVPN ?? 0);
  let out = 'no revenue to withdraw';
  if (rev > 0) {
    await call(`nodes.withdraw --nodeId ${nodeId}`, 300_000);
    out = `withdrew ${rev}`;
    await sleep(TX_GAP_MS);
  }
  await removeNode('end of measurement');
  return `${out}; removal started (bond unlock not waited for)`;
});

clearInterval(sampler);
report.finished = new Date().toISOString();
report.stats = await proxy('/stats');
report.sources = who;
save();
cli.close();
page.close();
// One line a person can read: calls per minute of each phase, per source.
for (const [ph, bySource] of Object.entries(report.stats.byPhase ?? {})) {
  const mins = report.phases.find((p) => p.phase === ph)?.minutes || 1;
  const parts = Object.entries(bySource).map(([ip, c]) => `${who[ip] ?? ip} ${c.calls} (${(c.calls / mins).toFixed(1)}/min, refused ${c.refused})`);
  console.log(`MEASURE lane ${LANE} ${ph}: ${parts.join(' · ')}`);
}
process.exit(report.errors.length ? 1 : 0);
