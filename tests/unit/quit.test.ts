import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = { stopNodesOnQuit: true, nodes: [] as Array<{ id: string; status: string; removalStage?: string }> };
const stopNode = vi.fn(async (_id: string): Promise<void> => undefined);
vi.mock('../../src/main/services/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/settings', () => ({ getSettings: async () => state }));
vi.mock('../../src/main/services/node-manager', () => ({ listNodes: async () => state.nodes, stopNode: (id: string) => stopNode(id) }));
const { stopNodesForQuit } = await import('../../src/main/services/quit');

beforeEach(() => {
  stopNode.mockReset().mockResolvedValue(undefined);
  state.stopNodesOnQuit = true;
  state.nodes = [{ id: 'a', status: 'online' }, { id: 'b', status: 'loading' }, { id: 'c', status: 'offline' }, { id: 'd', status: 'online', removalStage: 'delisting' }];
});

describe('quitting the app', () => {
  it('stops the running nodes, one failure or not', async () => {
    stopNode.mockRejectedValueOnce(new Error('docker'));
    await stopNodesForQuit();
    expect(stopNode.mock.calls.map((c) => c[0])).toEqual(['a', 'b']);
  });
  it('leaves them running when the setting is off', async () => {
    state.stopNodesOnQuit = false;
    await stopNodesForQuit();
    expect(stopNode).not.toHaveBeenCalled();
  });
  it('does not wait for a server that never answers', async () => {
    stopNode.mockReturnValue(new Promise(() => undefined));
    await stopNodesForQuit(30);
  });
});
