// Campaign collect (plan B3 part 2, 12-21): a lane ends with its removals parked at "unbonding" and its runner gone.
// collect-nodes.yml restores the lane's app profile on a new runner an hour later and drives each node to the end.
// The lane's server was that runner: no removal can reach it again, so a remote node must be marked "server gone"
// before anything else, or every step waits for a Reconnect that never comes and the bond stays in the vault.
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs script, no types
import { collectStep, collectDone, collectRpcSettings } from '../../tests/e2e/campaign/collect-step.mjs';

describe('collect: next command for a node a lane left behind', () => {
  it('a remote node still running (the lane ended mid-round) is removed first', () => {
    expect(collectStep({ id: 'a', target: 'remote' })).toBe('nodes.remove');
  });

  it('a remote node in removal is marked server gone before any other step', () => {
    expect(collectStep({ id: 'a', target: 'remote', removalStage: 'unbonding' })).toBe('nodes.forgetServer');
    expect(collectStep({ id: 'a', target: 'remote', removalStage: 'sweep', pendingHostCleanup: { ports: [] } })).toBe('nodes.forgetServer');
  });

  it('once server gone, an unbonding node withdraws its bond', () => {
    expect(collectStep({ id: 'a', target: 'remote', removalStage: 'unbonding', serverGone: true })).toBe('nodes.withdrawBond');
    expect(collectStep({ id: 'a', target: 'remote', removalStage: 'withdraw-bond', serverGone: true })).toBe('nodes.withdrawBond');
  });

  it('a local node needs no server mark: its chain calls run in this runner\'s Docker', () => {
    expect(collectStep({ id: 'a', target: 'local', removalStage: 'unbonding' })).toBe('nodes.withdrawBond');
    expect(collectStep({ id: 'a', target: 'local', removalStage: 'close' })).toBe('nodes.retryRemoval');
  });

  it('any other stage goes on now instead of at the next timer', () => {
    expect(collectStep({ id: 'a', target: 'remote', removalStage: 'sweep', serverGone: true })).toBe('nodes.retryRemoval');
    expect(collectStep({ id: 'a', target: 'remote', removalStage: 'close', serverGone: true })).toBe('nodes.retryRemoval');
  });

  it('a sweep that only waits for server cleanup is finished by forgetting the server again', () => {
    expect(collectStep({ id: 'a', target: 'remote', removalStage: 'sweep', serverGone: true, pendingHostCleanup: { ports: [] } })).toBe('nodes.forgetServer');
  });

  it('done only when the app lists no node at all', () => {
    expect(collectDone([])).toBe(true);
    expect(collectDone([{ id: 'a', target: 'local', removalStage: 'done' }])).toBe(false);
  });

  // 12-22 collect 50944111002: lanes of measure run 50899773657 saved a profile whose only RPC was the lane's counting
  // proxy (172.17.0.1:18899). That proxy died with the lane runner: 39 passes of "Could not connect", no bond back.
  it('points the restored profile at the real devnet server, dropping the dead lane proxy', () => {
    expect(collectRpcSettings('https://devnet.example/rpc')).toEqual({ rpcUrls: ['https://devnet.example/rpc'] });
  });

  it('without a devnet server it refuses instead of keeping the lane proxy', () => {
    expect(() => collectRpcSettings('')).toThrow(/DEVNET_RPC_URL/);
    expect(() => collectRpcSettings(undefined)).toThrow(/DEVNET_RPC_URL/);
  });
});
