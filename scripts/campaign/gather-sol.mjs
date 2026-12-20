// ─── Test campaign: gather spare devnet SOL from our test wallets (laptop, once) ───
// Reads every 64-number key file under the given folders, prints address + balances (never a key), skips
// the funder, the live CI lane wallet, anything listed in --skip and any wallet that still owns a node or a
// returning bond, then moves SOL above --keep into the campaign wallet until it holds --goal.
// Dry run unless --send is given.
//
// node scripts/campaign/gather-sol.mjs --to <campaign address> --goal 3 [--keep 0.02] [--min 0.05]
//      [--skip addr,addr] [--send] <folder> [<folder> ...]

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PublicKey } from '@solana/web3.js';
import {
  FUNDER, TX_GAP_MS, balances, baseToDvpn, devnetConnection, fail, lamportsToSol, ledgerRow, ownedProgramAccounts,
  parseArgs, parseSecret, sendSol, sleep, solToLamports,
} from './lib.mjs';

const ALWAYS_SKIP = new Set([
  FUNDER,
  'FAJ3SkcYPfT3Tw1NUXLX3TwNxtbqAS5cBKDajyK4YmHP', // DEVNET_TEST_KEYFILE: the live CI lane
]);

function keyFiles(root, depth = 0, out = []) {
  if (depth > 5) return out;
  let ents;
  try {
    ents = readdirSync(root, { withFileTypes: true });
  } catch (err) {
    console.error(`[gather] cannot read ${root}: ${err.message}`);
    return out;
  }
  for (const e of ents) {
    const p = join(root, e.name);
    if (e.isDirectory()) {
      if (!/^(node_modules|\.git)$/.test(e.name)) keyFiles(p, depth + 1, out);
    } else if (e.name.endsWith('.json') && statSync(p).size < 2000) out.push(p);
  }
  return out;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (!a.to || !a._.length) throw new Error('usage: gather-sol.mjs --to <address> --goal 3 [--send] <folder> ...');
  const to = new PublicKey(a.to);
  const goal = solToLamports(a.goal ?? 3);
  const keep = solToLamports(a.keep ?? 0.02);
  const min = solToLamports(a.min ?? 0.05);
  const skip = new Set([...ALWAYS_SKIP, to.toBase58(), ...String(a.skip || '').split(',').filter(Boolean)]);
  const conn = await devnetConnection();

  const wallets = new Map();
  let notKeys = 0;
  for (const root of a._) {
    for (const f of keyFiles(root)) {
      let kp;
      try {
        kp = parseSecret(readFileSync(f, 'utf8'), f);
      } catch (err) {
        notKeys += 1; // most JSON under these folders is not a key file
        if (a.verbose) console.error(`[gather] not a key file: ${err.message}`);
        continue;
      }
      if (!wallets.has(kp.publicKey.toBase58())) wallets.set(kp.publicKey.toBase58(), { kp, file: f });
    }
  }

  console.log(`[gather] ${wallets.size} wallets found (${notKeys} other JSON files ignored)`);
  const rows = [];
  for (const [addr, w] of wallets) {
    const b = await balances(conn, w.kp.publicKey);
    let reason = '';
    if (skip.has(addr)) reason = 'skip list';
    else {
      const owned = await ownedProgramAccounts(conn, w.kp.publicKey);
      if (owned.nodes || owned.unbondings) reason = `owns ${owned.nodes} node(s), ${owned.unbondings} returning bond(s)`;
    }
    const spare = reason ? 0 : Math.max(0, b.lamports - keep);
    if (!reason && spare < min) reason = 'too little';
    rows.push({ addr, file: w.file, lamports: b.lamports, base: b.base, spare, reason });
    await sleep(250);
  }
  rows.sort((x, y) => y.spare - x.spare || y.lamports - x.lamports);
  for (const r of rows) {
    console.log(`${lamportsToSol(r.lamports).toFixed(3).padStart(8)} SOL ${baseToDvpn(r.base).toFixed(2).padStart(11)} tDVPN  ${r.addr}  ${r.reason ? `SKIP (${r.reason})` : `spare ${lamportsToSol(r.spare).toFixed(3)}`}  ${r.file.replace(/\\/g, '/').replace(/^.*\/(Desktop|memory)\//, '$1/')}`);
  }
  const usable = rows.filter((r) => !r.reason).reduce((s, r) => s + r.spare, 0);
  let have = (await balances(conn, to)).lamports;
  console.log(`[gather] campaign holds ${lamportsToSol(have)} SOL; goal ${lamportsToSol(goal)}; usable spare ${lamportsToSol(usable)} SOL in ${rows.filter((r) => !r.reason).length} wallets`);
  if (!a.send) {
    console.log('[gather] dry run: add --send to move the SOL');
    return;
  }
  for (const r of rows) {
    if (have >= goal) break;
    if (r.reason) continue;
    const amount = Math.min(r.spare, goal - have + solToLamports(0.01));
    const kp = wallets.get(r.addr).kp;
    const sig = await sendSol(conn, kp, to, amount, 'snm-campaign gather');
    ledgerRow({ step: 'gather', from: r.addr, to: to.toBase58(), asset: 'SOL', amount: lamportsToSol(amount), signature: sig });
    await sleep(TX_GAP_MS);
    have = (await balances(conn, to)).lamports;
  }
  console.log(`[gather] campaign now holds ${lamportsToSol(have)} SOL`);
  if (have < goal) throw new Error(`short of the goal by ${lamportsToSol(goal - have)} SOL: top up from the devnet faucet`);
}

main().catch((err) => fail('gather-sol', err));
