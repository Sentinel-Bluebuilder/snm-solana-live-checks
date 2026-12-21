// ─── Failure catalogue (phase 4b-B, memory/CATEGORY-HUNT.md) ───
// What a server really prints when it fails, and what the user must read instead. Each row is a server state; every
// action on that server must name the real cause and what to do, never Docker's or the shell's raw text alone.
// B1 (12-22): Docker installed but stopped on the server gave "docker restart failed: Cannot connect to the Docker
// daemon at unix:///var/run/docker.sock. Is the docker daemon running?" on Restart, the same raw text on Stop and Remove.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  fail: null as null | { code: number; stderr: string },
  install: null as null | { code: number; stderr: string },
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-test', isPackaged: false, getAppPath: () => '/tmp' } }));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/main/services/cli-probe', () => ({ cliLayoutOf: async () => 'current' }));
vi.mock('../../src/main/services/ssh', () => ({
  connectClient: async () => ({ end: vi.fn(), destroy: vi.fn(), on: vi.fn() }),
  noSudoError: () => new Error('no sudo'),
  shellQuote: (parts: string[]) => parts.map((p) => `'${p.replace(/'/g, `'\\''`)}'`).join(' '),
  uploadBuffer: vi.fn(),
  uploadFile: vi.fn(),
  runRemote: async (_client: unknown, command: string) => {
    if (command === 'id -u') return { code: 0, stdout: '0\n', stderr: '' };
    if (command.includes('$HOME')) return { code: 0, stdout: '/root', stderr: '' };
    // Docker missing (install rows): the probe finds Linux and no docker; the install fails as the row says.
    if (h.install && command.includes('KERNEL')) return { code: 0, stdout: 'KERNEL Linux\n', stderr: '' };
    if (h.install && command.includes('get.docker.com')) return { code: h.install.code, stdout: '', stderr: h.install.stderr };
    // A docker command on a server in the failure state of the row.
    if (h.fail && command.includes("'docker'")) return { code: h.fail.code, stdout: '', stderr: h.fail.stderr };
    return { code: 0, stdout: '', stderr: '' };
  },
}));

import { openRuntime } from '../../src/main/services/node-runtime';

const ID = '0b7c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d';
const HOST = '203.0.113.9';
const creds = { host: HOST, port: 22, username: 'root', password: 'x' };
const node = { id: ID, target: 'remote' as const, host: HOST, runtimeId: undefined, imageTag: 'x' };

const failure = async (action: (rt: Awaited<ReturnType<typeof openRuntime>>) => Promise<unknown>): Promise<string> => {
  const rt = await openRuntime(node, creds);
  try {
    await action(rt);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('the action did not fail');
};

const ACTIONS: Array<[string, (rt: Awaited<ReturnType<typeof openRuntime>>) => Promise<unknown>]> = [
  ['Stop', (rt) => rt.stopContainer()],
  ['Restart', (rt) => rt.restartContainer()],
  ['Remove', (rt) => rt.removeContainer()],
  ['status check', (rt) => rt.isRunning(true)],
];

// Real server outputs (Ubuntu 24.04, Docker 27; the disk-full row from round 3 R3).
const ROWS: Array<{ state: string; code: number; stderr: string; want: RegExp; not?: RegExp }> = [
  {
    state: 'Docker installed but stopped',
    code: 1,
    stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n',
    want: new RegExp(`Docker is not running on ${HOST.replace(/\./g, '\\.')}.*systemctl start docker`),
    not: /unix:\/\/\/var\/run\/docker\.sock/,
  },
  {
    state: 'disk full',
    code: 1,
    stderr: 'Error response from daemon: write /var/lib/docker/x: no space left on device\n',
    want: new RegExp(`${HOST.replace(/\./g, '\\.')} is out of disk space`),
  },
];

beforeEach(() => {
  h.fail = null;
  h.install = null;
});

describe('failure catalogue: what the user reads when the server fails', () => {
  for (const row of ROWS) {
    for (const [name, action] of ACTIONS) {
      it(`${row.state}: ${name} names the cause and what to do`, async () => {
        h.fail = { code: row.code, stderr: row.stderr };
        const msg = await failure(action);
        expect(msg).toMatch(row.want);
        if (row.not) expect(msg).not.toMatch(row.not);
      });
    }
  }
});

// B5 (12-22): a fresh VPS runs its automatic updates for the first minutes; the Docker install then failed with apt's
// lock text. Real output, Ubuntu 24.04 (unattended-upgrades).
describe('failure catalogue: installing Docker on the server', () => {
  it('a package manager busy with updates says to wait, not "Docker install failed: E: Could not get lock"', async () => {
    h.install = {
      code: 100,
      stderr:
        'E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 1873 (unattended-upgr)\n' +
        'E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?\n',
    };
    const msg = await failure((rt) => rt.ensureDocker(() => undefined));
    expect(msg).toMatch(new RegExp(`${HOST.replace(/\./g, '\\.')} is installing system updates.*few minutes`));
    expect(msg).not.toMatch(/lock-frontend/);
  });
});

