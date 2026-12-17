// ─── NM032: minimal NDJSON client for the app's CLI server (shared by Lane C scripts) ───
// Same wire protocol as tests/e2e/cli-e2e.mjs: hello → welcome, then {type:'run',line,id} →
// {type:'result',id,ok,text|error}. Replies are matched by id; a late reply is dropped.

import net from 'node:net';
import os from 'node:os';

export const PIPE = process.platform === 'win32'
  ? `\\\\.\\pipe\\sentinel-node-manager-solana-${os.userInfo().username || 'default'}`
  : `${os.homedir()}/.sentinel-node-manager-solana/cli.sock`;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function connectCli(endpoint = PIPE) {
  const socket = net.createConnection(endpoint);
  let buf = '';
  let nextId = 0;
  let onWelcome;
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
      if (msg.type === 'welcome' && onWelcome) {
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
        if (msg.mode === 'watcher') reject(new Error(`CLI server busy (held by ${msg.holder})`));
        else resolve(msg);
      };
      socket.write(JSON.stringify({ type: 'hello', client: 'agent' }) + '\n');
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
