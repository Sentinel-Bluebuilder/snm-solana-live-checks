#!/usr/bin/env node
// Waits until the running app's CLI server answers `help` (Windows pipe or Unix socket), up to --max seconds.
//   node tests/e2e/campaign/wait-cli.mjs --max 180 [--create-wallet]
// --create-wallet: then makes a new, empty wallet (cli-args.mjs needs one) and prints only its address, never the phrase.
import { connectCli, sleep } from '../../../scripts/e2e/nm032/nm032-cli.mjs';

const i = process.argv.indexOf('--max');
const maxS = i > 0 ? Number(process.argv[i + 1]) : 180;
const until = Date.now() + maxS * 1000;
let last = '';
while (Date.now() < until) {
  try {
    const cli = await connectCli();
    const r = await cli.run('help', 30_000);
    cli.close();
    if (r.ok !== false) {
      console.log(`CLI server answers after ${Math.round((maxS * 1000 - (until - Date.now())) / 1000)} s`);
      if (process.argv.includes('--create-wallet')) {
        const c = await connectCli();
        const w = await c.run('wallet.create', 60_000);
        c.close();
        const address = w.ok === false ? null : JSON.parse(w.text || '{}').address;
        if (!address) {
          console.error(`wallet.create failed: ${w.error ?? 'no address in the reply'}`);
          process.exit(1);
        }
        console.log(`empty test wallet ${address}`);
      }
      process.exit(0);
    }
    last = r.error || 'help refused';
  } catch (err) {
    last = err.message;
  }
  await sleep(3000);
}
console.error(`CLI server did not answer in ${maxS} s: ${last}`);
process.exit(1);
