import { describe, expect, it } from 'vitest';
import { batchFunding, MAX_BATCH_ROWS, nextPortForHost, parseBatchCsv, runHostPool, usesOnlyPublicRpc } from '../../src/renderer/src/lib/batch-pool';

// ─── Batch deploy: several servers at once, never two deploys on one server ───

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

function recorder() {
  const log: string[] = [];
  let live = 0;
  let peak = 0;
  const liveHosts = new Map<string, number>();
  let hostClash = false;
  const run = (ms: number, fail?: string) => async (item: { id: string; host: string }) => {
    live++;
    peak = Math.max(peak, live);
    const h = item.host.trim().toLowerCase();
    liveHosts.set(h, (liveHosts.get(h) ?? 0) + 1);
    if ((liveHosts.get(h) ?? 0) > 1) hostClash = true;
    log.push(`${item.id}:in`);
    await tick(ms);
    log.push(`${item.id}:out`);
    liveHosts.set(h, (liveHosts.get(h) ?? 1) - 1);
    live--;
    if (fail === item.id) throw new Error(`${item.id} failed`);
  };
  return { log, run, peak: () => peak, hostClash: () => hostClash };
}

describe('runHostPool', () => {
  it('runs different servers at the same time, up to the limit', async () => {
    const r = recorder();
    const items = Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, host: `10.0.0.${i}` }));
    const t0 = Date.now();
    await runHostPool(items, 4, r.run(40));
    expect(r.peak()).toBe(4);
    expect(r.log.filter((l) => l.endsWith(':out'))).toHaveLength(8);
    // 8 items, 4 at a time, 40 ms each: two waves, far less than 8 × 40 ms one by one.
    expect(Date.now() - t0).toBeLessThan(8 * 40);
  });

  it('never runs two deploys on the same server at once', async () => {
    const r = recorder();
    const items = [
      { id: 'a1', host: '1.1.1.1' },
      { id: 'a2', host: '1.1.1.1 ' },
      { id: 'b1', host: '2.2.2.2' },
      { id: 'a3', host: '1.1.1.1' },
      { id: 'c1', host: '3.3.3.3' },
    ];
    await runHostPool(items, 10, r.run(20));
    expect(r.hostClash()).toBe(false);
    expect(r.peak()).toBe(3); // one per distinct server
    // The same server's nodes still go in list order.
    const order = r.log.filter((l) => l.startsWith('a') && l.endsWith(':in'));
    expect(order).toEqual(['a1:in', 'a2:in', 'a3:in']);
  });

  it('limit 1 is the old one-at-a-time behaviour', async () => {
    const r = recorder();
    await runHostPool([{ id: 'x', host: 'h1' }, { id: 'y', host: 'h2' }], 1, r.run(10));
    expect(r.log).toEqual(['x:in', 'x:out', 'y:in', 'y:out']);
  });

  it('a failed deploy does not stop the others', async () => {
    const r = recorder();
    const items = ['p', 'q', 'r'].map((id, i) => ({ id, host: `h${i}` }));
    await runHostPool(items, 2, r.run(10, 'p'));
    expect(r.log.filter((l) => l.endsWith(':out')).sort()).toEqual(['p:out', 'q:out', 'r:out']);
  });

  it('a stop lets running deploys finish and starts nothing new', async () => {
    const r = recorder();
    let stop = false;
    const items = Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, host: `h${i}` }));
    const done = runHostPool(items, 2, r.run(30), () => stop);
    await tick(10);
    stop = true;
    await done;
    expect(r.log).toEqual(['s0:in', 's1:in', 's0:out', 's1:out']);
  });
});

describe('batchFunding', () => {
  it('needs 0.06 SOL and 1 tDVPN per node', () => {
    expect(batchFunding(10, 1, 100)).toEqual({ needSol: 0.6, needDvpn: 10, ok: true, affordable: 10 });
  });

  it('reports the shortfall and how many nodes the wallet covers', () => {
    const f = batchFunding(1000, 8, 731_000);
    expect(f.ok).toBe(false);
    expect(f.needSol).toBe(60);
    expect(f.affordable).toBe(133);
  });

  it('tDVPN can be the limit too', () => {
    expect(batchFunding(5, 10, 3)).toMatchObject({ ok: false, affordable: 3 });
  });
});

