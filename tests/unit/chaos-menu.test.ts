// Chaos lane menu (rc3 run 50863618426): cancelDeploy and cutDeploy start a real deploy and stop it in preflight, so the
// app's funds gate (0.06 SOL + 1 tDVPN free) must pass first. Once a lane's tDVPN sat in bonds that unlock after removal
// (not waited for, owner rule), 48 such rounds were refused for money and counted VOID: 8 of 10 lanes passed 5 % void and
// failed with 0 product FAILs. A round the lane cannot pay for is swapped for a free one, never run to be refused.
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs script, no types
import { PAID_KINDS, SESSION_KINDS, pickRound } from '../e2e/campaign/chaos-menu.mjs';

const MENU = ['restart', 'stopStart', 'pricing', 'reads', 'dockerKill', 'withdraw', 'cancelDeploy', 'cutDeploy'];
// A pick that returns the items in turn, so each test names exactly what was drawn.
const seq = (...draws: string[]) => {
  let i = 0;
  return <T>(arr: T[]) => {
    const want = draws[i++];
    const hit = arr.find((x) => x === want);
    if (hit === undefined) throw new Error(`draw ${want} not offered: ${arr.join(',')}`);
    return hit;
  };
};

describe('chaos lane: rounds that need deploy money', () => {
  it('names the deploy rounds as paid', () => {
    expect([...PAID_KINDS].sort()).toEqual(['cancelDeploy', 'crashDump', 'cutDeploy', 'engineDeploy', 'killEarly', 'killFund', 'killOpen', 'killOpened', 'sixProtocols', 'switchDuringDeploy', 'twinDeploy']);
  });

  it('keeps a paid round when the lane can pay for a deploy', async () => {
    expect(await pickRound(MENU, seq('cutDeploy'), async () => true)).toBe('cutDeploy');
  });

  it('swaps a paid round for a free one when the money is in bonds', async () => {
    const kind = await pickRound(MENU, seq('cancelDeploy', 'reads'), async () => false);
    expect(kind).toBe('reads');
  });

  it('never asks about money for a free round', async () => {
    let asked = 0;
    const kind = await pickRound(MENU, seq('restart'), async () => (asked++, false));
    expect(kind).toBe('restart');
    expect(asked).toBe(0);
  });

  it('a money check that throws counts as cannot pay (the round stays free)', async () => {
    const kind = await pickRound(MENU, seq('cutDeploy', 'pricing'), async () => {
      throw new Error('fetch failed');
    });
    expect(kind).toBe('pricing');
  });

  it('ends the rounds when only paid rounds were asked for and the money is in bonds', async () => {
    expect(await pickRound(['killFund', 'killOpen'], seq('killFund'), async () => false)).toBeNull();
  });
});

// rc8 run 50947100372: three deploys left each lane ~0.001 tDVPN, and 21 rounds that open a test session (0.2 tDVPN
// escrow) failed on money the campaign had locked itself. Such a round is swapped for a free one, like a deploy round.
describe('chaos lane: rounds that open a test session', () => {
  const WITH_SESSIONS = [...MENU, 'session', 'receipts', 'killWithdraw', 'twinWithdraw', 'withdrawPartial'];

  it('names the rounds that open a session', () => {
    expect([...SESSION_KINDS].sort()).toEqual(['claimAll', 'killWithdraw', 'receipts', 'session', 'twinWithdraw', 'withdrawPartial']);
  });

  it('swaps a session round for a free one when the lane cannot pay the escrow', async () => {
    const kind = await pickRound(WITH_SESSIONS, seq('receipts', 'reads'), async () => true, async () => false);
    expect(kind).toBe('reads');
  });

  it('keeps a session round when the lane can pay the escrow', async () => {
    expect(await pickRound(WITH_SESSIONS, seq('twinWithdraw'), async () => false, async () => true)).toBe('twinWithdraw');
  });

  it('never offers another session round in its place', async () => {
    const kind = await pickRound(WITH_SESSIONS, seq('session', 'pricing'), async () => true, async () => false);
    expect(kind).toBe('pricing');
  });

  it('a session money check that throws counts as cannot pay', async () => {
    const kind = await pickRound(WITH_SESSIONS, seq('session', 'restart'), async () => true, async () => {
      throw new Error('fetch failed');
    });
    expect(kind).toBe('restart');
  });

  it('without a session money check the round runs (older callers)', async () => {
    expect(await pickRound(WITH_SESSIONS, seq('session'), async () => false)).toBe('session');
  });
});
