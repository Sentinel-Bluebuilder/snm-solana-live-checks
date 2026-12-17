// ─── NM032 S12: drive store.json saves in a loop through the app's CLI server ───
// Runs ON the Windows test box, as the same user as the running app (the CLI pipe is
// per-user). Each cycle = `nodes.watch <addr>` + `nodes.unwatch <addr>` → 2 full
// store.json rewrites, no chain transaction (watch does one chain read). Prints one
// line per save so the orchestrator can see the loop is live when the power is cut.
//
// Usage: node s12-save-loop.mjs [--addr wallet|<foreign node PDA>] [--seconds 180]   (default: wallet)

import net from 'node:net';
import os from 'node:os';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, v, i, a) => (v.startsWith('--') ? [...acc, [v.slice(2), a[i + 1]]] : acc), []),
);
const ADDR = args.addr || 'wallet';
const SECONDS = Number(args.seconds || 180);
const PIPE = process.platform === 'win32'
  ? `\\\\.\\pipe\\sentinel-node-manager-solana-${os.userInfo().username || 'default'}`
  : `${os.homedir()}/.sentinel-node-manager/cli.sock`;

let buf = '';
let nextId = 0;
const waiting = new Map();
let welcome;

const sock = net.createConnection(PIPE);
sock.on('error', (err) => {
  console.error(`[s12-loop] pipe error: ${err.message}`);
  process.exit(1);
});
sock.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      console.error(`[s12-loop] bad line: ${err.message}`);
      continue;
    }
    if (msg.type === 'welcome' && welcome) welcome(msg);
    if (msg.type === 'result' && waiting.has(msg.id)) {
      waiting.get(msg.id)(msg);
      waiting.delete(msg.id);
    }
  }
});

const run = (line) => new Promise((resolve) => {
  const id = ++nextId;
  waiting.set(id, resolve);
  sock.write(JSON.stringify({ type: 'run', line, id }) + '\n');
});

sock.once('connect', async () => {
  const w = await new Promise((resolve) => {
    welcome = resolve;
    sock.write(JSON.stringify({ type: 'hello', client: 'agent' }) + '\n');
  });
  if (w.mode === 'watcher') {
    console.error(`[s12-loop] CLI server held by ${w.holder}`);
    process.exit(1);
  }
  const end = Date.now() + SECONDS * 1000;
  let saves = 0;
  // Default: wallet.refreshBalance = one RPC read + a full store.json rewrite, no Docker needed
  // (v0.3.0 runs every chain READ through local Docker, and S0/S12 run without Docker Desktop).
  // --addr switches to nodes.watch/unwatch (needs a chain reader: local Docker or a chain-call server).
  const cycle = ADDR === 'wallet' ? ['wallet.refreshBalance'] : [`nodes.watch ${ADDR} --label s12`, `nodes.unwatch ${ADDR}`];
  while (Date.now() < end) {
    for (const cmd of cycle) {
      const r = await run(cmd);
      if (!r.ok) console.error(`[s12-loop] ${cmd.split(' ')[0]} failed: ${r.error}`);
      else console.log(`[save] ${++saves} ${new Date().toISOString()} ${cmd.split(' ')[0]}`);
    }
  }
  console.log(`[s12-loop] done saves=${saves}`);
  sock.end();
});
