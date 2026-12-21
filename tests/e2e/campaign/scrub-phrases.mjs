#!/usr/bin/env node
// Copies stdin to stdout with every recovery phrase (12 to 24 short words in a row) replaced: logs of the public test
// copy are public, and no phrase leaves the runner, even a throwaway wallet's.
//   some-command | node tests/e2e/campaign/scrub-phrases.mjs
const PHRASE = /\b(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}\b/gi;
let text = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (text += c));
process.stdin.on('end', () => process.stdout.write(text.replace(PHRASE, '<phrase removed>')));
