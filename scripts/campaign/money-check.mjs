// ─── Test campaign: money check from on-chain history ───
// For each wallet, reads every transaction since --since from the chain (not from our logs) and checks:
//  1. completeness: start balance + sum of per-transaction changes = balance now (no transaction missed);
//  2. every change is explained: a fee, a transfer with a known campaign wallet, or a dvpn program call
//     (bonds, rent, sessions, earnings). A transfer with any other address is UNEXPLAINED.
// Exits 1 when anything is unexplained or incomplete: a money bug, stop-ship.
//
// node scripts/campaign/money-check.mjs --since 2026-12-21T00:00:00Z --known addr,addr <wallet> [<wallet> ...]
// node scripts/campaign/money-check.mjs --since ... --campaign <key> --rc rc1 --lanes 0-11 [--known ...] [--saved <dir>]
//  3. (campaign runs) every node key that still holds value was saved by its lane: --saved holds the run's
//     saved-nodes-<lane>.json files (lanes.yml). A node key with value and no saved copy is stranded money: BAD.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { PublicKey } from '@solana/web3.js';
import {
  FUNDER, MINT, PROGRAM, balances, baseToDvpn, deriveLane, devnetConnection, fail, lamportsToSol, loadKey,
  ownedProgramAccounts, parseArgs, sleep,
} from './lib.mjs';

const SYSTEM = '11111111111111111111111111111111';
const OWNER_TOP_UPS = ownerTopUpSigs();
const OWNER_SHARES = ownerShares();

async function history(conn, addr, sinceSec) {
  const out = [];
  let before;
  for (;;) {
    const page = await conn.getSignaturesForAddress(addr, { limit: 1000, before }, 'confirmed');
    if (!page.length) break;
    for (const s of page) {
      if (s.blockTime && s.blockTime < sinceSec) return out;
      out.push(s);
    }
    before = page[page.length - 1].signature;
  }
  return out;
}

/** The wallet's tDVPN in a transaction's token balance list; null when the transaction did not touch it. */
function tokenOf(list, owner) {
  let v = null;
  for (const t of list || []) {
    if (t.owner === owner && t.mint === MINT.toBase58()) v = (v ?? 0n) + BigInt(t.uiTokenAmount.amount);
  }
  return v;
}

export function classify({ keys, wallet, solDelta, dvpnDelta, fee, feePayer, known }) {
  if (keys.includes(PROGRAM.toBase58())) return 'program';
  const others = keys.filter((k) => k !== wallet && k !== SYSTEM && !k.startsWith('Token') && !k.startsWith('ATok') && !k.startsWith('Memo') && !k.startsWith('Compute'));
  if (others.some((k) => known.has(k))) return 'known';
  const feeOnly = feePayer === wallet ? -fee : 0;
  if (dvpnDelta === 0n && solDelta === feeOnly) return 'fee';
  return 'UNEXPLAINED';
}

const programSigners = new Map();
/** True when `addr` signed a transaction of the dvpn program (a node's own key does, to bond and list). */
async function signsForProgram(conn, addr) {
  if (programSigners.has(addr)) return programSigners.get(addr);
  let yes = false;
  const sigs = await conn.getSignaturesForAddress(new PublicKey(addr), { limit: 25 }, 'confirmed');
  for (const s of sigs) {
    if (s.err) continue;
    const tx = await conn.getParsedTransaction(s.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 1 });
    await sleep(120);
    const keys = tx?.transaction.message.accountKeys ?? [];
    if (keys.some((k) => k.pubkey.toBase58() === PROGRAM.toBase58()) && keys.some((k) => k.signer && k.pubkey.toBase58() === addr)) {
      yes = true;
      break;
    }
  }
  programSigners.set(addr, yes);
  return yes;
}

/**
 * A campaign transfer names its lane in the memo ("snm-campaign <rc> lane-<n> ..."): fund.mjs and sweep.mjs write it.
 * The lane's address is derived from the campaign key, so a memo cannot vouch for an address that is not that lane.
 * Any run, any rc label, any number of runs at once: rc1 lanes, Mac lane 11, efficiency lanes and a check lane
 * ("rc1-killcheck") shared the campaign wallet on 12-21 and each run's check called the others' transfers UNEXPLAINED.
 */
export function campaignLaneOf(memoText, campaign, others) {
  const m = /^snm-campaign (\S+) lane-(\d+)\b/.exec(memoText ?? '');
  if (!m || !campaign) return null;
  const lane = deriveLane(campaign, m[1], Number(m[2])).publicKey.toBase58();
  return others.includes(lane) ? { rc: m[1], lane: Number(m[2]), address: lane } : null;
}

