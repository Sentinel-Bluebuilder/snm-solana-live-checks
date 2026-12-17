// ─── NM032 S12/S6: is store.json intact? ───
// Runs ON the test box. Prints one JSON line: size, parses?, node count, .bak state.
// Exit 0 = intact with the expected node count, 1 = lost/damaged.
//
// Usage: node s12-check-store.mjs --expect <nodeCount> [--dir <userData dir>]

import { existsSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, v, i, a) => (v.startsWith('--') ? [...acc, [v.slice(2), a[i + 1]]] : acc), []),
);
const EXPECT = Number(args.expect);
const DIR = args.dir || (process.platform === 'win32'
  ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'sentinel-node-manager-solana')
  : path.join(os.homedir(), '.config', 'sentinel-node-manager-solana'));

function inspect(file) {
  if (!existsSync(file)) return { exists: false };
  const size = statSync(file).size;
  const raw = readFileSync(file);
  const allZero = raw.length > 0 && raw.every((b) => b === 0);
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    return { exists: true, size, parses: true, nodes: Array.isArray(parsed.nodes) ? parsed.nodes.length : null };
  } catch (err) {
    return { exists: true, size, parses: false, allZero, error: err.message.slice(0, 80) };
  }
}

const store = inspect(path.join(DIR, 'store.json'));
const bak = inspect(path.join(DIR, 'store.json.bak'));
const intact = store.parses === true && (Number.isNaN(EXPECT) || store.nodes === EXPECT);
console.log(JSON.stringify({ kind: 's12-store', at: new Date().toISOString(), dir: DIR, expect: EXPECT, intact, store, bak }));
process.exit(intact ? 0 : 1);
