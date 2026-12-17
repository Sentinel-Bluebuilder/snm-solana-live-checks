// ─── How many RPC calls the app makes with N nodes ───
// Starts the real background services on a throwaway profile whose nodes are real devnet accounts, sends
// every call through proxy.mjs and prints the proxy's count. Reads only: the profile holds no key.
//   RPC_LOAD_HOME=/tmp/rl NODES=2 MINUTES=10 npx vite-node -c tools/rpc-load/vite.config.mts tools/rpc-load/run.ts
// PAGES=1 adds what an open window asks for every minute. SETTINGS='{"…":…}' patches settings.json.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const home = process.env.RPC_LOAD_HOME!;
const count = Number(process.env.NODES ?? 2);
const minutes = Number(process.env.MINUTES ?? 5);
const proxy = process.env.PROXY ?? 'http://127.0.0.1:18899';
const pages = process.env.PAGES === '1';
const background = path.resolve('src/main/services/background.ts');
const gateway = fs.existsSync(background);
/** Since the gateway the app knows the public server by name: it keeps that name and is led through the proxy here. */
const rpcUrl = process.env.RPC_URL ?? (gateway ? 'https://api.devnet.solana.com' : proxy);
if (gateway) {
  const direct = globalThis.fetch;
  globalThis.fetch = ((input: string, init?: RequestInit) => direct(input === rpcUrl ? proxy : input, init)) as typeof fetch;
}

const stats = async (): Promise<Record<string, unknown>> => (await fetch(`${proxy}/stats`)).json() as Promise<Record<string, unknown>>;

async function main(): Promise<void> {
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ rpcUrls: [rpcUrl], ...(JSON.parse(process.env.SETTINGS ?? '{}') as object) }));

  const { readAllNodeAccounts } = await import('../../src/main/services/chain-read');
  const { nodes: chain } = await readAllNodeAccounts();
  if (!chain.length) throw new Error('no node accounts on devnet');
  const nodes = Array.from({ length: count }, (_, i) => {
    const c = chain[i % chain.length];
    return {
      id: randomUUID(), name: `load-${i}`, moniker: `load-${i}`, target: 'local', status: 'online', createdAt: new Date().toISOString(),
      operatorAddress: c.owner, balanceDVPN: 0, port: 20_000 + i * 5, nodePda: c.address, chainNodeId: c.nodeIdHex, registeredOnChain: true,
      serviceType: 'wireguard', gigabytePriceDVPN: 1, hourlyPriceDVPN: 1, leaseHourlyPriceDVPN: 1, remoteUrl: '203.0.113.1',
    };
  });
  const wallet = { address: chain[0].owner, balanceDVPN: 0, balanceSOL: 0 };
  fs.writeFileSync(path.join(home, 'store.json'), JSON.stringify({ wallet, nodes, events: [], logs: {}, nodeBackups: {} }));
  await fetch(`${proxy}/reset`, { method: 'POST' });

  const nm = await import('../../src/main/services/node-manager');
  const w = await import('../../src/main/services/wallet');
  if (gateway) await ((await import(background)) as { startBackground: () => Promise<void> }).startBackground();
  else {
    nm.startPoller();
    setInterval(() => void w.refreshWalletBalance(), 60_000); // what index.ts did before there was a scheduler
  }

  if (pages) {
    const { healthAll } = await import('../../src/main/services/solana-client');
    const { readSubscriptions } = await import('../../src/main/services/subscriptions');
    const visit = (): void => {
      void (healthAll as (maxAgeMs?: number) => Promise<unknown>)(50_000);
      void nm.networkNodes().catch((e: Error) => console.error('network', e.message));
      void readSubscriptions().catch((e: Error) => console.error('subs', e.message));
      for (const n of nodes) void nm.liveStatus(n.id).catch((e: Error) => console.error('status', e.message));
    };
    setTimeout(visit, 8_000);
    setInterval(visit, 60_000);
  }

  for (let m = 1; m <= minutes; m++) {
    await new Promise((r) => setTimeout(r, 60_000));
    const s = await stats();
    console.log(`min ${m}: calls ${s.calls} credits ${s.credits} refused ${s.refused}`);
  }
  const s = await stats();
  const mins = Number(s.minutes);
  console.log('RESULT', JSON.stringify({ nodes: count, pages, perMinute: +(Number(s.calls) / mins).toFixed(2), creditsPerMonth: Math.round((Number(s.credits) / mins) * 43_200), ...s }));
  const store = JSON.parse(fs.readFileSync(path.join(home, 'store.json'), 'utf8')) as { nodes: Array<{ balanceSOL?: number; balanceDVPN: number; chainRevenueDVPN?: number }> };
  console.log('SAMPLE', JSON.stringify(store.nodes.slice(0, 2).map((n) => ({ sol: n.balanceSOL, dvpn: n.balanceDVPN, revenue: n.chainRevenueDVPN }))));
  process.exit(0);
}

// Awaited here: vite-node closes as soon as this file has finished loading.
await main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
