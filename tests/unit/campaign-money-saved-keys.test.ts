// Campaign money check: node keys left with value and no saved copy (plan B3, 12-21).
// Every lane removed its nodes without waiting for the unbonding hour, then the runner was gone with the app's only copy
// of each node key: the bond and the node's rent (~0.05 SOL each, ~1 SOL on rc1) could never come back. The money check
// called that "node-key" and said MONEY OK. A node key that still holds value must have been saved by the lane.
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs script, no types
import { savedKeysFrom, unsavedNodeKeys } from '../../scripts/campaign/money-check.mjs';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const A = 'NodeKeyA111111111111111111111111111111111111';
const B = 'NodeKeyB111111111111111111111111111111111111';
const C = 'NodeKeyC111111111111111111111111111111111111';

describe('money check: node keys without a saved key', () => {
  it('flags a node key that still holds value and was not saved', async () => {
    const holds = async (k: string) => k !== C; // C was swept and its node closed: nothing left
    expect(await unsavedNodeKeys([A, B, C], new Set([A]), holds)).toEqual([B]);
  });

  it('a lane that saved nothing fails on every node key with value (the rc1 lanes)', async () => {
    expect(await unsavedNodeKeys([A, B], new Set(), async () => true)).toEqual([A, B]);
  });

  it('an emptied node key needs no saved copy', async () => {
    expect(await unsavedNodeKeys([A], new Set(), async () => false)).toEqual([]);
  });

  it('reads the saved node keys of every lane from the run\'s saved-nodes files', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'saved-'));
    writeFileSync(path.join(dir, 'saved-nodes-0.json'), JSON.stringify({ lane: 0, operators: [A] }));
    writeFileSync(path.join(dir, 'saved-nodes-3.json'), JSON.stringify({ lane: 3, operators: [B] }));
    writeFileSync(path.join(dir, 'chaos-lane-0.json'), '{}');
    expect([...savedKeysFrom(dir)].sort()).toEqual([A, B]);
    expect(savedKeysFrom(path.join(dir, 'missing')).size).toBe(0);
  });
});
