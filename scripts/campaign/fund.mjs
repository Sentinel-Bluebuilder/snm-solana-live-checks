// ─── Test campaign: top a wallet up to a goal ───
// Sends only what is missing to reach --sol / --dvpn on the target, so a re-run never pays twice. A send
// whose result was lost is looked up by its memo before any retry. 7 s between transactions.
//
// node scripts/campaign/fund.mjs --from <keyfile|env:NAME> --to <address> [--sol 0.2] [--dvpn 4]
//      [--memo "snm-campaign rc1 lane-3"] [--cap-sol 0.6] [--cap-dvpn 5] [--step lanes]
// The memo names the run (lanes.yml adds run-<id>): a retry in the same run finds its own transfer, while a later run
// tops the lane up again after a sweep (12-21: a memo without the run blocked every later funding of that lane).

import { PublicKey } from '@solana/web3.js';
import {
  TX_GAP_MS, balances, baseToDvpn, devnetConnection, dvpnToBase, fail, findMemo, lamportsToSol, ledgerRow,
  loadKey, parseArgs, sendDvpn, sendSol, sleep, solToLamports,
} from './lib.mjs';

export async function fund({ conn, from, to, solGoal, dvpnGoal, memoText, capSol, capDvpn, step }) {
  if (from.publicKey.equals(to)) throw new Error('refusing: --from and --to are the same wallet');
  const before = await balances(conn, to);
  const needLamports = Math.max(0, solGoal - before.lamports);
  const needBase = dvpnGoal > before.base ? dvpnGoal - before.base : 0n;
  if (needLamports > capSol) throw new Error(`refusing: ${lamportsToSol(needLamports)} SOL is over the cap ${lamportsToSol(capSol)}`);
  if (needBase > capDvpn) throw new Error(`refusing: ${baseToDvpn(needBase)} tDVPN is over the cap ${baseToDvpn(capDvpn)}`);
  // Both legs or neither (run 50918699786): the SOL went out, then the tDVPN leg failed on a campaign wallet whose
  // tDVPN other runs held, leaving the lane half funded. Check the source covers everything before the first send.
  if (needLamports > 0 || needBase > 0n) {
    const src = await balances(conn, from.publicKey);
    const feeReserve = solToLamports(0.01);
    if (needLamports + feeReserve > src.lamports) {
      throw new Error(`refusing: campaign wallet is short of SOL: has ${lamportsToSol(src.lamports)}, needs ${lamportsToSol(needLamports + feeReserve)} with fees (other runs may hold the rest until their sweep)`);
    }
    if (needBase > src.base) {
      throw new Error(`refusing: campaign wallet is short of tDVPN: has ${baseToDvpn(src.base)}, needs ${baseToDvpn(needBase)} (other runs may hold the rest until their sweep)`);
    }
  }
  const rows = [];
  let sent = false;
  if (needLamports > 0) {
    const tag = `${memoText} sol`;
    const prior = await findMemo(conn, from.publicKey, tag);
    if (prior) {
      console.log(`[fund] SOL already sent earlier (${prior}); not sending again`);
    } else {
      const sig = await sendSol(conn, from, to, needLamports, tag);
      rows.push(ledgerRow({ step, from: from.publicKey.toBase58(), to: to.toBase58(), asset: 'SOL', amount: lamportsToSol(needLamports), signature: sig }));
      sent = true;
    }
  }
  if (needBase > 0n) {
    if (sent) await sleep(TX_GAP_MS);
    const tag = `${memoText} tdvpn`;
    const prior = await findMemo(conn, from.publicKey, tag);
    if (prior) {
      console.log(`[fund] tDVPN already sent earlier (${prior}); not sending again`);
    } else {
      const sig = await sendDvpn(conn, from, to, needBase, tag);
      rows.push(ledgerRow({ step, from: from.publicKey.toBase58(), to: to.toBase58(), asset: 'tDVPN', amount: baseToDvpn(needBase), signature: sig }));
      sent = true;
    }
  }
  const after = await balances(conn, to);
  console.log(`[fund] ${to.toBase58()} sol=${lamportsToSol(after.lamports)} tdvpn=${baseToDvpn(after.base)}${sent ? '' : ' (nothing sent)'}`);
  if (after.lamports < solGoal || after.base < dvpnGoal) throw new Error(`target still below goal after funding: sol=${lamportsToSol(after.lamports)} tdvpn=${baseToDvpn(after.base)}`);
  return { rows, sent, after };
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (!a.from || !a.to) throw new Error('usage: fund.mjs --from <keyfile|env:NAME> --to <address> [--sol N] [--dvpn N] [--memo TEXT]');
  const conn = await devnetConnection();
  await fund({
    conn,
    from: loadKey(a.from),
    to: new PublicKey(a.to),
    solGoal: solToLamports(a.sol ?? 0),
    dvpnGoal: dvpnToBase(a.dvpn ?? 0),
    memoText: a.memo || 'snm-campaign fund',
    capSol: solToLamports(a['cap-sol'] ?? 0.6),
    capDvpn: dvpnToBase(a['cap-dvpn'] ?? 5),
    step: a.step || 'fund',
  });
}

if (process.argv[1]?.endsWith('fund.mjs')) {
  main().catch((err) => fail('fund', err));
}
