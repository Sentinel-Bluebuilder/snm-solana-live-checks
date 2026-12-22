// Campaign money check: which wallets count as the campaign's own (rc1 lanes run 50753696091, 12-21).
// That run checked lanes 0-9, while Mac's lane 11 runs funded and swept lane 11 from the same campaign wallet:
// 10 transfers with lane 11 were called UNEXPLAINED (MONEY BAD) though no money left the campaign.
import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
// @ts-expect-error plain .mjs script, no types
import { deriveLane } from '../../scripts/campaign/lib.mjs';
// @ts-expect-error plain .mjs script, no types
import { campaignLaneOf, isTopUp, knownLaneAddresses, ownerShares, ownerTopUpSigs } from '../../scripts/campaign/money-check.mjs';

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

  // Lane 11 run 50786722926 (rc1) went BAD on transfers of the efficiency lanes (rc=eff1) funded in the same window,
  // and eff1's own check went BAD on lane 11's sweep. Both share the campaign wallet.
  it('rc runs and efficiency runs know each other\'s lanes', () => {
    const rcKnown: Set<string> = knownLaneAddresses(campaign, 'rc1');
    for (const eff of ['eff1', 'eff2', 'eff9']) expect(rcKnown.has(addr(eff, 0))).toBe(true);
    const effKnown: Set<string> = knownLaneAddresses(campaign, 'eff1');
    for (const rc of ['rc1', 'rc2', 'rc9', 'eff2']) expect(effKnown.has(addr(rc, 11))).toBe(true);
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

// 12-21: rc1 lanes, Mac lane 11, efficiency lanes and an "rc1-killcheck" lane shared the campaign wallet; each run's
// check called the others' fund and sweep transfers UNEXPLAINED. The memo names the lane; the key proves it.
describe('a campaign transfer vouched for by its memo', () => {
  const campaign = Keypair.generate();
  const lane = (rc: string, n: number) => deriveLane(campaign, rc, n).publicKey.toBase58();
  const stranger = Keypair.generate().publicKey.toBase58();

  it('any rc label: the memo lane is the counterparty', () => {
    for (const [rc, n] of [['rc1', 11], ['rc1-killcheck', 12], ['eff2', 3], ['rc7', 0]] as const) {
      expect(campaignLaneOf(`snm-campaign ${rc} lane-${n} run-123 sol`, campaign, [lane(rc, n)])).toMatchObject({ rc, lane: n });
      expect(campaignLaneOf(`snm-campaign ${rc} lane-${n} sweep tdvpn`, campaign, [lane(rc, n)])).not.toBeNull();
    }
  });
  it('a memo cannot vouch for an address that is not its lane', () => {
    expect(campaignLaneOf('snm-campaign rc1 lane-3 run-1 sol', campaign, [stranger])).toBeNull();
    expect(campaignLaneOf('snm-campaign rc1 lane-3 run-1 sol', campaign, [lane('rc1', 4)])).toBeNull();
    expect(campaignLaneOf('snm-campaign rc1 lane-3 run-1 sol', Keypair.generate(), [lane('rc1', 3)])).toBeNull();
  });
  it('no memo, another memo, or no campaign key: nothing is vouched for', () => {
    expect(campaignLaneOf(null, campaign, [lane('rc1', 0)])).toBeNull();
    expect(campaignLaneOf('snm-campaign gather', campaign, [lane('rc1', 0)])).toBeNull();
    expect(campaignLaneOf('snm-campaign rc1 lane-0 sol', null, [lane('rc1', 0)])).toBeNull();
  });
});

// Efficiency run 50885717713 (rc eff4m, 12-21): the owner topped the campaign wallet up from old test wallets with
// gather-sol.mjs (memo "snm-campaign gather") while the run was going; its check called all 13 top-ups UNEXPLAINED.
// Money that only came IN to the campaign wallet, paid for by the sender, cannot be a loss.
describe('an owner top-up into the campaign wallet', () => {
  const camp = Keypair.generate().publicKey.toBase58();
  const sender = Keypair.generate().publicKey.toBase58();
  const base = { memo: 'snm-campaign gather', wallet: camp, campaign: camp, feePayer: sender, solDelta: 125_423_480, dvpnDelta: 0n };

  it('a gather transfer that only adds SOL to the campaign wallet is a top-up', () => {
    expect(isTopUp(base)).toBe(true);
    // tDVPN only, sent by the funder (12-22: lanes waited for tDVPN): the wallet's SOL does not move.
    expect(isTopUp({ ...base, solDelta: 0, dvpnDelta: 100_000_000n })).toBe(true);
    expect(isTopUp({ ...base, solDelta: 0, dvpnDelta: 0n })).toBe(false);
  });
  it('money leaving, a fee paid by the wallet, tDVPN leaving, another memo or another wallet: not a top-up', () => {
    expect(isTopUp({ ...base, solDelta: -5000 })).toBe(false);
    expect(isTopUp({ ...base, solDelta: 0 })).toBe(false);
    expect(isTopUp({ ...base, feePayer: camp })).toBe(false);
    expect(isTopUp({ ...base, dvpnDelta: -1n })).toBe(false);
    expect(isTopUp({ ...base, memo: 'snm-campaign gather extra' })).toBe(false);
    expect(isTopUp({ ...base, memo: null })).toBe(false);
    expect(isTopUp({ ...base, wallet: sender })).toBe(false);
    expect(isTopUp({ ...base, campaign: null })).toBe(false);
  });

  // Sweep collect 50944875689 (12-22): at 03:27Z the owner moved SOL from two old funder-funded test wallets
  // (DY9g3W…, GZP8v8…) into the campaign wallet by hand, with no memo. Unexplained, and GZP8v8 then counted as an
  // unsaved node key. A memo-less top-up counts only when its signature is in the committed owner list.
  it('a memo-less top-up counts only when its signature is in the owner list', () => {
    const sig = '4U4Zwkr63S3YooWC9sK8Bwnyz36V5Hh3GkiK3E5kmePErnBi5zPqpUE9WHB1tLhDAP7oxFjD3g2mbzKRrD61gk6Y';
    const listed = new Set([sig]);
    expect(isTopUp({ ...base, memo: null, sig, ownerTopUps: listed })).toBe(true);
    expect(isTopUp({ ...base, memo: null, sig: 'other', ownerTopUps: listed })).toBe(false);
    expect(isTopUp({ ...base, memo: null, sig })).toBe(false);
    expect(isTopUp({ ...base, memo: null, sig, ownerTopUps: listed, solDelta: -5000 })).toBe(false);
    expect(isTopUp({ ...base, memo: null, sig, ownerTopUps: listed, feePayer: camp })).toBe(false);
    expect(isTopUp({ ...base, memo: null, sig, ownerTopUps: listed, wallet: sender })).toBe(false);
  });

  it('the committed owner list holds the 12-22 hand top-ups', () => {
    const list: Set<string> = ownerTopUpSigs();
    expect(list.has('4U4Zwkr63S3YooWC9sK8Bwnyz36V5Hh3GkiK3E5kmePErnBi5zPqpUE9WHB1tLhDAP7oxFjD3g2mbzKRrD61gk6Y')).toBe(true);
    expect(list.size).toBe(4);
  });
  it('the owner-ordered share to the efficiency project is listed with its receiving address', () => {
    expect(ownerShares().get('5rxWabL1emaB7bKJNxjqZJhh7kucEShbfZmYMHryaXm4JwL9N4mdCJDj9D3i5UoEWryMNemqtxhc2KrUHy5cnNs2')).toBe('416AxJqruQZjMJzRPhnJ8FamEDRSqK3PRj1rKfe6dnf9');
  });
});