describe('nextPortForHost', () => {
  it('a fresh server starts at 41000; the next node takes the next block', () => {
    expect(nextPortForHost([], 5)).toBe(41000);
    expect(nextPortForHost([41000], 5)).toBe(41005);
    expect(nextPortForHost([41000, 41005], 5)).toBe(41010);
  });

  it('fills a gap a removed row left, and skips a block a custom port overlaps', () => {
    expect(nextPortForHost([41000, 41010], 5)).toBe(41005);
    expect(nextPortForHost([41003], 5)).toBe(41010);
  });

  it('multi-protocol blocks are wider', () => {
    expect(nextPortForHost([41000], 8)).toBe(41008);
  });
});

describe('usesOnlyPublicRpc', () => {
  it('the free devnet endpoint (or nothing set) is public; any own endpoint is not', () => {
    expect(usesOnlyPublicRpc(undefined)).toBe(true);
    expect(usesOnlyPublicRpc(['https://api.devnet.solana.com'])).toBe(true);
    expect(usesOnlyPublicRpc(['https://devnet.helius-rpc.com/?api-key=x'])).toBe(false);
    expect(usesOnlyPublicRpc(['https://api.devnet.solana.com', 'https://my.rpc'])).toBe(false);
  });
});

// ─── Scale: a full 1,000-row batch ───
describe('a 1,000-node batch', () => {
  it('is allowed', () => {
    expect(MAX_BATCH_ROWS).toBe(1000);
  });

  it('runs at most N at once, never two on one server, and every node gets a valid port', async () => {
    // 100 servers × 10 nodes, listed server by server like a pasted CSV.
    const ports = new Map<string, number[]>();
    const items = Array.from({ length: 1000 }, (_, i) => {
      const host = `10.0.${Math.floor(i / 10)}.1`;
      const taken = ports.get(host) ?? [];
      const port = nextPortForHost(taken, 5);
      ports.set(host, [...taken, port]);
      return { id: `n${i}`, host, port };
    });
    for (const it of items) {
      expect(it.port).toBeGreaterThanOrEqual(1024);
      expect(it.port + 4).toBeLessThanOrEqual(65535);
    }
    expect(Math.max(...items.map((i) => i.port))).toBe(41045); // 10 per server: blocks 41000…41045

    let live = 0;
    let peak = 0;
    const busy = new Set<string>();
    let clash = false;
    let done = 0;
    await runHostPool(items, 20, async (item) => {
      if (busy.has(item.host)) clash = true;
      busy.add(item.host);
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 1));
      live--;
      busy.delete(item.host);
      done++;
    });
    expect(done).toBe(1000);
    expect(peak).toBe(20);
    expect(clash).toBe(false);
  });
});

describe('parseBatchCsv', () => {
  it('skips column names on the first line only', () => {
    const names = 'host, user, sshPort, moniker, nodePort';
    expect(parseBatchCsv(`\uFEFF\n${names}\n1.1.1.1`, 65531).lines.map((l) => l.host)).toEqual(['1.1.1.1']);
    expect(parseBatchCsv(`1.1.1.1\n${names}`, 65531).problems).toEqual([{ line: 2, kind: 'ssh-port', value: 'sshPort' }]);
  });

  it('reports bad values with their line in the pasted text, empty lines counted', () => {
    const { lines, problems } = parseBatchCsv('1.1.1.1\r\n\r\n2.2.2.2, root, 22.5\r\n, root\r\n3.3.3.3, root, 22, a, 80\r\n4.4.4.4, root, , b, 65531', 65531);
    expect(lines.map((l) => l.host)).toEqual(['1.1.1.1', '4.4.4.4']);
    expect(problems.map((p) => [p.line, p.kind])).toEqual([[3, 'ssh-port'], [4, 'host'], [5, 'node-port']]);
  });
});
