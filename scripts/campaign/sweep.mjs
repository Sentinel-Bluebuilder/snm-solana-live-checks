// ─── Test campaign: send a wallet's FREE balance back ───
// Owner rule 2026-12-21: never wait for or claim locked bonds or removal refunds. This sends only what is
// free right now: all tDVPN, then closes the token account (its rent comes back), then all SOL minus the fee.
// Locked amounts are written to the ledger as "left locked" so the money check still balances.
//
// node scripts/campaign/sweep.mjs --from <keyfile|env:NAME> --to <address> [--memo TEXT] [--step sweep]
// node scripts/campaign/sweep.mjs --campaign <keyfile|env:NAME> --rc rc1 --lanes 0-11 --to <address>

import { PublicKey } from '@solana/web3.js';
import {
  SIG_FEE_LAMPORTS, TX_GAP_MS, balances, baseToDvpn, deriveLane, devnetConnection, fail, lamportsToSol, ledgerRow,
  loadKey, ownedProgramAccounts, parseArgs, sendSol, sleep, sweepDvpn,
} from './lib.mjs';

export async function sweep({ conn, from, to, memoText, step }) {
  if (from.publicKey.equals(to)) throw new Error('refusing: --from and --to are the same wallet');
  const who = from.publicKey.toBase58();
  const locked = await ownedProgramAccounts(conn, from.publicKey);
  if (locked.nodes || locked.unbondings) {
    ledgerRow({ step, from: who, to: '', asset: 'locked', amount: 0, signature: '', note: `left locked: ${locked.nodes} node(s), ${locked.unbondings} returning bond(s)` });
  }
  let b = await balances(conn, from.publicKey);
  let sentAny = false;
  if (b.ataExists) {
    const sig = await sweepDvpn(conn, from, to, b.base, `${memoText} tdvpn`);
    ledgerRow({ step, from: who, to: to.toBase58(), asset: 'tDVPN', amount: baseToDvpn(b.base), signature: sig, note: 'token account closed' });
    sentAny = true;
    await sleep(TX_GAP_MS);
    b = await balances(conn, from.publicKey);
  }
  const lamports = b.lamports - SIG_FEE_LAMPORTS;
  if (lamports > 0) {
    const sig = await sendSol(conn, from, to, lamports, `${memoText} sol`);
    ledgerRow({ step, from: who, to: to.toBase58(), asset: 'SOL', amount: lamportsToSol(lamports), signature: sig });
    sentAny = true;
  }
  const after = await balances(conn, from.publicKey);
  console.log(`[sweep] ${who} left sol=${lamportsToSol(after.lamports)} tdvpn=${baseToDvpn(after.base)}${sentAny ? '' : ' (already empty)'}`);
  return { sentAny, after, locked };
}

function laneRange(spec) {
  const m = /^(\d+)(?:-(\d+))?$/.exec(String(spec));
  if (!m) throw new Error(`bad --lanes: ${spec} (use 3 or 0-11)`);
  const lo = Number(m[1]);
  const hi = m[2] === undefined ? lo : Number(m[2]);
  return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (!a.to) throw new Error('usage: sweep.mjs --from <key> --to <address> | --campaign <key> --rc rcN --lanes 0-11 --to <address>');
  const conn = await devnetConnection();
  const to = new PublicKey(a.to);
  if (a.campaign) {
    const campaign = loadKey(a.campaign);
    const lanes = laneRange(a.lanes ?? '0-11');
    for (const n of lanes) {
      const lane = deriveLane(campaign, a.rc, n);
      console.log(`[sweep] lane ${n} ${lane.publicKey.toBase58()}`);
      await sweep({ conn, from: lane, to, memoText: `snm-campaign ${a.rc} lane-${n} sweep`, step: a.step || 'sweep' });
      await sleep(TX_GAP_MS);
    }
    return;
  }
  if (!a.from) throw new Error('--from or --campaign is required');
  await sweep({ conn, from: loadKey(a.from), to, memoText: a.memo || 'snm-campaign sweep', step: a.step || 'sweep' });
}

if (process.argv[1]?.endsWith('sweep.mjs')) {
  main().catch((err) => fail('sweep', err));
}
