// 12-22 lanes 50977479856 (A11 lane 18, macOS): the H6 step "Log and data sizes" failed with
// "find: -printf: unknown primary or operator". BSD find and du on the Mac runner have no -printf and no -b, so the
// step can only use what GNU, BSD and Git-for-Windows tools all take.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('lanes.yml H6 step runs on every runner OS', () => {
  const yml = fs.readFileSync(path.resolve(__dirname, '../../.github/workflows/lanes.yml'), 'utf8');
  const at = yml.indexOf('- name: Log and data sizes (H6)');
  const step = yml.slice(at, yml.indexOf('\n      - name:', at + 10));

  it('uses no GNU-only find or du options', () => {
    expect(at).toBeGreaterThan(0);
    const code = step.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
    expect(code).not.toMatch(/-printf/);
    expect(code).not.toMatch(/du\s+-\w*b/);
    expect(code).toContain('-size +10500k');
  });
});
