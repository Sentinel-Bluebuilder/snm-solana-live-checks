// ─── NM032: minimal NDJSON client for the app's CLI server (shared by Lane C scripts) ───
// Same wire protocol as tests/e2e/cli-e2e.mjs: hello → welcome, then {type:'run',line,id} →
// {type:'result',id,ok,text|error}. Replies are matched by id; a late reply is dropped.

import { readFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/** The endpoint the app used before it wrote cli-endpoint.json; still right for the Unix socket. */
export const PIPE = process.platform === 'win32'
  ? `\\\\.\\pipe\\sentinel-node-manager-solana-${os.userInfo().username || 'default'}`
  : `${os.homedir()}/.sentinel-node-manager-solana/cli.sock`;

/**
 * Where the running app listens. On Windows the pipe name ends in a random part (another user of the computer must not
 * open it first), so it can only be read from the cli-endpoint.json the app writes in its profile folder: named after
 * the package from source, after the product when packaged. The newest one wins. (cli-os.yml on Windows, 12-21.)
 */
export function discoverEndpoint() {
  if (process.env.SENTINEL_NODE_MANAGER_CLI_ENDPOINT) return process.env.SENTINEL_NODE_MANAGER_CLI_ENDPOINT;
  const roots = process.platform === 'win32'
    ? [process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')]
    : process.platform === 'darwin'
      ? [path.join(os.homedir(), 'Library', 'Application Support')]
      : [process.env.XDG_CONFIG_HOME, path.join(os.homedir(), '.config')].filter(Boolean);
  let best = null;
  for (const root of roots) {
    for (const name of ['sentinel-node-manager-solana', 'Sentinel Node Manager Solana']) {
      let found;
      try {
        found = JSON.parse(readFileSync(path.join(root, name, 'cli-endpoint.json'), 'utf8'));
      } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') console.error(`[cli] ${name}/cli-endpoint.json unreadable: ${err.message}`);
        continue;
      }
      if (found?.endpoint && (!best || String(found.startedAt ?? '') > String(best.startedAt ?? ''))) best = found;
    }
  }
  return best?.endpoint ?? PIPE;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// `password`: the app password, sent in the hello when the app has one (docs/CLI.md). Default SNM_APP_PASSWORD.
export async function connectCli(endpoint = discoverEndpoint(), { password = process.env.SNM_APP_PASSWORD } = {}) {
  const socket = net.createConnection(endpoint);
  let buf = '';
  let nextId = 0;
  let onWelcome;
  let busyHolder; // the server names the holder in its 'busy' line, before the watcher welcome
  const pending = new Map();

  socket.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (err) {
        console.error(`[cli] unparseable server line: ${err.message}`);
        continue;
      }
      if (msg.type === 'busy') busyHolder = msg.holder;
      else if (msg.type === 'welcome' && onWelcome) {
        onWelcome(msg);
        onWelcome = null;
      } else if (msg.type === 'result' && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        p.resolve(msg);
      }
    }
  });
  socket.on('close', () => {
    for (const p of pending.values()) p.reject(new Error('pipe closed mid-request'));
    pending.clear();
  });

  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.removeListener('error', reject);
      socket.on('error', (err) => console.error(`[cli] pipe error: ${err.message}`));
      const t = setTimeout(() => reject(new Error('no welcome from the CLI server')), 8000);
      onWelcome = (msg) => {
        clearTimeout(t);
        if (msg.mode === 'watcher') {
          socket.end(); // a refused client must not stay on as a watcher
          reject(new Error(`CLI server busy (held by ${busyHolder ?? 'another client'})`));
        }
        else resolve(msg);
      };
      socket.write(JSON.stringify({ type: 'hello', client: 'agent', ...(password ? { password } : {}) }) + '\n');
    });
  });

  const run = (line, timeoutMs = 120_000) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timed out after ${timeoutMs / 1000}s: ${line.slice(0, 80)}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    socket.write(JSON.stringify({ type: 'run', line, id }) + '\n');
  });

  /** Run and parse; throws on ok=false. */
  const call = async (line, timeoutMs) => {
    const r = await run(line, timeoutMs);
    if (!r.ok) throw new Error(`${line.split(' ')[0]}: ${r.error || 'command failed'}`);
    if (r.text === '(ok — no value)') return undefined;
    try {
      return JSON.parse(r.text);
    } catch (err) {
      // Plain-text result (not JSON) is a valid reply; hand it back as text.
      if (process.env.NM032_DEBUG) console.error(`[cli] text reply for ${line.split(' ')[0]}: ${err.message}`);
      return r.text;
    }
  };

  const close = () => {
    socket.write(JSON.stringify({ type: 'bye' }) + '\n');
    socket.end();
  };

  return { run, call, close };
}
