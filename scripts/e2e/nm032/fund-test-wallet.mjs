// ─── NM032 Lane C: create + fund a fresh devnet test wallet ───
// Creates a new keypair (only if the out file does not exist), then sends SOL and
// tDVPN (Token-2022) from the funder. Never prints a secret key. Reads the funder
// key file in place; never copies or moves it. Waits 7 s between transactions.
//
// Usage: node scripts/e2e/nm032/fund-test-wallet.mjs <outKeyfile> [sol=1.5] [dvpn=20]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction,
  TransactionInstruction, sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  TOKEN_2022_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction, getAssociatedTokenAddressSync,
} from '@solana/spl-token';

const RPC = 'https://api.devnet.solana.com';
const MINT = new PublicKey('Hen2LVP6KooGaXEvdSyCHWghsEY4gLLn7wix8z6zHFSa');
const DECIMALS = 6;
const FUNDER_KEYFILE = 'C:/Users/Connect/Desktop/sentinel-solana/keys/devnet/client.json';
const MEMO_PROGRAM = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const TX_GAP_MS = 7000;

const [outFile, solArg = '1.5', dvpnArg = '20'] = process.argv.slice(2);
if (!outFile) {
  console.error('usage: fund-test-wallet.mjs <outKeyfile> [sol] [dvpn]');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const loadKey = (p) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, 'utf8'))));
const memo = (text) => new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from(text, 'utf8') });

async function main() {
  let test;
  if (existsSync(outFile)) {
    test = loadKey(outFile);
    console.log(`[wallet] reusing ${test.publicKey.toBase58()}`);
  } else {
    test = Keypair.generate();
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, JSON.stringify(Array.from(test.secretKey)), { mode: 0o600, flag: 'wx' });
    console.log(`[wallet] created ${test.publicKey.toBase58()} -> ${outFile}`);
  }

  const funder = loadKey(FUNDER_KEYFILE);
  const conn = new Connection(RPC, 'confirmed');
  console.log(`[funder] ${funder.publicKey.toBase58()}`);

  const lamports = Math.round(Number(solArg) * LAMPORTS_PER_SOL);
  const solTx = new Transaction().add(
    SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: test.publicKey, lamports }),
    memo('NM032 NMT test wallet SOL'),
  );
  const sig1 = await sendAndConfirmTransaction(conn, solTx, [funder]);
  console.log(`[tx] sol ${solArg} sig=${sig1}`);

  await sleep(TX_GAP_MS);

  const fromAta = getAssociatedTokenAddressSync(MINT, funder.publicKey, false, TOKEN_2022_PROGRAM_ID);
  const toAta = getAssociatedTokenAddressSync(MINT, test.publicKey, false, TOKEN_2022_PROGRAM_ID);
  const base = BigInt(Math.round(Number(dvpnArg) * 10 ** DECIMALS));
  const tokTx = new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(funder.publicKey, toAta, test.publicKey, MINT, TOKEN_2022_PROGRAM_ID),
    createTransferCheckedInstruction(fromAta, MINT, toAta, funder.publicKey, base, DECIMALS, [], TOKEN_2022_PROGRAM_ID),
    memo('NM032 NMT test wallet tDVPN'),
  );
  const sig2 = await sendAndConfirmTransaction(conn, tokTx, [funder]);
  console.log(`[tx] tdvpn ${dvpnArg} sig=${sig2}`);

  await sleep(2000);
  const sol = (await conn.getBalance(test.publicKey)) / LAMPORTS_PER_SOL;
  const tok = await conn.getTokenAccountBalance(toAta);
  console.log(`[balance] ${test.publicKey.toBase58()} sol=${sol} tdvpn=${tok.value.uiAmountString} ata=${toAta.toBase58()}`);
}

main().catch((err) => {
  console.error(`[fund-test-wallet] failed: ${err?.message ?? err}`);
  process.exit(1);
});
