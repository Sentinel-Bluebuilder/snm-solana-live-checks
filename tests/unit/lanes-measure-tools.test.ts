// ─── A measure lane runs the driver of the tools commit with ALL of its own helpers (eff5 / eff5b lanes 2-3) ───
// lanes.yml copied only measure-lane.mjs over an older app commit (rc1), so the driver imported rc1's ci-lib.mjs, whose
// connect() sends no app password and ignores "auth-required". After the "locked" phase set the password, every
// login went out empty ("app password refused: empty or too long", 89 times in 2 h), the password never came off,
// the profile stayed locked and the node key could not be saved: ~0.05 SOL + 1 tDVPN per lane left in a lost wallet.
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

const root = path.resolve(__dirname, '../..');
const DRIVER = 'tests/e2e/campaign/measure-lane.mjs';

/** Repo paths of the driver's relative imports. */
function localImports(file: string): string[] {
  const src = fs.readFileSync(path.join(root, file), 'utf8');
  return [...src.matchAll(/^import [^'"]*from '(\.{1,2}\/[^']+)';/gm)].map((m) =>
    path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1])),
  );
}

it('the driver has local helpers (else this test checks nothing)', () => {
  expect(localImports(DRIVER)).toContain('tests/e2e/ci-lib.mjs');
});

it('lanes.yml fetches and copies every local helper of the measure driver from the tools commit', () => {
  const yml = fs.readFileSync(path.join(root, '.github/workflows/lanes.yml'), 'utf8');
  const sparse = yml.match(/path: \.measure-tools\n\s+sparse-checkout: \|\n((?:\s+\S.*\n)+?)\s+sparse-checkout-cone-mode/)?.[1] ?? '';
  const listed = sparse.split('\n').map((l) => l.trim()).filter(Boolean);
  for (const file of [DRIVER, ...localImports(DRIVER)]) {
    expect(listed, `${file} in the .measure-tools sparse checkout`).toContain(file);
    expect(yml, `${file} copied over the app commit's copy`).toContain(`cp .measure-tools/${file} ${file}`);
  }
});
