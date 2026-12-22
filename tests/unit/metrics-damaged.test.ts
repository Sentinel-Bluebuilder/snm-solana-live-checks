import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

// ─── A damaged metrics database (P10, memory/TEST-LIST.md section 6) ───
// Garbage in metrics.sqlite failed every open for good: the earnings ledger and the charts stayed off until the file
// was deleted by hand. The damaged file is moved aside (kept) and a new database is started.

const require = createRequire(import.meta.url);
function sqliteLoads(): boolean {
  try {
    const Database = require('better-sqlite3');
    new Database(':memory:').close();
    return true;
  } catch (err) {
    console.warn(`[metrics-damaged.test] SKIPPING: better-sqlite3 cannot load (${(err as Error).message.split('\n')[0]})`);
    return false;
  }
}
const describeMaybe = sqliteLoads() ? describe : describe.skip;

vi.mock('electron', () => ({
  app: {
    getPath: () => {
      const dir = process.env['SENTINEL_TEST_USERDATA'];
      if (!dir) throw new Error('SENTINEL_TEST_USERDATA not set');
      return dir;
    },
  },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

let dir = '';

describeMaybe('metrics database damaged on disk', () => {
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snm-metrics-damaged-'));
    process.env['SENTINEL_TEST_USERDATA'] = dir;
    fs.mkdirSync(path.join(dir, 'metrics'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'metrics', 'metrics.sqlite'), Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 37) % 256)));
  });
  afterAll(async () => {
    (await import('../../src/main/services/metrics')).closeMetrics();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is moved aside and a working database takes its place', async () => {
    const m = await import('../../src/main/services/metrics');
    const db = m.getDB();
    expect(db).not.toBeNull();
    m.recordSample({ nodeId: 'n1', ts: Date.now(), peers: 1, bytesIn: 1, bytesOut: 1, earningsUdvpn: 1, reachable: true });
    const kept = fs.readdirSync(path.join(dir, 'metrics')).filter((f) => f.startsWith('metrics.sqlite.damaged-'));
    expect(kept.length).toBe(1);
    expect(fs.statSync(path.join(dir, 'metrics', kept[0])).size).toBe(4096);
  });
});
