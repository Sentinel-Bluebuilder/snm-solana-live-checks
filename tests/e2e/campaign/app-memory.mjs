// Resident memory of the lane app: the app process and every process under it (Electron's GPU, renderer and
// utility helpers are grandchildren of xvfb-run on Linux, children of electron.exe on Windows). One process table
// per call, no shell: `ps -A` on Linux and macOS (BSD ps has no --ppid), Win32_Process on Windows, where the lane's
// app.pid is a Git Bash pid and the Windows one sits next to it in app.winpid.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const rowsOf = (text, toKb) =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter((r) => r.length === 3 && r.every(Number.isFinite))
    .map(([pid, ppid, n]) => ({ pid, ppid, kb: toKb(n) }));

/** `ps -A -o pid=,ppid=,rss=` (rss in KiB). */
export const parsePs = (text) => rowsOf(text, (n) => n);
/** "ProcessId ParentProcessId WorkingSetSize" lines (bytes). */
export const parseWin = (text) => rowsOf(text, (n) => Math.round(n / 1024));

/** MiB of `root` and all its descendants, or null when `root` is not in the table. */
export function treeRssMb(rows, root) {
  if (!rows.some((r) => r.pid === root)) return null;
  const kids = new Map();
  for (const r of rows) {
    if (r.pid === r.ppid) continue;
    if (!kids.has(r.ppid)) kids.set(r.ppid, []);
    kids.get(r.ppid).push(r);
  }
  const kb = new Map(rows.map((r) => [r.pid, r.kb]));
  const seen = new Set([root]);
  let total = 0;
  for (const queue = [root]; queue.length; ) {
    const pid = queue.shift();
    total += kb.get(pid) ?? 0;
    for (const c of kids.get(pid) ?? []) if (!seen.has(c.pid)) seen.add(c.pid), queue.push(c.pid);
  }
  return Math.round(total / 1024);
}

/** The app's OS pid: app.winpid beside the pid file on Windows, the pid file elsewhere. null when not written yet. */
export function appPidFor(pidFile, platform = process.platform) {
  const file = platform === 'win32' ? path.join(path.dirname(pidFile), 'app.winpid') : pidFile;
  if (!existsSync(file)) return null;
  const pid = Number(readFileSync(file, 'utf8').trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** MiB of the lane app's process tree, null when the app is not running. Throws when the table cannot be read. */
export function appRssMb(pidFile) {
  const pid = appPidFor(pidFile);
  if (pid === null) return null;
  const rows =
    process.platform === 'win32'
      ? parseWin(
          execFileSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              'Get-CimInstance Win32_Process | ForEach-Object { "{0} {1} {2}" -f $_.ProcessId, $_.ParentProcessId, $_.WorkingSetSize }',
            ],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 },
          ),
        )
      : parsePs(execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }));
  return treeRssMb(rows, pid);
}
