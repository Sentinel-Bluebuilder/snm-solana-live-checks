import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';

// ─── Six months of one operator with 20 nodes (data efficiency pass 3, plan step 2b) ───
// docs/DATA-INVENTORY.md says what each table keeps. This seeds the growing tables as six months of a busy
// operator would leave them, then checks three things: the file stays small, opening it stays fast (earnings.ts
// adds up the whole ledger on open), and every query the per-minute work runs finds its rows by index instead of
// reading a growing table from end to end.

const require = createRequire(import.meta.url);
function sqliteLoads(): { ok: boolean; reason?: string } {
  try {
    const Database = require('better-sqlite3');
    new Database(':memory:').close();
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: (err as Error).message.split('\n')[0] };
  }
}
const sqlite = sqliteLoads();
if (!sqlite.ok) console.warn(`[db-growth.test] SKIPPING: better-sqlite3 cannot load (${sqlite.reason})`);
const describeMaybe = sqlite.ok ? describe : describe.skip;

vi.mock('electron', () => ({
  app: {
    getPath: () => {
      const dir = process.env['SENTINEL_TEST_USERDATA'];
      if (!dir) throw new Error('SENTINEL_TEST_USERDATA not set');
      return dir;
    },
  },
}));
vi.mock('../../src/main/services/store', () => ({ readStore: async () => ({ nodes: [], events: [] }) }));
vi.mock('../../src/main/services/chain-read', () => ({ readProgramParams: async () => ({ feeBps: 200 }) }));

const MIN = 60_000;
const DAY = 1_440 * MIN;
const SLOT = 15 * MIN;
const NODES = 20;
const DAYS = 182;
/** Quarter hours a day with money or traffic on record, and user sessions a day, per node: a busy node. */
const SLOTS_PER_DAY = 24;
const SESSIONS_PER_DAY = 50;
/** node_samples keeps 32 days (metrics.ts) at one row a minute while someone looks. */
const SAMPLE_DAYS = 32;
const NOW = new Date(2026, 11, 13, 15, 20).getTime();
const nodeId = (i: number): string => `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`;
/** Tables that grow with time or use: reading one of them end to end on a timer is the waste this guards. */
const GROWING = /\b(node_samples|earn_slots|earn_days|earn_payments|earn_payouts|earn_stream_receipts|earn_traffic_slots|use_slots|use_days|use_hours|use_sessions|use_leases|sub_leases)\b/;
const SLOW = process.platform === 'linux' ? 1 : 4;

