// Campaign money check: which wallets count as the campaign's own (rc1 lanes run 50753696091, 12-21).
// That run checked lanes 0-9, while Mac's lane 11 runs funded and swept lane 11 from the same campaign wallet:
// 10 transfers with lane 11 were called UNEXPLAINED (MONEY BAD) though no money left the campaign.
import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
// @ts-expect-error plain .mjs script, no types
import { deriveLane } from '../../scripts/campaign/lib.mjs';
// @ts-expect-error plain .mjs script, no types
import { knownLaneAddresses } from '../../scripts/campaign/money-check.mjs';

const campaign = Keypair.fromSeed(new Uint8Array(32).fill(7));
const addr = (rc: string, n: number) => deriveLane(campaign, rc, n).publicKey.toBase58();

describe('money check known lane wallets', () => {
  it('knows every lane of the rc, not only the lanes this run checks', () => {
    const known: Set<string> = knownLaneAddresses(campaign, 'rc1');
    for (const n of [0, 9, 10, 11, 12, 31]) expect(known.has(addr('rc1', n))).toBe(true);
  });

  it('knows the lanes of earlier and the next rc (their runs share the campaign wallet)', () => {
    const known: Set<string> = knownLaneAddresses(campaign, 'rc3');
    for (const rc of ['rc1', 'rc2', 'rc3', 'rc4']) expect(known.has(addr(rc, 11))).toBe(true);
    expect(known.has(addr('rc5', 0))).toBe(false);
  });

  it('a non-numbered rc name knows only its own lanes', () => {
    const known: Set<string> = knownLaneAddresses(campaign, 'probe2');
    expect(known.has(addr('probe2', 11))).toBe(true);
    expect(known.has(addr('rc1', 0))).toBe(false);
  });

  it('an unrelated address stays unknown', () => {
    const known: Set<string> = knownLaneAddresses(campaign, 'rc1');
    expect(known.has(Keypair.generate().publicKey.toBase58())).toBe(false);
  });
});
