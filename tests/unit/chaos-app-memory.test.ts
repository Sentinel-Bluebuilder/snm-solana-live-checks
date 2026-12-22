// Chaos lane memory column (A11 lane 16, run 50974615972, Windows rc10): every round printed cmd.exe's "The system
// cannot find the path specified." and the lane reported no memory. appRss() ran `ps ... --ppid ... 2>/dev/null`
// through the shell: cmd.exe has no /dev/null and no ps, and app.pid there is a Git Bash pid, not a Windows one;
// BSD ps (macOS) has no --ppid either. On Linux it summed only xvfb-run's direct children, never Electron's helpers.
// Now one process table per OS (ps -A on Linux/macOS, Win32_Process on Windows) and the whole tree under the app.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs script, no types
import { appPidFor, parsePs, parseWin, treeRssMb } from '../e2e/campaign/app-memory.mjs';

describe('chaos lane app memory', () => {
  it('sums the whole tree under the app, grandchildren included, nothing else', () => {
    const rows = [
      { pid: 10, ppid: 1, kb: 1024 }, // xvfb-run
      { pid: 11, ppid: 10, kb: 2048 }, // electron main
      { pid: 12, ppid: 11, kb: 4096 }, // renderer (grandchild)
      { pid: 13, ppid: 12, kb: 1024 }, // great-grandchild
      { pid: 20, ppid: 1, kb: 999_999 }, // unrelated
    ];
    expect(treeRssMb(rows, 10)).toBe(8);
    expect(treeRssMb(rows, 11)).toBe(7);
    expect(treeRssMb(rows, 77)).toBeNull();
  });

  it('survives a pid cycle (Windows reuses parent ids)', () => {
    expect(treeRssMb([{ pid: 1, ppid: 2, kb: 1024 }, { pid: 2, ppid: 1, kb: 1024 }], 1)).toBe(2);
  });

  it('reads ps -A -o pid=,ppid=,rss= (Linux and macOS)', () => {
    expect(parsePs('  10     1  1024\n  11    10  2048\n\n')).toEqual([
      { pid: 10, ppid: 1, kb: 1024 },
      { pid: 11, ppid: 10, kb: 2048 },
    ]);
  });

  it('reads Win32_Process rows in bytes', () => {
    expect(parseWin('4120 900 104857600\r\n4130 4120 2097152\r\n')).toEqual([
      { pid: 4120, ppid: 900, kb: 102400 },
      { pid: 4130, ppid: 4120, kb: 2048 },
    ]);
  });

  it('takes the Windows pid on win32, the pid file elsewhere', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'chaos-mem-'));
    writeFileSync(path.join(dir, 'app.pid'), '1234\n');
    expect(appPidFor(path.join(dir, 'app.pid'), 'linux')).toBe(1234);
    expect(appPidFor(path.join(dir, 'app.pid'), 'win32')).toBeNull();
    writeFileSync(path.join(dir, 'app.winpid'), '5678\n');
    expect(appPidFor(path.join(dir, 'app.pid'), 'win32')).toBe(5678);
  });
});
