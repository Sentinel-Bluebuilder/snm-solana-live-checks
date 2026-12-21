#!/usr/bin/env node
// After cli-args.mjs on Actions: removes any recovery phrase from its result file (the artifact is public, even a
// throwaway wallet's phrase stays on the runner), then writes the pass count and failures to the job summary.
import fs from 'node:fs';

const f = 'tests/e2e/cli-args-result.json';
if (!fs.existsSync(f)) {
  console.log('no result file');
  process.exit(0);
}
// 12 to 24 short lowercase words in a row, any case or spacing (the tests also send upper case and extra spaces).
const PHRASE = /\b(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}\b/gi;
const text = fs.readFileSync(f, 'utf8');
const clean = text.replace(PHRASE, '<phrase removed>');
fs.writeFileSync(f, clean);
const removed = (text.match(PHRASE) ?? []).length;
const r = JSON.parse(clean);
const bad = r.filter((x) => !x.pass);
const s = `### CLI options on ${process.env.RUNNER_OS ?? process.platform}\n${r.length - bad.length} of ${r.length} checks pass (${removed} phrase(s) removed from the artifact)\n${bad
  .slice(0, 40)
  .map((b) => `- FAIL [${b.kind}] ${b.line.slice(0, 120)}: ${String(b.reply).slice(0, 160)}`)
  .join('\n')}\n`;
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, s);
console.log(s);
