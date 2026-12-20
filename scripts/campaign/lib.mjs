// ─── Test campaign: shared money helpers ───
// Used by fund, sweep, gather-sol, derive-lane and money-check. Devnet only: every connection checks the
// genesis hash first. Never prints a secret key; only addresses, amounts and signatures leave this module.

import { createHash, hkdfSync } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import {
  Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  TOKEN_2022_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction,
  createTransferCheckedInstruction, getAssociatedTokenAddressSync,
} from '@solana/spl-token';

// ─── Constants ───
export const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
export const MINT = new PublicKey('Hen2LVP6KooGaXEvdSyCHWghsEY4gLLn7wix8z6zHFSa');
export const PROGRAM = new PublicKey('J52dyXW3a6mkatvrQct3fo6dA9vqUtcsdBt5gGqrTBXs');
export const MEMO_PROGRAM = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
export const DECIMALS = 6;
export const TX_GAP_MS = 7000;
export const SIG_FEE_LAMPORTS = 5000;
/** The funder: no mnemonic. It may receive (the return step) but this module never loads its key on a runner. */
export const FUNDER = '9enW4xCJrmytnEC6VsJYPbcT2ng3QTUwUkAHSrKR9Xrj';

const discriminator = (name) => createHash('sha256').update(`account:${name}`).digest().subarray(0, 8);
const OWNER_OFFSET = 40; // 8 discriminator + 32 node id, same in Node and NodeUnbonding accounts

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── Keys ───
export function parseSecret(text, what) {
  let arr;
  try {
    arr = JSON.parse(text);
  } catch (err) {
    throw new Error(`${what} is not JSON: ${err.message}`);
  }
  if (!Array.isArray(arr) || arr.length !== 64 || !arr.every((n) => Number.isInteger(n) && n >= 0 && n < 256)) {
    throw new Error(`${what} is not a 64-number key file`);
  }
  return Keypair.fromSecretKey(Uint8Array.from(arr));
}

/** A key from a file path, or from an environment variable holding the key file text. */
export function loadKey(source) {
  if (source.startsWith('env:')) {
    const name = source.slice(4);
    const text = process.env[name];
    if (!text) throw new Error(`environment variable ${name} is empty`);
    return parseSecret(text, name);
  }
  if (!existsSync(source)) throw new Error(`key file not found: ${source}`);
  return parseSecret(readFileSync(source, 'utf8'), source);
}

/** Lane key n of candidate rc, derived from the campaign key: a lost artifact never strands a lane's funds. */
export function deriveLane(campaign, rc, n) {
  if (!/^[A-Za-z0-9.-]+$/.test(rc)) throw new Error(`bad rc name: ${rc}`);
  if (!Number.isInteger(n) || n < 0 || n > 999) throw new Error(`bad lane number: ${n}`);
  const seed = Buffer.from(hkdfSync('sha256', campaign.secretKey.subarray(0, 32), Buffer.from('snm-campaign'), Buffer.from(`snm-lane-${rc}-${n}`), 32));
  return Keypair.fromSeed(seed);
}

// ─── Amounts ───
export const solToLamports = (sol) => {
  const v = Number(sol);
  if (!Number.isFinite(v) || v < 0) throw new Error(`bad SOL amount: ${sol}`);
  return Math.round(v * LAMPORTS_PER_SOL);
};
export const dvpnToBase = (dvpn) => {
  const v = Number(dvpn);
  if (!Number.isFinite(v) || v < 0) throw new Error(`bad tDVPN amount: ${dvpn}`);
  return BigInt(Math.round(v * 10 ** DECIMALS));
};
export const lamportsToSol = (l) => Number(l) / LAMPORTS_PER_SOL;
export const baseToDvpn = (b) => Number(b) / 10 ** DECIMALS;

// ─── Connection ───
export async function devnetConnection(rpc = process.env.DEVNET_RPC_URL || 'https://api.devnet.solana.com') {
  const conn = new Connection(rpc, 'confirmed');
  const genesis = await conn.getGenesisHash();
  if (genesis !== DEVNET_GENESIS) throw new Error('refusing: the RPC is not Solana devnet');
  return conn;
}

/** The RPC host for logs, without path or query (those can hold a key). */
export const rpcLabel = (rpc) => {
  try {
    return new URL(rpc).host;
  } catch (err) {
    return `unparsed rpc (${err.message})`;
  }
};

// ─── Reads ───
export const ataOf = (owner) => getAssociatedTokenAddressSync(MINT, owner, false, TOKEN_2022_PROGRAM_ID);

