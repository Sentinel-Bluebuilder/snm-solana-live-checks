// ─── Test campaign: lane wallet from the campaign key ───
// Prints the lane address. With --out, writes the lane key file (mode 600) for the app to import; on
// GitHub Actions it masks the key text first so it can never reach a log.
//
// node scripts/campaign/derive-lane.mjs --campaign env:CAMPAIGN_KEYFILE --rc rc1 --lane 3 [--out <file>]
// node scripts/campaign/derive-lane.mjs --campaign env:CAMPAIGN_KEYFILE --rc rc1 --lanes 0-11   (addresses only)

import { writeFileSync } from 'node:fs';
import { deriveLane, fail, loadKey, parseArgs } from './lib.mjs';

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (!a.campaign || !a.rc) throw new Error('usage: derive-lane.mjs --campaign <key> --rc rcN (--lane N [--out file] | --lanes A-B)');
  const campaign = loadKey(a.campaign);
  if (a.lanes) {
    const [lo, hi] = String(a.lanes).split('-').map(Number);
    for (let n = lo; n <= (hi ?? lo); n++) console.log(`${n} ${deriveLane(campaign, a.rc, n).publicKey.toBase58()}`);
    return;
  }
  const lane = deriveLane(campaign, a.rc, Number(a.lane));
  if (a.out) {
    const text = JSON.stringify(Array.from(lane.secretKey));
    if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${text}`);
    writeFileSync(a.out, text, { mode: 0o600, flag: 'w' });
  }
  console.log(lane.publicKey.toBase58());
}

main().catch((err) => fail('derive-lane', err));