/**
 * The owner tops the campaign wallet up from old test wallets with gather-sol.mjs (memo "snm-campaign gather").
 * Explained only when money came IN to the campaign wallet and the sender paid the fee: that cannot be a loss.
 * Efficiency run 50885717713 (12-21) called 13 such top-ups UNEXPLAINED (MONEY BAD) though the wallet gained 1.8 SOL.
 */
export function isTopUp({ memo, wallet, campaign, feePayer, solDelta, dvpnDelta, sig = null, ownerTopUps = null }) {
  const vouched = memo === 'snm-campaign gather' || (!!sig && !!ownerTopUps?.has(sig));
  return vouched && !!campaign && wallet === campaign && feePayer !== wallet
    && solDelta >= 0 && dvpnDelta >= 0n && (solDelta > 0 || dvpnDelta > 0n);
}

/** Transfers out of the campaign wallet the owner ordered, signature -> receiving address (owner-top-ups.json). */
export function ownerShares() {
  const file = new URL('./owner-top-ups.json', import.meta.url);
  const shares = JSON.parse(readFileSync(file, 'utf8')).shares ?? {};
  return new Map(Object.entries(shares).map(([sig, v]) => [sig, v.to]));
}

/** Signatures of memo-less transfers the owner made by hand into the campaign wallet (owner-top-ups.json). */
export function ownerTopUpSigs() {
  const file = new URL('./owner-top-ups.json', import.meta.url);
  return new Set(Object.keys(JSON.parse(readFileSync(file, 'utf8')).signatures ?? {}));
}

/** The memo text of a parsed transaction, if it carries one. */
function memoOf(tx) {
  for (const ix of tx.transaction.message.instructions ?? []) {
    if ((ix.program === 'spl-memo' || ix.programId?.toBase58?.().startsWith('Memo')) && typeof ix.parsed === 'string') return ix.parsed;
  }
  return null;
}