export async function balances(conn, owner) {
  const lamports = await conn.getBalance(owner, 'confirmed');
  const ata = ataOf(owner);
  const info = await conn.getAccountInfo(ata, 'confirmed');
  let base = 0n;
  if (info) {
    const r = await conn.getTokenAccountBalance(ata, 'confirmed');
    base = BigInt(r.value.amount);
  }
  return { lamports, base, ataExists: !!info, ata };
}

/** Node and returning-bond accounts this wallet owns on the dvpn program. */
export async function ownedProgramAccounts(conn, owner) {
  const out = { nodes: 0, unbondings: 0 };
  for (const [name, key] of [['Node', 'nodes'], ['NodeUnbonding', 'unbondings']]) {
    const rows = await conn.getProgramAccounts(PROGRAM, {
      commitment: 'confirmed',
      dataSlice: { offset: 0, length: 0 },
      filters: [
        { memcmp: { offset: 0, bytes: discriminator(name).toString('base64'), encoding: 'base64' } },
        { memcmp: { offset: OWNER_OFFSET, bytes: owner.toBase58() } },
      ],
    });
    out[key] = rows.length;
  }
  return out;
}

// ─── Writes ───
export const memo = (text) => new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from(text, 'utf8') });

/** Find a transfer already sent with this exact memo in the wallet's recent history (makes re-runs safe). */
export async function findMemo(conn, from, memoText, limit = 100) {
  const sigs = await conn.getSignaturesForAddress(from, { limit }, 'confirmed');
  for (const s of sigs) {
    if (!s.err && s.memo && s.memo.includes(memoText)) return s.signature;
  }
  return null;
}

export async function sendSol(conn, from, to, lamports, memoText) {
  const tx = new Transaction().add(
    SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports }),
    memo(memoText),
  );
  return sendAndConfirmTransaction(conn, tx, [from], { commitment: 'confirmed' });
}

export async function sendDvpn(conn, from, to, base, memoText) {
  const tx = new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(from.publicKey, ataOf(to), to, MINT, TOKEN_2022_PROGRAM_ID),
    createTransferCheckedInstruction(ataOf(from.publicKey), MINT, ataOf(to), from.publicKey, base, DECIMALS, [], TOKEN_2022_PROGRAM_ID),
    memo(memoText),
  );
  return sendAndConfirmTransaction(conn, tx, [from], { commitment: 'confirmed' });
}

/** Send all tDVPN to `to` and close the emptied token account so its rent comes back as SOL. */
export async function sweepDvpn(conn, from, to, base, memoText) {
  const tx = new Transaction();
  if (base > 0n) {
    tx.add(
      createAssociatedTokenAccountIdempotentInstruction(from.publicKey, ataOf(to), to, MINT, TOKEN_2022_PROGRAM_ID),
      createTransferCheckedInstruction(ataOf(from.publicKey), MINT, ataOf(to), from.publicKey, base, DECIMALS, [], TOKEN_2022_PROGRAM_ID),
    );
  }
  tx.add(createCloseAccountInstruction(ataOf(from.publicKey), from.publicKey, from.publicKey, [], TOKEN_2022_PROGRAM_ID), memo(memoText));
  return sendAndConfirmTransaction(conn, tx, [from], { commitment: 'confirmed' });
}

// ─── Ledger ───
export const LEDGER_HEADER = 'time,step,from,to,asset,amount,signature,run_id,note';

/** One ledger row: printed as JSON on stdout and, when LEDGER_CSV is set, appended to that file. */
export function ledgerRow(row) {
  const full = { time: new Date().toISOString(), run_id: process.env.GITHUB_RUN_ID || 'local', note: '', ...row };
  console.log(`LEDGER ${JSON.stringify(full)}`);
  const file = process.env.LEDGER_CSV;
  if (file) {
    if (!existsSync(file)) appendFileSync(file, `${LEDGER_HEADER}\n`);
    const cols = LEDGER_HEADER.split(',').map((k) => String(full[k] ?? '').replace(/[,\n]/g, ' '));
    appendFileSync(file, `${cols.join(',')}\n`);
  }
  return full;
}

// ─── Args ───
/** Flags that never take a value: `--send <folder>` must not swallow the folder. */
const BOOL_FLAGS = new Set(['send', 'verbose', 'dry-run']);

export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (BOOL_FLAGS.has(key) || next === undefined || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

export function fail(prefix, err) {
  console.error(`[${prefix}] failed: ${err?.message ?? err}`);
  process.exit(1);
}
