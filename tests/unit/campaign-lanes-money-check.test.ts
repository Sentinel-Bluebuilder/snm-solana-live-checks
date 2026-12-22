// 12-22 lanes 50973135646: the fund job refused short refs ('0681fdc') before its fund step wrote `since`, so no money
// moved, yet the money check ran with --since "" and failed on its usage line, making a no-spend run look like a
// money failure. `since` is the first line of the fund step: empty means this run moved nothing, so the check is
// skipped with a notice (the fund job is still red, and the sweep still runs).
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('lanes.yml money check when funding never started', () => {
  const yml = fs.readFileSync(path.resolve(__dirname, '../../.github/workflows/lanes.yml'), 'utf8');
  const at = yml.indexOf('name: Money check on chain (campaign + every lane)');
  const step = yml.slice(at, yml.indexOf('\n      - ', at));

  it('the fund step writes since before any transfer', () => {
    const fund = yml.slice(yml.indexOf('id: f'), yml.indexOf('fund.mjs'));
    expect(fund).toContain('echo "since=');
  });

  it('skips with a notice, not a usage error, when since is empty', () => {
    expect(at).toBeGreaterThan(0);
    expect(step).toContain('SINCE: ${{ needs.fund.outputs.since }}');
    const guard = step.indexOf('if [ -z "$SINCE" ]');
    expect(guard, 'empty-since guard').toBeGreaterThan(0);
    expect(guard).toBeLessThan(step.indexOf('money-check.mjs'));
    expect(step).toMatch(/::notice::[^\n]*no money moved[^\n]*\n\s*exit 0/);
    expect(step).toContain('--since "$SINCE"');
  });
});