export async function checkWallet(conn, addr, sinceSec, known, campaign = null) {
  const wallet = addr.toBase58();
  const sigs = await history(conn, addr, sinceSec);
  const now = await balances(conn, addr);
  const rows = [];
  let startSol = null;
  let startDvpn = null;
  for (const s of sigs.slice().reverse()) {
    if (s.err) continue;
    const tx = await conn.getParsedTransaction(s.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 1 });
    await sleep(120);
    if (!tx?.meta) throw new Error(`transaction ${s.signature} not readable`);
    const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey.toBase58());
    const i = keys.indexOf(wallet);
    const solDelta = i >= 0 ? tx.meta.postBalances[i] - tx.meta.preBalances[i] : 0;
    const preRaw = tokenOf(tx.meta.preTokenBalances, wallet);
    const postRaw = tokenOf(tx.meta.postTokenBalances, wallet);
    const touched = preRaw !== null || postRaw !== null;
    // An account created in this transaction has no "pre" entry (0); one closed has no "post" entry (0).
    const preTok = touched ? (preRaw ?? 0n) : 0n;
    const postTok = touched ? (postRaw ?? 0n) : 0n;
    if (startSol === null) startSol = i >= 0 ? tx.meta.preBalances[i] : 0;
    if (startDvpn === null && touched) startDvpn = preTok;
    let kind = classify({ keys, wallet, solDelta, dvpnDelta: postTok - preTok, fee: tx.meta.fee, feePayer: keys[0], known });
    const others = keys.filter((k) => k !== wallet && !k.startsWith('11111111') && !k.startsWith('Token') && !k.startsWith('ATok') && !k.startsWith('Memo') && !k.startsWith('Compute') && !k.startsWith('Sysvar'));
    if (kind === 'UNEXPLAINED' && campaignLaneOf(memoOf(tx), campaign, others)) kind = 'known';
    if (kind === 'UNEXPLAINED' && isTopUp({ memo: memoOf(tx), wallet, campaign: campaign?.publicKey.toBase58() ?? null, feePayer: keys[0], solDelta, dvpnDelta: postTok - preTok, sig: s.signature, ownerTopUps: OWNER_TOP_UPS })) kind = 'topup';
    // A share the owner told the campaign to hand to another project's wallet (owner-top-ups.json "shares"): SOL out
    // of the campaign wallet only, to exactly the listed address, no tDVPN.
    if (kind === 'UNEXPLAINED' && OWNER_SHARES.has(s.signature) && wallet === (campaign?.publicKey.toBase58() ?? null)
      && solDelta < 0 && postTok === preTok && others.length === 1 && others[0] === OWNER_SHARES.get(s.signature)) kind = 'share';
    rows.push({ sig: s.signature, kind, solDelta, dvpnDelta: postTok - preTok, fee: keys[0] === wallet ? tx.meta.fee : 0, others });
  }
  // A transfer to an address that itself signs dvpn program transactions is the app funding a node's own key
  // (0.05 SOL + tDVPN for its bond): explained. Any other unknown address stays UNEXPLAINED.
  const nodeKeys = new Set();
  for (const r of rows.filter((x) => x.kind === 'UNEXPLAINED')) {
    for (const k of r.others) {
      if (nodeKeys.has(k) || (await signsForProgram(conn, k))) {
        nodeKeys.add(k);
        r.kind = 'node-key';
      }
    }
  }
  // Money that went to an address and came back from it (a deploy cancelled after its node key was funded: the app
  // sweeps the key back, probe3 12-21) is explained only when every tDVPN came back and the SOL short is at most the
  // fees of a few transactions. Anything else stays UNEXPLAINED.
  const RETURN_FEE_LAMPORTS = 100_000;
  const returned = new Set();
  for (const k of new Set(rows.filter((x) => x.kind === 'UNEXPLAINED').flatMap((x) => x.others))) {
    const mine = rows.filter((x) => x.kind === 'UNEXPLAINED' && x.others.includes(k));
    if (mine.length < 2 || !mine.some((x) => x.solDelta < 0) || !mine.some((x) => x.solDelta > 0 || x.dvpnDelta > 0n)) continue;
    const sol = mine.reduce((t, x) => t + x.solDelta, 0);
    const dvpn = mine.reduce((t, x) => t + x.dvpnDelta, 0n);
    if (dvpn === 0n && sol <= 0 && sol >= -RETURN_FEE_LAMPORTS) {
      for (const x of mine) x.kind = 'returned';
      returned.add(k);
    }
  }
  if (startSol === null) startSol = now.lamports;
  if (startDvpn === null) startDvpn = now.base; // tDVPN never moved in the window
  const sumSol = rows.reduce((t, r) => t + r.solDelta, 0);
  const sumDvpn = rows.reduce((t, r) => t + r.dvpnDelta, 0n);
  const sum = (kind, field) => rows.filter((r) => r.kind === kind).reduce((t, r) => t + r[field], field === 'dvpnDelta' ? 0n : 0);
  const report = {
    wallet,
    txs: rows.length,
    start: { sol: lamportsToSol(startSol), tdvpn: baseToDvpn(startDvpn) },
    end: { sol: lamportsToSol(now.lamports), tdvpn: baseToDvpn(now.base) },
    fees: lamportsToSol(rows.reduce((t, r) => t + r.fee, 0)),
    program: { sol: lamportsToSol(sum('program', 'solDelta')), tdvpn: baseToDvpn(sum('program', 'dvpnDelta')) },
    known: { sol: lamportsToSol(sum('known', 'solDelta')), tdvpn: baseToDvpn(sum('known', 'dvpnDelta')) },
    nodeKeys: { sol: lamportsToSol(sum('node-key', 'solDelta')), tdvpn: baseToDvpn(sum('node-key', 'dvpnDelta')), keys: [...nodeKeys] },
    returned: { sol: lamportsToSol(sum('returned', 'solDelta')), tdvpn: baseToDvpn(sum('returned', 'dvpnDelta')), via: [...returned] },
    topUps: { sol: lamportsToSol(sum('topup', 'solDelta')), tdvpn: baseToDvpn(sum('topup', 'dvpnDelta')) },
    shares: { sol: lamportsToSol(sum('share', 'solDelta')) },
    unexplained: rows.filter((r) => r.kind === 'UNEXPLAINED').map((r) => r.sig),
    complete: startSol + sumSol === now.lamports && startDvpn + sumDvpn === now.base,
  };
  return report;
}

/**
 * Node keys that still hold value (SOL, tDVPN, or an open node/unbonding account) and that no lane saved (plan B3).
 * A lane leaves its removals at "unbonding" (owner rule: never wait); without the app's copy of the key the bond and
 * the node's rent can never come back (rc1 lost ~1 SOL that way while this check said MONEY OK).
 */
export async function unsavedNodeKeys(nodeKeys, saved, holdsValue) {
  const out = [];
  for (const k of nodeKeys) if (!saved.has(k) && (await holdsValue(k))) out.push(k);
  return out;
}

