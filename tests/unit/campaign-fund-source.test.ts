// Campaign funding: a lane is funded fully or not at all (lanes run 50918699786, 12-21).
// The campaign wallet had SOL but not the 4 tDVPN lane 0 needed (other runs held the rest): fund.mjs sent the SOL,
// then the tDVPN transfer failed in simulation, leaving lane 0 half funded until the sweep. It must check first.
import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
// @ts-expect-error plain .mjs script, no types
import { ataOf, dvpnToBase, solToLamports } from '../../scripts/campaign/lib.mjs';
// @ts-expect-error plain .mjs script, no types
import { fund } from '../../scripts/campaign/fund.mjs';

function setup(src: { sol: number; dvpn: number }) {
  const from = Keypair.fromSeed(new Uint8Array(32).fill(3));
  const to = Keypair.fromSeed(new Uint8Array(32).fill(4)).publicKey;
  const wallets = new Map([[from.publicKey.toBase58(), { lamports: solToLamports(src.sol), base: dvpnToBase(src.dvpn) }]]);
  const atas = new Map([[ataOf(from.publicKey).toBase58(), dvpnToBase(src.dvpn)]]);
  const sends: string[] = [];
  const conn = {
    getBalance: async (pk: { toBase58(): string }) => wallets.get(pk.toBase58())?.lamports ?? 0,
    getAccountInfo: async (ata: { toBase58(): string }) => (atas.has(ata.toBase58()) ? { data: Buffer.alloc(0) } : null),
    getTokenAccountBalance: async (ata: { toBase58(): string }) => ({ value: { amount: String(atas.get(ata.toBase58()) ?? 0n) } }),
    getSignaturesForAddress: async () => [],
    getLatestBlockhash: async () => { sends.push('send'); throw new Error('send attempted'); },
    sendTransaction: async () => { sends.push('send'); throw new Error('send attempted'); },
    sendRawTransaction: async () => { sends.push('send'); throw new Error('send attempted'); },
  };
  const args = {
    conn, from, to, solGoal: solToLamports(0.2), dvpnGoal: dvpnToBase(4), memoText: 'snm-campaign test lane-0',
    capSol: solToLamports(0.6), capDvpn: dvpnToBase(5), step: 'fund lane-0',
  };
  return { args, sends };
}

describe('campaign fund checks the source before sending', () => {
  it('refuses before any transfer when the campaign wallet lacks the tDVPN', async () => {
    const { args, sends } = setup({ sol: 1.9, dvpn: 2.9 });
    await expect(fund(args)).rejects.toThrow(/campaign wallet is short.*tDVPN/);
    expect(sends).toEqual([]);
  });

  it('refuses before any transfer when the campaign wallet lacks the SOL', async () => {
    const { args, sends } = setup({ sol: 0.1, dvpn: 50 });
    await expect(fund(args)).rejects.toThrow(/campaign wallet is short.*SOL/);
    expect(sends).toEqual([]);
  });

  it('goes on to send when the source covers both legs', async () => {
    const { args, sends } = setup({ sol: 1.9, dvpn: 50 });
    await expect(fund(args)).rejects.toThrow(/send attempted/);
    expect(sends.length).toBeGreaterThan(0);
  });
});
