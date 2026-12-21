#!/usr/bin/env node
// Waits until the running app's CLI server answers `help` (Windows pipe or Unix socket), up to --max seconds.
//   node tests/e2e/campaign/wait-cli.mjs --max 180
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