/** The node keys every lane of a run saved: `saved-nodes-<lane>.json` files ({ lane, operators: [...] }) in `dir`. */
export function savedKeysFrom(dir) {
  const out = new Set();
  if (!dir || !existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    if (!/^saved-nodes-\d+\.json$/.test(f)) continue;
    for (const k of JSON.parse(readFileSync(path.join(dir, f), 'utf8')).operators ?? []) out.add(k);
  }
  return out;
}

async function nodeKeyHoldsValue(conn, key) {
  const pk = new PublicKey(key);
  const b = await balances(conn, pk);
  if (b.lamports > 0 || b.base > 0n) return true;
  const acc = await ownedProgramAccounts(conn, pk);
  return acc.nodes + acc.unbondings > 0;
}

/** Lanes any campaign run may use (lanes.yml takes lane numbers 0..12 today; room to grow). */
const LANE_SLOTS = 32;

/**
 * Every lane wallet a campaign run may fund from the same campaign wallet while this check runs: lanes 0..31 of
 * this rc, and for rcN also of rc1..rc(N+1) and eff1..eff9 (other OS lanes, a newer rc's runs and the efficiency
 * lanes share the campaign wallet); an effN run knows rc1..rc9 and eff1..eff9.
 * rc1 run 50753696091 knew only its lanes 0-9 and called lane 11's fund/sweep transfers UNEXPLAINED.
 */
export function knownLaneAddresses(campaign, rc) {
  // The efficiency lanes (rc=eff1..eff9, lanes.yml driver=measure) fund from the same wallet at the same time
  // (rc1 lane 11 run 50786722926 and eff1 run 50788334432 called each other's transfers unexplained).
  const effs = Array.from({ length: 9 }, (_, i) => `eff${i + 1}`);
  const m = /^rc(\d+)$/.exec(rc);
  const rcs = m ? [...Array.from({ length: Number(m[1]) + 1 }, (_, i) => `rc${i + 1}`), ...effs]
    : /^eff\d+$/.test(rc) ? [...Array.from({ length: 9 }, (_, i) => `rc${i + 1}`), ...effs] : [rc];
  const out = new Set();
  for (const name of rcs) for (let n = 0; n < LANE_SLOTS; n++) out.add(deriveLane(campaign, name, n).publicKey.toBase58());
  return out;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (!a.since) throw new Error('usage: money-check.mjs --since <ISO time> [--known a,b] (<wallet> ... | --campaign <key> --rc rcN --lanes A-B)');
  const sinceSec = Math.floor(new Date(a.since).getTime() / 1000);
  if (!Number.isFinite(sinceSec)) throw new Error(`bad --since: ${a.since}`);
  const conn = await devnetConnection();
  const wallets = a._.map((w) => new PublicKey(w));
  const known = new Set([FUNDER, ...String(a.known || '').split(',').filter(Boolean)]);
  if (a.campaign) {
    const campaign = loadKey(a.campaign);
    known.add(campaign.publicKey.toBase58());
    wallets.push(campaign.publicKey);
    for (const k of knownLaneAddresses(campaign, a.rc)) known.add(k);
    const [lo, hi] = String(a.lanes ?? '0-11').split('-').map(Number);
    for (let n = lo; n <= (hi ?? lo); n++) {
      const lane = deriveLane(campaign, a.rc, n).publicKey;
      known.add(lane.toBase58());
      wallets.push(lane);
    }
  }
  for (const w of wallets) known.add(w.toBase58());
  const saved = savedKeysFrom(a.saved);
  let bad = 0;
  for (const w of wallets) {
    const r = await checkWallet(conn, w, sinceSec, known, a.campaign ? loadKey(a.campaign) : null);
    // Campaign runs: a node key still holding value must have been saved by its lane (plan B3), or it is lost money.
    if (a.campaign) r.unsavedNodeKeys = await unsavedNodeKeys(r.nodeKeys.keys, saved, (k) => nodeKeyHoldsValue(conn, k));
    const ok = r.complete && !r.unexplained.length && !r.unsavedNodeKeys?.length;
    if (!ok) bad += 1;
    console.log(`MONEY ${ok ? 'OK ' : 'BAD'} ${JSON.stringify(r)}`);
  }
  console.log(`[money-check] ${wallets.length} wallet(s), ${bad} with a problem`);
  if (bad) process.exit(1);
}

if (process.argv[1]?.endsWith('money-check.mjs')) {
  main().catch((err) => fail('money-check', err));
}
