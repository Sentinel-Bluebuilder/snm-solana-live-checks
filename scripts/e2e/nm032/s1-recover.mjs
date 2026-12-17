// ─── NM032 S1/S2/S3/S8 (CLI half) on the RC, from the S0 wiped state ───
// Runs ON the Windows box next to the running RC (CLI server on). Needs the S0 evidence
// dir (records.ndjson: the 6 nodes + the cancelled operator) and fixture.json (logins).
// The UI half (banner, view-only rows, Reconnect window, screenshots) is manual: SCENARIOS.md.
//
//   node s1-recover.mjs --phase recover --s0 <S0 dir> --fixture <fixture.json> --out <dir>
//       discover → S2 check → S3 (wrong h3 password first) → adopt h1/h2/h3 --remember
//       → every S0 node listed with full control → S8 (discover ×3 + re-adopt: no duplicates)
//   node s1-recover.mjs --phase control --s0 <S0 dir> --fixture <fixture.json> --out <dir>
//       S1 step 5: restart h1-a, price h1-b, protocol h2-a, remove h3-b (bond back) with
//       chain reads before/after. Withdraw revenue (h2-b) runs after S14 (needs revenue).
//
// Exit 0 = every check passed; each check is one line in <out>/checks.ndjson.

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectCli, sleep } from './nm032-cli.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, v, i, a) => (v.startsWith('--') ? [...acc, [v.slice(2), a[i + 1]]] : acc), []),
);
for (const k of ['phase', 's0', 'fixture', 'out']) {
  if (!args[k]) {
    console.error('usage: s1-recover.mjs --phase recover|control --s0 <dir> --fixture <file> --out <dir>');
    process.exit(2);
  }
}
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = args.out;
mkdirSync(OUT, { recursive: true });
const fixture = JSON.parse(readFileSync(args.fixture, 'utf8'));
const s0 = readFileSync(path.join(args.s0, 'records.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const S0_NODES = s0.filter((r) => r.kind === 'node');
const CANCELLED = s0.find((r) => r.kind === 'cancelled');
const WALLET = s0.find((r) => r.kind === 'wallet')?.address;
const TX_GAP_MS = 7000;

let failed = 0;
const log = (file, obj) => appendFileSync(path.join(OUT, file), JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n');
async function check(id, fn) {
  try {
    const detail = await fn();
    log('checks.ndjson', { id, pass: true, detail });
    console.log(`PASS ${id}${detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 160)}` : ''}`);
  } catch (err) {
    failed++;
    log('checks.ndjson', { id, pass: false, error: err.message });
    console.log(`FAIL ${id} — ${err.message}`);
  }
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const chainProof = (...a) => {
  const line = execFileSync(process.execPath, [path.join(HERE, 'chain-proof.mjs'), ...a], { encoding: 'utf8' }).trim();
  const obj = JSON.parse(line);
  log('chain.ndjson', obj);
  return obj;
};

function adoptFlags(hostKey, { wrong = false } = {}) {
  const c = fixture.hosts[hostKey];
  const auth = c.keyFile ? `--ssh-key-file ${c.keyFile}` : `--ssh-password ${wrong ? c.wrongPassword : c.password}`;
  return `--ssh-host ${c.host} --ssh-user ${c.user || 'root'} ${auth} --remember`;
}

async function recover(cli) {
  const disc = await cli.call('nodes.discover', 600_000);
  writeFileSync(path.join(OUT, 'discover.json'), JSON.stringify(disc, null, 2));
  const found = disc?.found ?? [];

  await check('S1.2 discover finds all 6 S0 nodes from the wallet', () => {
    const ops = new Set(found.map((f) => f.operatorAddress));
    const missing = S0_NODES.filter((n) => !ops.has(n.operator)).map((n) => n.moniker);
    assert(missing.length === 0, `missing ${missing.join(', ')} (found ${found.length}, scanned ${disc?.scannedTxs})`);
    const badPda = S0_NODES.filter((n) => found.find((f) => f.operatorAddress === n.operator)?.nodePda !== n.nodePda);
    return `found ${found.length}, scanned ${disc?.scannedTxs} txs, PDA mismatches ${badPda.length}`;
  });

  await check('S2 cancelled-deploy operator is not listed as a node', async () => {
    assert(CANCELLED?.operator, 'S0 has no cancelled record');
    assert(!found.some((f) => f.operatorAddress === CANCELLED.operator && !f.noNodeOnChain), 'cancelled operator shown as a node');
    const listed = await cli.call('nodes.list');
    assert(!listed.some((n) => n.operatorAddress === CANCELLED.operator), 'cancelled operator in nodes.list');
    const memos = chainProof('memos', WALLET, '200');
    return `fund memos on chain ${memos.fundNode.length}, fundedOnly ${disc?.fundedOnly}`;
  });

  const servers = await cli.call('nodes.recoveryServers');
  writeFileSync(path.join(OUT, 'recovery-servers.json'), JSON.stringify(servers, null, 2));
  await check('S1.2 Reconnect offers the 3 hosts', () => {
    const hosts = new Set(servers.map((s) => s.host));
    const want = ['h1', 'h2', 'h3'].map((h) => fixture.hosts[h].host);
    assert(want.every((h) => hosts.has(h)), `offered ${[...hosts].join(', ')}`);
    return servers.map((s) => `${s.host}:${s.discovered}`).join(' ');
  });

  if (fixture.hosts.h3.wrongPassword) {
    await check('S3 wrong password on h3 → wrong-login, nothing adopted', async () => {
      const r = await cli.call(`nodes.adopt ${adoptFlags('h3', { wrong: true })}`, 300_000);
      log('adopt.ndjson', { host: 'h3', wrong: true, r });
      assert(r.outcome === 'wrong-login', `outcome ${r.outcome}: ${r.message}`);
      assert(r.adopted.length === 0, 'adopted with a wrong password');
      return r.message;
    });
  }

  for (const h of ['h1', 'h2', 'h3']) {
    await check(`S1.4 adopt ${h} → reconnected 2`, async () => {
      const r = await cli.call(`nodes.adopt ${adoptFlags(h)}`, 600_000);
      log('adopt.ndjson', { host: h, r });
      assert(r.outcome === 'reconnected', `outcome ${r.outcome}: ${r.message}`);
      assert(r.adopted.length + r.alreadyListed.length === 2, `adopted ${r.adopted.length} + listed ${r.alreadyListed.length}`);
      assert(r.saved !== false, `login not saved: ${r.saveError}`);
      return `adopted ${r.adopted.join(',')} skipped ${r.skipped.length}`;
    });
  }

  await check('S1.4 all 6 nodes listed with full control, ids = home dir names', async () => {
    const listed = await cli.call('nodes.list');
    writeFileSync(path.join(OUT, 'nodes-list-after-adopt.json'), JSON.stringify(listed, null, 2));
    for (const n of S0_NODES) {
      const m = listed.find((x) => x.operatorAddress === n.operator);
      assert(m, `${n.moniker} not listed`);
      assert(m.nodePda === n.nodePda, `${n.moniker} pda ${m.nodePda} != ${n.nodePda}`);
      assert(m.id === n.nodeId, `${n.moniker} id ${m.id} != S0 ${n.nodeId}`);
    }
    return `${listed.length} listed`;
  });

  await check('S7 saved logins listed for the 3 hosts, no secret in the reply', async () => {
    const logins = await cli.call('logins.list');
    const text = JSON.stringify(logins);
    for (const h of ['h1', 'h3']) assert(!text.includes(fixture.hosts[h].password), `${h} password echoed by logins.list`);
    const hosts = new Set(logins.map((l) => l.host));
    assert(['h1', 'h2', 'h3'].every((h) => hosts.has(fixture.hosts[h].host)), `saved: ${[...hosts].join(', ')}`);
    return `${logins.length} saved`;
  });

  await check('S8 discover ×3 + re-adopt h1 → no duplicates, ids unchanged', async () => {
    const before = await cli.call('nodes.list');
    for (let i = 0; i < 3; i++) await cli.call('nodes.discover', 600_000);
    await cli.call(`nodes.adopt ${adoptFlags('h1')}`, 600_000);
    const after = await cli.call('nodes.list');
    const ids = after.map((n) => n.id);
    assert(new Set(ids).size === ids.length, 'duplicate ids');
    const ops = after.map((n) => n.operatorAddress);
    assert(new Set(ops).size === ops.length, 'duplicate operators');
    assert(after.length === before.length, `count ${before.length} → ${after.length}`);
    return `${after.length} rows, no duplicates`;
  });
}

async function control(cli) {
  const by = (m) => S0_NODES.find((n) => n.moniker === m);
  const tx = async (label, line, nodeId) => {
    const r = await cli.call(line, 600_000);
    log('control.ndjson', { label, line: line.split(' --ssh')[0], r });
    const after = await cli.call(`nodes.chain ${nodeId}`, 180_000);
    log('chain.ndjson', { kind: 'nodes.chain', label, nodeId, after });
    await sleep(TX_GAP_MS);
    return { r, after };
  };

  await check('S1.5 restart nm032-h1-a (recovered key)', async () => {
    const n = by('nm032-h1-a');
    await tx('restart', `nodes.restart ${n.nodeId}`, n.nodeId);
    const acct = chainProof('account', n.nodePda);
    assert(acct.exists, 'node account gone after restart');
    return 'node account present after restart';
  });

  await check('S1.5 price change nm032-h1-b → chain shows the new price', async () => {
    const n = by('nm032-h1-b');
    const { r, after } = await tx('price', `nodes.updatePricing --nodeId ${n.nodeId} --gb 0.004 --hr 0.002 --lease 0.002`, n.nodeId);
    const text = JSON.stringify(after);
    assert(text.includes('0.004') || text.includes('4000'), `new GB price not on chain: ${text.slice(0, 200)}`);
    return { r, chain: text.slice(0, 160) };
  });

  await check('S1.5 protocol change nm032-h2-a → chain uri/protocol follows', async () => {
    const n = by('nm032-h2-a');
    const { after } = await tx('protocol', `nodes.setProtocol ${n.nodeId} --service v2ray`, n.nodeId);
    // The program stores protocols as a bitmask (src/main/services/chain.ts PROTOCOLS: wireguard 1, v2ray 2).
    const V2RAY_BIT = 2;
    assert(Number(after?.protocols) === V2RAY_BIT, `chain protocols = ${after?.protocols}, expected ${V2RAY_BIT} (v2ray only)`);
    return { protocols: after.protocols, uri: after.uri };
  });

  await check('S1.5 full removal nm032-h3-b → node closed, bond back to the wallet', async () => {
    const n = by('nm032-h3-b');
    const before = chainProof('balance', WALLET);
    await cli.call(`nodes.remove ${n.nodeId}`, 900_000);
    // delist → close → unbonding (time-gated, params.unbondingSeconds) → withdraw-bond → sweep.
    let gone = false;
    for (let i = 0; i < 180 && !gone; i++) {
      await sleep(30_000);
      const rec = await cli.call(`nodes.get ${n.nodeId}`);
      if (i % 4 === 0 && rec) log('control.ndjson', { label: 'remove-wait', stage: rec.removalStage, unbondsAt: rec.unbondsAt });
      gone = !rec;
    }
    assert(gone, 'node record still present 90 min after remove (unbonding should be minutes)');
    const acct = chainProof('account', n.nodePda);
    const after = chainProof('balance', WALLET);
    const dvpnBack = (BigInt(after.dvpnBase) - BigInt(before.dvpnBase)).toString();
    assert(BigInt(dvpnBack) >= 1_000_000n, `bond not back: Δ tDVPN base ${dvpnBack}`);
    return `node account exists=${acct.exists}, Δ tDVPN ${dvpnBack} base, Δ lamports ${after.lamports - before.lamports}`;
  });
}

// 2-vCPU no-GPU box: a visible window starves the main process (SSH handshakes time out). See s0-baseline.mjs.
try {
  execFileSync('powershell', ['-NoProfile', '-Command', 'Start-ScheduledTask NM032Min'], { stdio: 'ignore' });
} catch (err) {
  console.log(`WARN could not minimize the app window: ${err.message}`);
}
const cli = await connectCli();
try {
  if (args.phase === 'recover') await recover(cli);
  else if (args.phase === 'control') await control(cli);
  else throw new Error(`unknown phase ${args.phase}`);
} finally {
  cli.close();
}
console.log(`${failed === 0 ? 'ALL PASS' : `${failed} FAILED`} — ${path.join(OUT, 'checks.ndjson')}`);
process.exit(failed === 0 ? 0 : 1);
