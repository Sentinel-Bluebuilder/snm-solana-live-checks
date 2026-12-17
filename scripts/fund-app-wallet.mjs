// Throwaway funding script. Run once, delete after.
// Reads MNEMONIC from Sentinel SDK Temp/daemon-deprecated/.env (never logs it).
// Sends DVPN to the deployer app wallet.
//
// Usage:
//   node scripts/fund-app-wallet.mjs
//
// DOES NOT PRINT THE MNEMONIC. DOES NOT WRITE IT ANYWHERE. DOES NOT COMMIT.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DirectSecp256k1HdWallet } from '@cosmjs/proto-signing';
import { SigningStargateClient, GasPrice, coins } from '@cosmjs/stargate';
import { stringToPath } from '@cosmjs/crypto';

const ENV_PATH = 'C:/Users/Connect/Desktop/Sentinel SDK Temp/daemon-deprecated/.env';
const RECIPIENT = 'sent1lwzpjwcvaqmcre5hx63ez80uyzre49ukacc84u';
const AMOUNT_DVPN = 7;
const MEMO = 'top-up to reach 10 DVPN for node deploy';

// Latency-failover pool — try in order.
const RPC_POOL = [
  'https://rpc.sentinel.co:443',
  'https://sentinel-rpc.badnetwork.io',
  'https://sentinel-rpc.polkachu.com',
];

const HD_PATH = stringToPath("m/44'/118'/0'/0/0");
const PREFIX = 'sent';
const DENOM = 'udvpn';
const GAS_PRICE = GasPrice.fromString('0.1udvpn');

function readMnemonic() {
  const raw = readFileSync(resolve(ENV_PATH), 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 0) continue;
    const k = t.slice(0, eq).trim();
    if (k !== 'MNEMONIC') continue;
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (!v) throw new Error('MNEMONIC is empty in .env');
    return v;
  }
  throw new Error('MNEMONIC line not found in .env');
}

async function connect(wallet) {
  let lastErr;
  for (const url of RPC_POOL) {
    try {
      const client = await SigningStargateClient.connectWithSigner(url, wallet, {
        gasPrice: GAS_PRICE,
      });
      console.log(`[rpc] connected via ${url}`);
      return client;
    } catch (e) {
      lastErr = e;
      console.log(`[rpc] ${url} failed: ${e.message?.slice(0, 120) ?? e}`);
    }
  }
  throw lastErr;
}

async function main() {
  const mnemonic = readMnemonic();
  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, {
    prefix: PREFIX,
    hdPaths: [HD_PATH],
  });
  const [{ address: from }] = await wallet.getAccounts();

  // Sanity — never log mnemonic, only addresses.
  console.log(`[sender]    ${from}`);
  console.log(`[recipient] ${RECIPIENT}`);
  console.log(`[amount]    ${AMOUNT_DVPN} DVPN  (memo: "${MEMO}")`);

  const client = await connect(wallet);

  const bal = await client.getBalance(from, DENOM);
  const humanBal = Number(bal.amount) / 1e6;
  console.log(`[balance]   sender has ${humanBal} DVPN`);
  if (humanBal < AMOUNT_DVPN + 0.1) {
    throw new Error(`insufficient: need >${AMOUNT_DVPN + 0.1}, have ${humanBal}`);
  }

  const amount = coins(AMOUNT_DVPN * 1e6, DENOM);
  console.log(`[tx]        signing + broadcasting...`);
  const result = await client.sendTokens(from, RECIPIENT, amount, 'auto', MEMO);

  if (result.code !== 0) {
    console.error(`[tx]        FAILED code=${result.code} log=${result.rawLog}`);
    process.exit(1);
  }

  console.log(`[tx]        OK  hash=${result.transactionHash}  height=${result.height}  gas=${result.gasUsed}/${result.gasWanted}`);
  console.log(`[done]      explorer: https://www.mintscan.io/sentinel/txs/${result.transactionHash}`);
  client.disconnect?.();
}

main().catch((e) => {
  console.error(`[error] ${e.message ?? e}`);
  process.exit(1);
});
