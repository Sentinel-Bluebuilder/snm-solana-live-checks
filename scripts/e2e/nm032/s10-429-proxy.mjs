// ─── NM032 S10: JSON-RPC proxy that answers HTTP 429 to every Nth request ───
// Forwards everything else to devnet unchanged. Counts per method and writes a summary on SIGTERM/SIGINT
// and every 30 s, so a run's back-off load is provable afterwards.
// Usage: node s10-429-proxy.mjs --port 18899 --every 4 --out /tmp/nm032-s10/proxy.json
import http from 'node:http';
import { writeFileSync } from 'node:fs';

const arg = (k, d) => (process.argv.includes(`--${k}`) ? process.argv[process.argv.indexOf(`--${k}`) + 1] : d);
const PORT = Number(arg('port', '18899'));
const EVERY = Number(arg('every', '4'));
const OUT = arg('out', 's10-proxy.json');
const UPSTREAM = arg('upstream', 'https://api.devnet.solana.com');

const stats = { startedAt: new Date().toISOString(), every: EVERY, total: 0, throttled: 0, forwarded: 0, upstreamErrors: 0, byMethod: {} };
const save = () => writeFileSync(OUT, JSON.stringify({ ...stats, savedAt: new Date().toISOString() }, null, 2));

http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', async () => {
    stats.total++;
    let method = 'unknown';
    try {
      const j = JSON.parse(body || '{}');
      method = Array.isArray(j) ? `batch:${j.length}` : j.method || 'unknown';
    } catch (err) {
      method = `unparsable:${err.message.slice(0, 40)}`;
    }
    const m = (stats.byMethod[method] ??= { total: 0, throttled: 0 });
    m.total++;
    if (stats.total % EVERY === 0) {
      stats.throttled++;
      m.throttled++;
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: 429, message: 'Too many requests (nm032 S10 proxy)' }, id: null }));
      return;
    }
    try {
      const up = await fetch(UPSTREAM, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      stats.forwarded++;
      res.writeHead(up.status, { 'content-type': 'application/json' });
      res.end(await up.text());
    } catch (err) {
      stats.upstreamErrors++;
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: `proxy upstream: ${err.message}` }, id: null }));
    }
  });
}).listen(PORT, '127.0.0.1', () => console.log(`s10 proxy on 127.0.0.1:${PORT}, 429 every ${EVERY}th request`));

setInterval(save, 30_000).unref();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { save(); process.exit(0); });
