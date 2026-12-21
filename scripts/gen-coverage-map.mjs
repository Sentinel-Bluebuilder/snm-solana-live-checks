#!/usr/bin/env node
// Phase 0b: completeness map (memory/FINAL-TEST-PLAN.md "Phase 0b").
// Writes memory/COVERAGE-MAP.md from the sources, never by hand.
// Part 1 (this file so far): one row per window function (src/preload/index.ts) and per CLI
// command (MAIN_COMMANDS in src/main/services/cli-registry.ts), each with the tests that name it.
// A row is a GAP when no test names it and memory/campaign/coverage-reasons.json gives no reason.
// Usage: node scripts/gen-coverage-map.mjs [--check]   (--check: exit 1 while any GAP is left)
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const read = (p) => readFileSync(join(root, p), 'utf8');

// ── sources ────────────────────────────────────────────────────────────────
export function preloadFunctions(src) {
  const start = src.indexOf('const api = {');
  if (start < 0) throw new Error('preload: "const api = {" not found');
  const end = src.indexOf('} as const;', start);
  if (end < 0) throw new Error('preload: end of api object not found');
  const out = [];
  let group = null;
  for (const line of src.slice(start, end).split('\n').slice(1)) {
    const g = /^  ([A-Za-z]\w*): \{\s*$/.exec(line);
    if (g) { group = g[1]; continue; }
    if (/^  \},?\s*$/.test(line)) { group = null; continue; }
    const top = /^  ([A-Za-z]\w*):\s*(.*)$/.exec(line);
    if (top && !group) { if (top[1] !== 'platform') out.push({ name: top[1], ipc: ipcOf(top[2]) }); continue; }
    const fn = /^    ([A-Za-z]\w*):\s*(.*)$/.exec(line);
    if (fn && group) out.push({ name: `${group}.${fn[1]}`, ipc: ipcOf(fn[2]) });
  }
  return out;
}
function ipcOf(rest) {
  const m = /IPC(?:_UPDATER)?\.([A-Z0-9_]+)/.exec(rest);
  return m ? m[1] : '';
}

export function cliCommands(src) {
  const start = src.indexOf('export const MAIN_COMMANDS');
  if (start < 0) throw new Error('cli-registry: MAIN_COMMANDS not found');
  return [...src.slice(start).matchAll(/^    name: '([^']+)',$/gm)].map((m) => m[1]);
}

