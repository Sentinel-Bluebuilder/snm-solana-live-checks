// ─── Counting hook for the real app (live measurement lane) ───
// Loaded with `electron -r tools/rpc-load/app-count.cjs .`; it changes nothing in the app's source, so any version
// (rc1 included) is measured by the same code. Counts, from inside the app's main process:
//   - database: statements run (prepared run/get/all/iterate + exec) and transactions committed (better-sqlite3)
//   - store.json writes (rename of the file in userData)
//   - IPC calls from the screens, per channel
//   - outside HTTP from the main process, per host (no paths, no queries: keys never reach the file)
// Written as JSON to SNM_COUNT_FILE every 5 s and at exit. Off unless SNM_COUNT_FILE is set.
'use strict';
const fs = require('fs');
const path = require('path');

const OUT = process.env.SNM_COUNT_FILE;
if (OUT) {
  const counted = { since: Date.now(), sqlStatements: 0, sqlCommits: 0, storeWrites: 0, ipcCalls: 0, ipcByChannel: {}, httpOut: 0, httpHosts: {} };

  // ─── Database ───
  try {
    const Database = require(require.resolve('better-sqlite3', { paths: [process.cwd()] }));
    const proto = Database.prototype;
    const prepare = proto.prepare;
    proto.prepare = function (...a) {
      const st = prepare.apply(this, a);
      for (const m of ['run', 'get', 'all', 'iterate']) {
        const f = st[m];
        if (typeof f === 'function') st[m] = (...b) => { counted.sqlStatements += 1; return f.apply(st, b); };
      }
      return st;
    };
    const exec = proto.exec;
    proto.exec = function (...a) {
      counted.sqlStatements += 1;
      if (/\bCOMMIT\b/i.test(String(a[0]))) counted.sqlCommits += 1;
      return exec.apply(this, a);
    };
    const transaction = proto.transaction;
    proto.transaction = function (...a) {
      const tx = transaction.apply(this, a);
      const once = (fn) => (...b) => { const r = fn(...b); counted.sqlCommits += 1; return r; };
      const wrapped = Object.assign(once(tx), tx);
      for (const k of ['deferred', 'immediate', 'exclusive']) if (typeof tx[k] === 'function') wrapped[k] = once(tx[k]);
      return wrapped;
    };
  } catch (err) {
    console.error('[app-count] database not counted:', err.message);
  }

  // ─── Outside HTTP (host only) ───
  const hostOf = (input) => {
    try {
      return new URL(typeof input === 'string' ? input : input.url ?? String(input)).host;
    } catch (err) {
      return 'unparsed:' + err.name;
    }
  };
  const fetch0 = globalThis.fetch;
  if (typeof fetch0 === 'function') {
    globalThis.fetch = (input, init) => {
      const host = hostOf(input);
      counted.httpOut += 1;
      counted.httpHosts[host] = (counted.httpHosts[host] ?? 0) + 1;
      return fetch0(input, init);
    };
  }
  for (const mod of ['http', 'https']) {
    const m = require(mod);
    const request = m.request;
    m.request = function (...a) {
      const first = a[0];
      // Docker (dockerode) talks HTTP over a socket file: counted apart, by the socket's name only.
      const host = typeof first === 'string' || first instanceof URL ? hostOf(first)
        : first?.socketPath ? `socket:${String(first.socketPath).split(/[\\/]/).pop()}`
        : `${first?.hostname ?? first?.host ?? '?'}${first?.port ? ':' + first.port : ''}`;
      counted.httpOut += 1;
      counted.httpHosts[host] = (counted.httpHosts[host] ?? 0) + 1;
      return request.apply(this, a);
    };
    m.get = function (...a) {
      const req = m.request(...a);
      req.end();
      return req;
    };
  }

  // ─── IPC and store.json (need the app object) ───
  const { app, ipcMain, powerMonitor } = require('electron');
  // The system idle time main paces by (index.ts idleSec): proves the "away" phase was seen as away.
  counted.systemIdleSec = null;
  const idle = () => {
    try {
      counted.systemIdleSec = powerMonitor.getSystemIdleTime();
    } catch (err) {
      counted.systemIdleSec = 'unreadable: ' + err.message;
    }
  };
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, fn) => handle(channel, (...a) => {
    counted.ipcCalls += 1;
    counted.ipcByChannel[channel] = (counted.ipcByChannel[channel] ?? 0) + 1;
    return fn(...a);
  });
  app.whenReady().then(() => {
    const home = app.getPath('userData');
    try {
      fs.watch(home, (event, file) => {
        if (file === 'store.json' && event === 'rename') counted.storeWrites += 1;
      });
    } catch (err) {
      console.error('[app-count] store.json not watched:', err.message);
    }
  }, (err) => console.error('[app-count] app never ready:', err.message));

  // ─── Window, memory, database files ───
  // SNM_WINDOW_CMD names a file the driver writes `hide`, `show`, `minimize` or `restore` into: the window does it, as
  // when someone closes it to the tray or minimises it. A window manager is not needed (Xvfb has none).
  const CMD = process.env.SNM_WINDOW_CMD;
  let lastCmd = '';
  const win = () => require('electron').BrowserWindow.getAllWindows()[0];
  const windowCmd = () => {
    if (!CMD || !app.isReady()) return;
    let cmd = '';
    try {
      cmd = fs.readFileSync(CMD, 'utf8').trim();
    } catch (err) {
      if (err.code !== 'ENOENT') console.error('[app-count] window command unreadable:', err.message);
      return;
    }
    if (!cmd || cmd === lastCmd) return;
    lastCmd = cmd;
    const w = win();
    if (!w) return;
    if (cmd === 'hide') w.hide();
    else if (cmd === 'show') w.show();
    else if (cmd === 'minimize') w.minimize();
    else if (cmd === 'restore') w.restore();
    console.log('[app-count] window ' + cmd);
  };
  const machine = () => {
    const w = win();
    counted.window = w ? { visible: w.isVisible(), minimized: w.isMinimized() } : null;
    counted.mainRssMb = Math.round(process.memoryUsage().rss / 1048576);
    try {
      counted.appMemMb = Math.round(app.getAppMetrics().reduce((a, m) => a + (m.memory?.workingSetSize ?? 0), 0) / 1024);
    } catch (err) {
      counted.appMemMb = 'unreadable: ' + err.message;
    }
    const files = {};
    try {
      const home = app.getPath('userData');
      for (const f of fs.readdirSync(home)) if (/\.(sqlite|db)(-wal|-shm)?$|^store\.json$/.test(f)) files[f] = fs.statSync(path.join(home, f)).size;
    } catch (err) {
      files.unreadable = err.message;
    }
    counted.files = files;
  };
  if (CMD) setInterval(windowCmd, 2000).unref();

  // ─── Output ───
  const write = () => {
    if (app.isReady()) {
      idle();
      machine();
    }
    const body = JSON.stringify({ ...counted, at: Date.now() });
    try {
      fs.mkdirSync(path.dirname(OUT), { recursive: true });
      fs.writeFileSync(OUT + '.tmp', body);
      fs.renameSync(OUT + '.tmp', OUT);
    } catch (err) {
      console.error('[app-count] not written:', err.message);
    }
  };
  setInterval(write, 5000).unref();
  process.on('exit', write);
  console.log('[app-count] counting into ' + OUT);
}
