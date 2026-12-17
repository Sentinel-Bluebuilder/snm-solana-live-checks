// ─── NM032 Lane C: proof on chain, not on screen ───
// Dependency-free devnet reads (Node 18+ fetch) so it runs on the laptop or any VM.
// Every command prints one JSON line, suitable for appending to an evidence file.
//
//   node chain-proof.mjs balance <wallet>            SOL + tDVPN (Token-2022) of a wallet
//   node chain-proof.mjs tx <signature>              status, slot, err, memos, fee payer
//   node chain-proof.mjs account <pubkey>            exists?, lamports, owner, data length
//   node chain-proof.mjs memos <wallet> [limit=200]  "fund node <moniker>" memos in the wallet history
//   node chain-proof.mjs diff <before.json> <after.json>  balance diff of two `balance` lines
//
// RPC: env NM032_RPC (default https://api.devnet.solana.com). 429s retry with back-off.

import { readFileSync } from 'node:fs';

const RPC = process.env.NM032_RPC || 'https://api.devnet.solana.com';
const MINT = 'Hen2LVP6KooGaXEvdSyCHWghsEY4gLLn7wix8z6zHFSa';
const DVPN_PROGRAM_HINT = process.env.NM032_PROGRAM || '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rpc(method, params) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(RPC, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (res.status === 429) {
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    const body = await res.json();
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
  }
  throw new Error(`${method}: still 429 after 6 attempts`);
}

async function balance(wallet) {
  const lamports = (await rpc('getBalance', [wallet])).value;
  const toks = await rpc('getTokenAccountsByOwner', [wallet, { mint: MINT }, { encoding: 'jsonParsed' }]);
  let dvpnBase = 0n;
  for (const t of toks.value) dvpnBase += BigInt(t.account.data.parsed.info.tokenAmount.amount);
  return { kind: 'balance', at: new Date().toISOString(), wallet, lamports, sol: lamports / 1e9, dvpnBase: dvpnBase.toString(), dvpn: Number(dvpnBase) / 1e6 };
}

function memosOf(tx) {
  const out = [];
  for (const ix of tx?.transaction?.message?.instructions ?? []) {
    if (ix.program === 'spl-memo' && typeof ix.parsed === 'string') out.push(ix.parsed);
  }
  return out;
}

async function txInfo(sig) {
  const tx = await rpc('getTransaction', [sig, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]);
  if (!tx) return { kind: 'tx', sig, found: false };
  const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey);
  return {
    kind: 'tx', sig, found: true, slot: tx.slot,
    blockTime: tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null,
    ok: tx.meta.err === null, err: tx.meta.err, feePayer: keys[0], memos: memosOf(tx),
    touchesProgram: DVPN_PROGRAM_HINT ? keys.includes(DVPN_PROGRAM_HINT) : undefined,
  };
}

async function account(pubkey) {
  const a = (await rpc('getAccountInfo', [pubkey, { encoding: 'base64' }])).value;
  if (!a) return { kind: 'account', pubkey, exists: false };
  return { kind: 'account', pubkey, exists: true, lamports: a.lamports, owner: a.owner, dataLen: Buffer.from(a.data[0], 'base64').length };
}

async function memos(wallet, limit) {
  const sigs = await rpc('getSignaturesForAddress', [wallet, { limit }]);
  const found = [];
  for (const s of sigs) {
    if (!s.memo || !s.memo.includes('fund node')) continue;
    const info = await txInfo(s.signature);
    found.push({ sig: s.signature, ok: info.ok, blockTime: info.blockTime, memos: info.memos });
    await sleep(250);
  }
  return { kind: 'memos', wallet, scanned: sigs.length, fundNode: found };
}

function diff(a, b) {
  const A = JSON.parse(readFileSync(a, 'utf8').trim().split('\n').pop());
  const B = JSON.parse(readFileSync(b, 'utf8').trim().split('\n').pop());
  return { kind: 'diff', wallet: B.wallet, lamports: B.lamports - A.lamports, dvpnBase: (BigInt(B.dvpnBase) - BigInt(A.dvpnBase)).toString() };
}

const [cmd, arg1, arg2] = process.argv.slice(2);
const run = {
  balance: () => balance(arg1),
  tx: () => txInfo(arg1),
  account: () => account(arg1),
  memos: () => memos(arg1, Number(arg2 || 200)),
  diff: async () => diff(arg1, arg2),
}[cmd];

if (!run || !arg1) {
  console.error('usage: chain-proof.mjs balance|tx|account|memos|diff <arg> [arg2]');
  process.exit(2);
}
run().then((r) => console.log(JSON.stringify(r))).catch((err) => {
  console.error(`[chain-proof] ${cmd} failed: ${err?.message ?? err}`);
  process.exit(1);
});