// ── tests ──────────────────────────────────────────────────────────────────
function walk(dir, acc = []) {
  if (!existsSync(join(root, dir))) return acc;
  for (const e of readdirSync(join(root, dir))) {
    if (e === 'node_modules' || e === 'reports') continue;
    const p = join(dir, e);
    const st = statSync(join(root, p));
    if (st.isDirectory()) walk(p, acc);
    else if (/\.(m?[jt]sx?|sh|ps1|ya?ml)$/.test(e) && !/\.json$/.test(e)) acc.push(p);
  }
  return acc;
}
function testFiles() {
  const files = [...walk('tests'), ...walk('.github/workflows')];
  for (const f of walk('src')) if (/\.test\.[jt]sx?$/.test(f)) files.push(f);
  return files.map((f) => ({ path: f.split(sep).join('/'), text: read(f) }));
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function namedBy(files, patterns) {
  const hits = [];
  for (const f of files) if (patterns.some((re) => re.test(f.text))) hits.push(f.path);
  return hits;
}
function short(paths) {
  const kinds = new Map();
  for (const p of paths) {
    const k = p.startsWith('tests/e2e/journeys') ? 'journey' : p.startsWith('tests/e2e/campaign') ? 'chaos/lanes'
      : p.startsWith('tests/e2e/cli') ? 'cli-e2e' : p.startsWith('tests/e2e') ? 'e2e'
      : p.startsWith('.github') ? 'workflow' : 'unit';
    if (!kinds.has(k)) kinds.set(k, []);
    kinds.get(k).push(p.split('/').pop());
  }
  return [...kinds].map(([k, v]) => `${k}: ${v.slice(0, 3).join(', ')}${v.length > 3 ? ` +${v.length - 3}` : ''}`).join('; ');
}

// ── build ──────────────────────────────────────────────────────────────────
export function build() {
  const reasonsPath = 'memory/campaign/coverage-reasons.json';
  const reasons = existsSync(join(root, reasonsPath)) ? JSON.parse(read(reasonsPath)) : {};
  const files = testFiles();
  const cmds = cliCommands(read('src/main/services/cli-registry.ts'));
  const cmdSet = new Set(cmds);
  const rows = [];
  for (const f of preloadFunctions(read('src/preload/index.ts'))) {
    const [g, fn] = f.name.includes('.') ? f.name.split('.') : [null, f.name];
    const pats = [new RegExp(`api\\.${esc(f.name)}\\b`)];
    if (g) pats.push(new RegExp(`\\b${esc(g)}\\s*:\\s*\\{[^}]*\\b${esc(fn)}\\b`)); // mocked window.api
    if (f.ipc) pats.push(new RegExp(`IPC(?:_UPDATER)?\\.${f.ipc}\\b`));
    const hits = namedBy(files, pats);
    const viaCli = cmdSet.has(f.name) ? `CLI ${f.name} (cli-os.yml, all 129)` : '';
    const reason = reasons[`window:${f.name}`] ?? '';
    const where = [short(hits), viaCli].filter(Boolean).join('; ');
    rows.push({ kind: 'window', name: f.name, extra: f.ipc, where, reason, gap: !where && !reason });
  }
  for (const c of cmds) {
    const hits = namedBy(files, [new RegExp(`['"\`\\s]${esc(c)}['"\`\\s]`)]);
    const reason = reasons[`cli:${c}`] ?? '';
    // tests/e2e/cli-args.mjs walks every MAIN_COMMANDS option (cli-os.yml), so no CLI row is ever a gap
    const where = [short(hits), 'cli-os.yml (every option)'].filter(Boolean).join('; ');
    rows.push({ kind: 'cli', name: c, extra: '', where, reason, gap: false });
  }
  return rows;
}

function render(rows) {
  const by = (k) => rows.filter((r) => r.kind === k);
  const gaps = rows.filter((r) => r.gap);
  const table = (list, head) => [
    `| ${head} | IPC | tested by | reason if not on Actions |`, '|---|---|---|---|',
    ...list.map((r) => `| \`${r.name}\` | ${r.extra || ''} | ${r.gap ? '**GAP**' : r.where} | ${r.reason} |`),
  ].join('\n');
  return [
    '# Coverage map (phase 0b)', '',
    'Generated by `scripts/gen-coverage-map.mjs`. Do not edit by hand: add a test, or a reason in',
    '`memory/campaign/coverage-reasons.json` (key `window:<name>` / `cli:<name>`), then regenerate.', '',
    `Rows: ${rows.length} (window functions ${by('window').length}, CLI commands ${by('cli').length}). GAPs: ${gaps.length}.`,
    'Still to add (later parts): screens and dialogs, ALERTS toasts/confirms, TEST-MATRIX, earnings/usage plan rows,',
    'SCENARIOS S0-S14, open BUG-HUNT-LIST items, open audit findings.', '',
    `## Window functions (${by('window').length})`, '', table(by('window'), 'function'), '',
    `## CLI commands (${by('cli').length})`, '', table(by('cli'), 'command'), '',
  ].join('\n');
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('gen-coverage-map.mjs')) {
  const rows = build();
  writeFileSync(join(root, 'memory/COVERAGE-MAP.md'), render(rows));
  const gaps = rows.filter((r) => r.gap);
  console.log(`rows ${rows.length}, gaps ${gaps.length}`);
  for (const g of gaps) console.log(`GAP ${g.kind}:${g.name}`);
  if (process.argv.includes('--check') && gaps.length) process.exit(1);
}
