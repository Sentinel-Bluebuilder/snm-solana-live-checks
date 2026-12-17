#!/usr/bin/env node
// ─── Live check: ssh2 loads and connects inside the PACKAGED Linux app (live-checks.yml, job packaged-ssh2) ───
//
//   node tests/e2e/ci-ssh2-packaged.mjs <packaged-binary> --ssh-user U --ssh-key PATH
//
// Starts the packaged app under the caller's display (xvfb-run), with its CLI server on and a fresh profile
// ($XDG_CONFIG_HOME), and has it log in to this machine over SSH with `ssh.test`. That runs ssh2 from app.asar in the
// app's own main process: the fuses forbid running the binary as plain Node.js, so this is the way to load it there.
// Nothing touches a wallet or the chain.
import { spawn } from 'node:child_process';
import { AppCli, sleep, waitEndpoint } from './ci-lib.mjs';

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const exe = argv[0];
const user = opt('ssh-user');
const key = opt('ssh-key');
if (!exe || !user || !key) {
  console.error('usage: ci-ssh2-packaged.mjs <packaged-binary> --ssh-user U --ssh-key PATH');
  process.exit(2);
}

const env = { ...process.env, SNM_AUTO_START_CLI: '1', SNM_AUTO_START_CLI_TOKEN: 'i-understand-this-opens-a-local-control-channel' };
delete env.ELECTRON_RUN_AS_NODE;
// --no-sandbox: the runner has no setuid chrome-sandbox helper in the unpacked folder.
const app = spawn(exe, ['--no-sandbox'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
app.stdout.on('data', (d) => { log += d; });
app.stderr.on('data', (d) => { log += d; });
app.on('error', (err) => { log += `\nspawn: ${err.message}`; });

let failed = false;
try {
  const cli = new AppCli(await waitEndpoint());
  await cli.connect();
  const r = await cli.call(`ssh.test --host 127.0.0.1 --port 22 --username ${user} --key-file "${key}"`, 120_000);
  console.log(`ssh.test: ok=${r.ok} · ${r.message}${r.osInfo ? ` · ${r.osInfo}` : ''}`);
  if (!r.ok) throw new Error(`ssh.test failed: ${r.message}`);
  if (/ssh2|Cannot find module|asar/i.test(r.message)) throw new Error(`ssh2 did not load: ${r.message}`);
  cli.close();
  console.log('PASS  ssh2 loads and logs in from the packaged app');
} catch (err) {
  failed = true;
  console.error(`FAIL  ${err.message}`);
} finally {
  app.kill('SIGTERM');
  for (let i = 0; i < 20 && app.exitCode === null && app.signalCode === null; i++) await sleep(500);
  if (app.exitCode === null && app.signalCode === null) app.kill('SIGKILL');
  if (failed || /Cannot find module 'ssh2'|Error: .*\.node/.test(log)) {
    console.log('── app output (last 4000 chars) ──');
    console.log(log.slice(-4000));
  }
  if (/Cannot find module 'ssh2'/.test(log)) failed = true;
}
process.exit(failed ? 1 : 0);
