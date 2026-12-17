// ─── With an app password, the command line asks for it before anything runs (audit 2026-12-16) ───
// Before, any program of this user could open the pipe and run wallet.send or nodes.revealMnemonic.
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ home: '', on: true, ran: [] as string[], signOut: [] as Array<() => void> }));
vi.mock('electron', () => ({ app: { getPath: () => h.home }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('node:os', async (load) => {
  const actual = await load<typeof import('node:os')>();
  return { ...actual, default: { ...actual.default, homedir: () => h.home } };
});
vi.mock('../../src/main/services/store', () => ({ readStore: async () => ({ wallet: { address: 'wallet-a' } }) }));
vi.mock('../../src/main/services/cli-registry', () => ({
  runCommand: async (line: string) => {
    h.ran.push(line);
    return { ok: true, text: 'sent' };
  },
}));
vi.mock('../../src/main/services/app-password', () => ({
  passwordOn: () => h.on,
  onSignOut: (fn: () => void) => {
    h.signOut.push(fn);
    return () => undefined;
  },
  checkPassword: async (given: unknown) => {
    if (given !== 'right one') throw new Error('Wrong password.');
  },
}));
vi.mock('../../src/main/services/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

const { startCliServer, stopCliServer } = await import('../../src/main/services/cli-server');
const sockets: net.Socket[] = [];

async function open(endpoint: string) {
  const socket = net.createConnection(endpoint);
  sockets.push(socket);
  const messages: Array<{ type: string; error?: string; retry?: boolean; ok?: boolean }> = [];
  let closed = false;
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk.toString();
    const parts = buffer.split('\n');
    buffer = parts.pop() ?? '';
    for (const item of parts) messages.push(JSON.parse(item));
  });
  socket.on('close', () => void (closed = true));
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const send = (value: object) => socket.write(JSON.stringify(value) + '\n');
  const count = (type: string) => messages.filter((m) => m.type === type).length;
  const waitFor = (type: string, n = 1) => vi.waitFor(() => expect(count(type)).toBeGreaterThanOrEqual(n));
  return { messages, send, waitFor, count, isClosed: () => closed };
}

beforeEach(async () => {
  h.home = await fs.mkdtemp(path.join(os.tmpdir(), 'snm-cli-login-'));
  h.on = true;
  h.ran = [];
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await stopCliServer();
  await fs.rm(h.home, { recursive: true, force: true });
});

it('runs nothing for a client that did not give the app password', async () => {
  const { endpoint } = await startCliServer();
  const c = await open(endpoint!);
  c.send({ type: 'hello', client: 'agent' });
  await c.waitFor('auth-required');
  c.send({ type: 'run', line: 'wallet.send --to x --amount 1' });
  await c.waitFor('result');
  expect(c.messages.find((m) => m.type === 'result')?.ok).toBe(false);
  expect(c.count('welcome')).toBe(0);
  expect(h.ran).toEqual([]);
});

it('lets the client in with the right password', async () => {
  const { endpoint } = await startCliServer();
  const c = await open(endpoint!);
  c.send({ type: 'hello', client: 'shell', password: 'right one' });
  await c.waitFor('welcome');
  c.send({ type: 'run', line: 'wallet.get' });
  await c.waitFor('result');
  expect(h.ran).toEqual(['wallet.get']);
});

it('closes the connection after three wrong passwords', async () => {
  const { endpoint } = await startCliServer();
  const c = await open(endpoint!);
  for (let i = 1; i <= 3; i++) {
    c.send({ type: 'hello', client: 'shell', password: `guess ${i}` });
    await c.waitFor('auth-required', i);
  }
  const answers = c.messages.filter((m) => m.type === 'auth-required');
  expect(answers.map((m) => m.retry)).toEqual([true, true, false]);
  expect(answers[0].error).toBe('Wrong password.');
  await vi.waitFor(() => expect(c.isClosed()).toBe(true));
  expect(c.count('welcome')).toBe(0);
});

it('asks nothing when the app has no password (the OS keeps other users out)', async () => {
  h.on = false;
  const { endpoint } = await startCliServer();
  const c = await open(endpoint!);
  c.send({ type: 'hello', client: 'shell' });
  await c.waitFor('welcome');
});

it('signs every connection out when the app is locked or its password changes', async () => {
  const { endpoint } = await startCliServer();
  const active = await open(endpoint!);
  active.send({ type: 'hello', client: 'agent', password: 'right one' });
  await active.waitFor('welcome');
  const watcher = await open(endpoint!);
  watcher.send({ type: 'hello', client: 'shell', password: 'right one' });
  await watcher.waitFor('welcome');
  expect(h.signOut).toHaveLength(1);
  h.signOut[0]();
  await vi.waitFor(() => expect(active.isClosed() && watcher.isClosed()).toBe(true));
  expect(active.messages.at(-1)).toMatchObject({ type: 'auth-required', retry: false });
  expect(watcher.messages.at(-1)).toMatchObject({ type: 'auth-required', retry: false });
});