describeMaybe(`database after ${DAYS} days of ${NODES} busy nodes`, () => {
  let tmp: string;
  let fileMb = 0;
  const seen = new Set<string>();

  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sentinel-db-growth-'));
    process.env['SENTINEL_TEST_USERDATA'] = tmp;
    vi.resetModules();
    const e = await import('../../src/main/services/earnings');
    let u = await import('../../src/main/services/usage');
    e.earningsSummary({ range: '24h' }, NOW);
    u.servedBytes({ start: 0, end: 1 }, 'day');
    let db = (await import('../../src/main/services/metrics')).getDB()!;
    const node = db.prepare('INSERT INTO earn_nodes (node_id, moniker, country, target, host, first_ts) VALUES (?, ?, ?, ?, ?, ?)');
    const slot = db.prepare('INSERT INTO earn_slots (node_id, slot_ts, earned, bytes, gap) VALUES (?, ?, ?, ?, 0)');
    const useSlot = db.prepare("INSERT INTO use_slots (node_id, slot_ts, paid_by, protocol, rx, tx) VALUES (?, ?, 'gb', 'wireguard', ?, ?)");
    const sample = db.prepare('INSERT INTO node_samples (node_id, ts, peers, bytes_in, bytes_out, earnings_udvpn, chain_height, reachable) VALUES (?, ?, ?, ?, ?, ?, 0, 1)');
    const first = Math.floor((NOW - DAYS * DAY) / SLOT) * SLOT;
    db.transaction(() => {
      for (let i = 0; i < NODES; i++) node.run(nodeId(i), `node-${i}`, 'DE', 'remote', `203.0.113.${i}`, first);
      for (let ts = first, n = 0; ts < NOW; ts += 96 / SLOTS_PER_DAY * SLOT, n++) {
        for (let i = 0; i < NODES; i++) {
          slot.run(nodeId(i), ts, n % 4 === 0 ? 1_000 + i : 0, 50_000_000);
          useSlot.run(nodeId(i), ts, 40_000_000, 10_000_000);
        }
      }
      for (let ts = NOW - SAMPLE_DAYS * DAY; ts < NOW; ts += MIN) {
        for (let i = 0; i < NODES; i++) sample.run(nodeId(i), ts, 3, 1e9, 2e9, 5_000_000);
      }
    })();
    e.rebuildEarningsDays();
    // The usage quarter hours were written straight to the table: one open builds their day totals, as an app that
    // wrote them would have kept them. The timed open below is then an ordinary start.
    (await import('../../src/main/services/metrics')).closeMetrics();
    vi.resetModules();
    u = await import('../../src/main/services/usage');
    u.servedBytes({ start: 0, end: 1 }, 'day');
    db = (await import('../../src/main/services/metrics')).getDB()!;
    // Sessions through the app's own writer, a day at a time, as the node check files them.
    for (let d = DAYS; d > 0; d--) {
      const dayStart = NOW - d * DAY;
      for (let i = 0; i < NODES; i++) {
        const rows = Array.from({ length: SESSIONS_PER_DAY }, (_, k) => ({
          id: `${d}-${k}`, status: 'inactive', protocol: 'wireguard', credential: 'channel', basis: 1, user: `user${k % 40}`,
          created_at: Math.floor((dayStart + k * 20 * MIN) / 1000), updated_at: Math.floor((dayStart + k * 20 * MIN + 15 * MIN) / 1000),
          usage: { rx_bytes: 5_000_000, tx_bytes: 1_000_000, seconds: 900 },
        }));
        u.recordUsage(nodeId(i), dayStart + DAY - MIN, u.sessionInputs(rows), { complete: true });
      }
    }
    const pageCount = Number(Object.values(db.prepare('PRAGMA page_count').get() as object)[0]);
    const pageSize = Number(Object.values(db.prepare('PRAGMA page_size').get() as object)[0]);
    fileMb = (pageCount * pageSize) / 1_048_576;
    const count = (t: string): number => (db.prepare(`SELECT COUNT(*) c FROM ${t}`).get() as { c: number }).c;
    expect(count('use_sessions')).toBe(NODES * DAYS * SESSIONS_PER_DAY);
    try {
      const sizes = db.prepare('SELECT name, SUM(pgsize) b FROM dbstat GROUP BY name ORDER BY b DESC LIMIT 12').all() as Array<{ name: string; b: number }>;
      console.log(`[db-growth] by table/index: ${sizes.map((r) => `${r.name} ${(r.b / 1_048_576).toFixed(1)}`).join(', ')}`);
    } catch (err) {
      console.log(`[db-growth] no dbstat in this sqlite build: ${(err as Error).message}`);
    }
    console.log(`[db-growth] ${fileMb.toFixed(1)} MB: node_samples ${count('node_samples')}, earn_slots ${count('earn_slots')}, use_slots ${count('use_slots')}, use_sessions ${count('use_sessions')}`);
  }, 600_000);

  afterAll(async () => {
    (await import('../../src/main/services/metrics')).closeMetrics();
    await fs.rm(tmp, { recursive: true, force: true });
    delete process.env['SENTINEL_TEST_USERDATA'];
  });

  it('stays under 300 MB (node samples trimmed to 32 days, one index on them; the rest is the ledger)', () => {
    expect(fileMb).toBeGreaterThan(1);
    expect(fileMb).toBeLessThan(300);
  });

  it('opens with its earnings ready in 250 ms (the ledger sums on open)', async () => {
    (await import('../../src/main/services/metrics')).closeMetrics();
    vi.resetModules();
    const e = await import('../../src/main/services/earnings');
    const t0 = performance.now();
    e.earningsSummary({ range: '24h' }, NOW);
    const ms = performance.now() - t0;
    console.log(`[db-growth] first earnings read after open: ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(250 * SLOW);
  });

  it('the Usage lists answer within 300 ms with 182,000 sessions on record (first page, deep page, each sort)', async () => {
    const u = await import('../../src/main/services/usage');
    const { SESSION_SORTS, USER_SORTS } = await import('../../src/shared/usage');
    const slow: string[] = [];
    // A bad plan is slow every time; a busy runner only sometimes (CI 50910999033: 'all' reads at 305-364 ms on a
    // Linux runner, 112-143 ms on the same kind of machine idle). So a slow middle of three is measured once more.
    // The rest of the suite running beside it in 3 other forks kept the runner busy for every measure (CI 50931453464:
    // 'users all' 295-375 ms, ~200 ms on the same runner alone), so `npm run test:unit` runs this file by itself, last.
    const middle = (run: () => unknown): number => {
      const ms: number[] = [];
      for (let k = 0; k < 3; k++) {
        const t0 = performance.now();
        run();
        ms.push(performance.now() - t0);
      }
      return ms.sort((a, b) => a - b)[1];
    };
    const time = (what: string, run: () => unknown): void => {
      let mid = middle(run);
      if (mid > 300 * SLOW) mid = Math.min(mid, middle(run));
      if (mid > 300 * SLOW) slow.push(`${what} ${mid.toFixed(0)} ms`);
      console.log(`[db-growth] ${what}: ${mid.toFixed(0)} ms`);
    };
    for (const range of ['24h', '30d', 'all'] as const) {
      time(`summary ${range}`, () => u.usageSummary({ range, split: 'payment', measure: 'data', filter: {} }, NOW));
      time(`by node ${range}`, () => u.usageByNode({ range, measure: 'data', filter: {} }, NOW));
      for (const sort of SESSION_SORTS) {
        time(`sessions ${range} ${sort}`, () => u.usageSessions({ range, filter: {} }, { limit: 50, offset: 0, sort }, NOW));
      }
      for (const sort of USER_SORTS) time(`users ${range} ${sort}`, () => u.usageUsers({ range, filter: {} }, { limit: 50, offset: 0, sort }, NOW));
    }
    time('sessions all, page 1,000', () => u.usageSessions({ range: 'all', filter: {} }, { limit: 50, offset: 50_000 }, NOW));
    time('sessions all, search', () => u.usageSessions({ range: 'all', filter: {} }, { limit: 50, offset: 0, search: 'user3' }, NOW));
    time('months', () => u.usageMonths({}));
    expect(slow).toEqual([]);
    // A day's users read only that day's sessions (before: every session on record, 240-290 ms).
    const t0 = performance.now();
    u.usageUsers({ range: '24h', filter: {} }, { limit: 50, offset: 0, sort: 'data' }, NOW);
    expect(performance.now() - t0).toBeLessThan(50 * SLOW);
  }, 300_000);

  it('the work of each minute finds its rows by index, never reading a growing table end to end', async () => {
    const Database = require('better-sqlite3');
    const prepare = Database.prototype.prepare;
    Database.prototype.prepare = function (sql: string, ...rest: unknown[]) {
      seen.add(String(sql).replace(/\s+/g, ' ').trim());
      return prepare.call(this, sql, ...rest);
    };
    try {
      const m = await import('../../src/main/services/metrics');
      const e = await import('../../src/main/services/earnings');
      const u = await import('../../src/main/services/usage');
      const meta = { id: nodeId(3), moniker: 'node-3', name: 'node-3', country: 'DE', target: 'remote' as const, host: '203.0.113.3' };
      // One round of the node check for one node, as node-manager.ts runs it each minute.
      m.recordSample({ nodeId: nodeId(3), ts: NOW, peers: 3, bytesIn: 1e9, bytesOut: 2e9, earningsUdvpn: 5_000_000, reachable: true });
      e.recordReading(meta as never, NOW, 5.1);
      e.recordTraffic(nodeId(3), NOW, 1_000_000);
      u.recordUsage(nodeId(3), NOW, u.sessionInputs([{ id: 'live-1', status: 'active', protocol: 'wireguard', credential: 'channel', basis: 1, user: 'user1',
        created_at: Math.floor((NOW - 10 * MIN) / 1000), updated_at: Math.floor(NOW / 1000), usage: { rx_bytes: 1_000, tx_bytes: 500, seconds: 600 } }]));
      m.history(nodeId(3), '24h', NOW);
      m.lastRevenue(nodeId(3));
    } finally {
      Database.prototype.prepare = prepare;
    }
    const db = (await import('../../src/main/services/metrics')).getDB()!;
    const scans: string[] = [];
    let explained = 0;
    for (const sql of seen) {
      if (!/^(SELECT|UPDATE|DELETE|INSERT[\s\S]*SELECT|WITH)/i.test(sql) || !GROWING.test(sql)) continue;
      let plan: Array<{ detail: string }> | undefined;
      for (let n = 0; n <= 24 && !plan; n++) {
        try {
          plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...new Array(n).fill(null)) as Array<{ detail: string }>;
        } catch (err) {
          if (!/parameter|bind|Too (few|many)|named/i.test((err as Error).message)) throw err;
        }
      }
      if (!plan) continue;
      explained += 1;
      for (const p of plan) if (/^SCAN /.test(p.detail) && GROWING.test(p.detail)) scans.push(`${p.detail} <- ${sql.slice(0, 160)}`);
    }
    console.log(`[db-growth] ${seen.size} statements in one round, ${explained} on growing tables explained`);
    expect(explained).toBeGreaterThan(3);
    expect(scans).toEqual([]);
  });
});
