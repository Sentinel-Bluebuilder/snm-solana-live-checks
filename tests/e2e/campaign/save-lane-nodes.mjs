#!/usr/bin/env node
// ─── Test campaign: keep every node key a lane still holds (plan B3) ───
//   node tests/e2e/campaign/save-lane-nodes.mjs --lane N --list saved-nodes-N.json --keys <dir>
// A lane removes its nodes without waiting for the unbonding hour (owner rule), and the runner then ends with the app's
// only copy of each node key: bond and rent were lost for good (rc1, ~1 SOL). Run while the app is still up:
//  - writes every node's key file into --keys (nodes.exportKey, mode 600; lanes.yml encrypts it with the app profile);
//  - writes the node keys' PUBLIC addresses to --list ({ lane, operators, nodes }), read by money-check.mjs --saved.
// A node the app no longer lists holds nothing: the app drops a record only once its key is swept empty.
// Exits 1 when a listed node's key could not be written (the money check then names it).
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { connectCli } from '../../../scripts/e2e/nm032/nm032-cli.mjs';

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const LANE = Number(opt('lane'));
const LIST = opt('list');
const KEYS = opt('keys');
if (!Number.isInteger(LANE) || !LIST || !KEYS) {
  console.error('usage: save-lane-nodes.mjs --lane N --list <file> --keys <dir>');
  process.exit(2);
}
mkdirSync(KEYS, { recursive: true, mode: 0o700 });
const cli = await connectCli();
let failed = 0;
const operators = [];
const nodes = [];
try {
  const list = (await cli.call('nodes.list', 60_000)) ?? [];
  for (const n of list) {
    if (!n.operatorAddress) continue;
    try {
      // measure-lane.mjs saves each key right after its deploy: a file already there is that key (eff7: 4 keys were
      // there, and the export refused to write over them, so the lane read as "0 saved, 4 NOT written").
      const file = path.join(KEYS, `${n.operatorAddress}.json`);
      if (!(statSync(file, { throwIfNoEntry: false })?.size > 0)) await cli.call(`nodes.exportKey ${n.id} --file ${file}`, 30_000);
      // Counted as saved only once its key file exists: a key not written must stay BAD in the money check.
      operators.push(n.operatorAddress);
      nodes.push({ id: n.id, operator: n.operatorAddress, removalStage: n.removalStage ?? null });
    } catch (err) {
      failed += 1;
      console.error(`node ${n.id.slice(0, 8)} (${n.operatorAddress}): key not written: ${err.message}`);
    }
  }
} finally {
  cli.close();
}
writeFileSync(LIST, JSON.stringify({ lane: LANE, operators, nodes }, null, 2));
console.log(`lane ${LANE}: ${operators.length} node key(s) saved${failed ? `, ${failed} NOT written` : ''}`);
process.exit(failed ? 1 : 0);
