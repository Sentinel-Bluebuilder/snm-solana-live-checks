// ─── Counting proxy in front of a Solana RPC ───
// Every request the app makes goes through here, so the count does not depend on the app's own counter.
//   UPSTREAM=https://api.devnet.solana.com PORT=18899 node tools/rpc-load/proxy.mjs
// GET /stats returns the counts, /reset clears them, /mode?fail=429|503|hang|none sets a fault.
import http from 'node:http';

const upstream = process.env.UPSTREAM ?? 'https://api.devnet.solana.com';
const port = Number(process.env.PORT ?? 18899);
/** Helius price list: a program scan costs 10 credits, the other calls the app makes cost 1. */
const credits = (method) => (method === 'getProgramAccounts' ? 10 : 1);

let stats;
let fault = 'none';
function reset() {
  stats = { since: Date.now(), calls: 0, credits: 0, refused: 0, connections: 0, methods: {}, refusedMethods: {}, seconds: {} };
}
reset();

function busiest10s(seconds) {
  let worst = 0;
  for (const k of Object.keys(seconds).map(Number)) {
    let sum = 0;
    for (let i = 0; i < 10; i++) sum += seconds[k + i] ?? 0;
    worst = Math.max(worst, sum);
  }
  return worst;
}

function refuse(methods) {
  stats.refused += methods.length;
  for (const m of methods) stats.refusedMethods[m] = (stats.refusedMethods[m] ?? 0) + 1;
}

async function forward(req, res, body) {
  let methods = ['?'];
  try {
    const parsed = JSON.parse(body.toString());
    methods = (Array.isArray(parsed) ? parsed : [parsed]).map((r) => r.method);
  } catch (err) {
    console.error('unreadable request', err.message);
  }
  const second = Math.floor(Date.now() / 1000);
  for (const m of methods) {
    stats.calls += 1;
    stats.credits += credits(m);
    stats.methods[m] = (stats.methods[m] ?? 0) + 1;
    stats.seconds[second] = (stats.seconds[second] ?? 0) + 1;
  }
  if (fault === 'hang') return;
  if (fault === '429' || fault === '503') {
    refuse(methods);
    res.writeHead(Number(fault), fault === '429' ? { 'retry-after': '2' } : {});
    res.end('busy');
    return;
  }
  try {
    const r = await fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    if (r.status === 429) refuse(methods);
    const headers = { 'content-type': r.headers.get('content-type') ?? 'application/json' };
    const after = r.headers.get('retry-after');
    if (after) headers['retry-after'] = after;
    for (const [k, v] of r.headers) if (k.startsWith('x-ratelimit-')) headers[k] = v; // the app learns its limits from these
    res.writeHead(r.status, headers);
    res.end(Buffer.from(await r.arrayBuffer()));
  } catch (err) {
    res.writeHead(502);
    res.end(String(err.message));
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/stats') {
    const { seconds, ...rest } = stats;
    res.end(JSON.stringify({ ...rest, minutes: (Date.now() - stats.since) / 60_000, busiestSecond: Math.max(0, ...Object.values(seconds)), busiest10s: busiest10s(seconds) }));
    return;
  }
  if (url.pathname === '/reset') {
    reset();
    res.end('ok');
    return;
  }
  if (url.pathname === '/mode') {
    fault = url.searchParams.get('fail') ?? 'none';
    res.end(fault);
    return;
  }
  const parts = [];
  req.on('data', (c) => parts.push(c));
  req.on('end', () => void forward(req, res, Buffer.concat(parts)));
});
server.on('connection', () => {
  stats.connections += 1;
});
server.listen(port, '127.0.0.1', () => console.log(`proxy on ${port} -> ${new URL(upstream).host}`));
