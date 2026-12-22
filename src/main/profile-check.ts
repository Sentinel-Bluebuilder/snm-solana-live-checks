import fs from 'node:fs';
import path from 'node:path';

// ─── Data folder write check ───
// A data folder this user cannot write (copied from another user, restored read-only, a read-only disk) made the
// single-instance lock fail, and the app then exited as if another copy were open: nothing on screen at all (chaos
// round readOnlyProfile, run 50955600810). Checked first, so the person is told why and what to do.

type WriteFs = Pick<typeof fs, 'mkdirSync' | 'writeFileSync' | 'rmSync'>;

const DENIED = new Set(['EACCES', 'EROFS']);

export function profileWriteMessage(dir: string): string {
  return `Sentinel Node Manager cannot write to its data folder ${dir}. Give this user write access to the folder `
    + '(it may have been copied from another user, or be on a read-only disk), then open the app again. '
    + 'Your nodes, wallet and settings in it are unchanged.';
}

/** The message to show when `dir` cannot be written by this user; null when it can (or the cause is something else). */
export function profileWriteProblem(dir: string, platform: NodeJS.Platform = process.platform, fsx: WriteFs = fs): string | null {
  const probe = path.join(dir, `.write-check-${process.pid}`);
  try {
    fsx.mkdirSync(dir, { recursive: true });
    fsx.writeFileSync(probe, '');
    fsx.rmSync(probe, { force: true });
    return null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    // EPERM on Windows is often a scanner holding the new file for a moment: not proof the folder is closed.
    if (DENIED.has(code) || (code === 'EPERM' && platform !== 'win32')) return profileWriteMessage(dir);
    console.warn(`data folder write check: ${String(err)}`);
    return null;
  }
}
