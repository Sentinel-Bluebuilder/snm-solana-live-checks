import { PublicKey, type ConfirmedSignatureInfo, type ParsedTransactionWithMeta } from '@solana/web3.js';
import { isLocked } from './app-password';
import { MINT, PROGRAM_ID } from './chain';
import { pastNotRead, recordPastMoves, type PastMove } from './earnings';
import { log } from './logger';
import { connection, withRetry, withRpcTimeout, RPC_QUERY_TIMEOUT_MS } from './solana-client';
import { readStore } from './store';

/**
 * Earnings withdrawn before this computer knew the node. A node recovered from the chain or from a server is read
 * here for the first time, so the ledger starts at that moment: what the node earned and paid out before is only in
 * the history of its key on Solana. This reads that history once per node and files it (earnings.ts recordPastMoves).
 * Display only: nothing here signs or decides a transaction.
 */

/** Anchor writes the instruction's name in the program's log. */
const WITHDRAW_LOG = 'Program log: Instruction: WithdrawNodeRevenue';
const PAGE = 1000;
/** Transactions read per node at most; a key with more has its oldest moves left out. */
const MOST = 3000;
/** One look at most this often: the history is read only for nodes new to this computer. */
const EVERY_MS = 10 * 60_000;

let busy = false;
let lastRun = 0;

const amountOf = (b: { uiTokenAmount: { amount: string } }): number => Number(b.uiTokenAmount.amount);

/**
 * The moves of tDVPN on the node key `operator` in one transaction:
 * - a withdraw_node_revenue: what left the node's other accounts is earned; what reached another owner is paid out;
 * - a transaction without the dvpn program that lowered the key's tDVPN: what reached another owner is paid out.
 * Other calls of the program (bond, closing) and failed transactions are not earnings.
 */
export function movesOfTx(tx: ParsedTransactionWithMeta, operator: string, sig: string): PastMove[] {
  const meta = tx.meta;
  if (!meta || meta.err || !tx.blockTime) return [];
  const logs = meta.logMessages ?? [];
  const program = logs.some((l) => l.startsWith(`Program ${PROGRAM_ID} invoke`));
  const withdraw = program && logs.includes(WITHDRAW_LOG);
  if (program && !withdraw) return [];
  const change = new Map<number, { owner: string; delta: number }>();
  for (const b of meta.preTokenBalances ?? []) {
    if (b.mint === MINT) change.set(b.accountIndex, { owner: b.owner ?? '', delta: -amountOf(b) });
  }
  for (const b of meta.postTokenBalances ?? []) {
    if (b.mint !== MINT) continue;
    const c = change.get(b.accountIndex) ?? { owner: b.owner ?? '', delta: 0 };
    change.set(b.accountIndex, { owner: c.owner || b.owner || '', delta: c.delta + amountOf(b) });
  }
  let key = 0;
  let left = 0;
  let reached = 0;
  let destination: string | undefined;
  let most = 0;
  for (const c of change.values()) {
    if (c.owner === operator) key += c.delta;
    else if (c.delta < 0) left -= c.delta;
    else if (c.delta > 0) {
      reached += c.delta;
      if (c.delta > most) [most, destination] = [c.delta, c.owner];
    }
  }
  const at = tx.blockTime * 1000;
  const out: PastMove[] = [];
  if (withdraw && left > 0) out.push({ sig, at, kind: 'earned', base: left });
  if (reached > 0 && (withdraw || key < 0)) out.push({ sig, at, kind: 'paid', base: reached, destination });
  return out;
}

/** Signatures of `address` older than `before` (epoch ms), newest first; `complete` when none was left out. */
async function signaturesBefore(address: string, before: number): Promise<{ sigs: ConfirmedSignatureInfo[]; complete: boolean }> {
  const key = new PublicKey(address);
  const sigs: ConfirmedSignatureInfo[] = [];
  let from: string | undefined;
  for (;;) {
    const page = await withRetry(
      () => withRpcTimeout(async () => (await connection()).getSignaturesForAddress(key, { before: from, limit: PAGE }), RPC_QUERY_TIMEOUT_MS, 'node key history'),
      'node key history',
    );
    for (const s of page) if (!s.err && s.blockTime && s.blockTime * 1000 < before) sigs.push(s);
    if (sigs.length >= MOST) return { sigs: sigs.slice(0, MOST), complete: false };
    if (page.length < PAGE) return { sigs, complete: true };
    from = page[page.length - 1].signature;
  }
}

/** Read the history of one node key and file it. Returns the rows added. */
export async function readPastOf(nodeId: string, operator: string, firstAt: number): Promise<number> {
  const { sigs, complete } = await signaturesBefore(operator, firstAt);
  const moves: PastMove[] = [];
  let whole = complete;
  for (const s of sigs) {
    try {
      const tx = await withRetry(
        () => withRpcTimeout(async () => (await connection()).getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 1 }), RPC_QUERY_TIMEOUT_MS, 'node key transaction'),
        'node key transaction',
      );
      if (!tx) {
        whole = false;
        continue;
      }
      moves.push(...movesOfTx(tx, operator, s.signature));
    } catch (err) {
      whole = false;
      log.debug('node key transaction unreadable, read again later', { nodeId, sig: s.signature, err: (err as Error).message });
    }
  }
  const added = recordPastMoves(nodeId, moves, whole);
  if (added) log.info('earlier withdrawals filed', { nodeId, transactions: sigs.length, added, complete: whole });
  return added;
}

/**
 * The nodes new to this computer whose history is not read yet, one after another. Runs with the wallet job of the
 * scheduler, at most once every EVERY_MS, and not while the app is locked (nothing is written then).
 */
export async function readPastWithdrawals(now = Date.now()): Promise<void> {
  if (busy || isLocked() || now - lastRun < EVERY_MS) return;
  busy = true;
  lastRun = now;
  try {
    const nodes = (await readStore()).nodes.filter((n) => n.operatorAddress);
    const due = pastNotRead(nodes.map((n) => n.id));
    for (const { id, firstAt } of due) {
      if (isLocked()) break;
      const node = nodes.find((n) => n.id === id);
      if (node) await readPastOf(id, node.operatorAddress, firstAt);
    }
  } catch (err) {
    log.debug('earlier withdrawals not read, tried again later', { err: (err as Error).message });
  } finally {
    busy = false;
  }
}
