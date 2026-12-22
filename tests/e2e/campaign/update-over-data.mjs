// ─── Campaign phase 3: update over real data (install-update.yml) ───
// seed:   run the OLD released app (v0.3.3 / v0.3.2), make a wallet and change a setting through its CLI server,
//         write what it holds to --state.
// verify: run the NEW app installed over it; the wallet, settings, nodes and saved logins are the same, and setting
//         an app password works: that re-seals every saved secret, so it fails if an old key no longer opens.
// The wallet is a throwaway made here and never funded: nothing reaches the chain, no secret needed.
//
//   node tests/e2e/campaign/update-over-data.mjs --phase seed|verify --app <exe> --state <file.json> [--log <file>]
//        [--app-arg <arg>]... (passed to the app, e.g. --no-sandbox for an AppImage)
//        [--expect-version <v>] (verify: the running app must report this version, so the update really landed)
//        [--user-data <dir>] (C9: run the app with --user-data-dir=<dir>, e.g. a profile path with spaces and non-ASCII)
//        [--import-key-dir <dir>] (C9, verify: at the end log out, write a throwaway key file into <dir> and import it)
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppCli, sleep } from '../ci-lib.mjs';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || i + 1 >= process.argv.length) {
    if (fallback !== undefined) return fallback;
    throw new Error(`missing --${name}`);
  }
  return process.argv[i + 1];
};
const phase = arg('phase');
const exe = arg('app');
const stateFile = arg('state');
const logFile = arg('log', path.join(os.tmpdir(), `update-over-data-${phase}.log`));
const expectVersion = arg('expect-version', '');
const userDataDir = arg('user-data', '');
const importKeyDir = arg('import-key-dir', '');
const appArgs = [
  ...process.argv.flatMap((a, i) => (a === '--app-arg' && i + 1 < process.argv.length ? [process.argv[i + 1]] : [])),
  ...(userDataDir ? [`--user-data-dir=${userDataDir}`] : []),
];
if (phase !== 'seed' && phase !== 'verify') throw new Error(`--phase is seed or verify, not ${phase}`);

const PASSWORD = 'update-check-pw-1';
/** A setting both versions have, changed away from its default so a reset to defaults shows. */
const SETTING = { minimizeToTrayOnClose: true };

/** userData of the packaged app: the package name under the per-OS config folder. */
function userData() {
  if (userDataDir) return userDataDir;
  const base =
    process.platform === 'win32'
      ? process.env.APPDATA
      : process.platform === 'darwin'
        ? path.join(os.homedir(), 'Library', 'Application Support')
        : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'sentinel-node-manager-solana');
}

/** A throwaway solana-keygen style key (64 bytes: seed then public key) and its base58 address. Never funded. */
function throwawayKey() {
  const jwk = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  const seed = Buffer.from(jwk.d, 'base64url');
  const pub = Buffer.from(jwk.x, 'base64url');
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = BigInt('0x' + pub.toString('hex'));
  let address = '';
  while (n > 0n) {
    address = ALPHABET[Number(n % 58n)] + address;
    n /= 58n;
  }
  for (const b of pub) {
    if (b !== 0) break;
    address = '1' + address;
  }
  return { bytes: [...seed, ...pub], address };
}

const failures = [];
const check = (ok, what, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures.push(what);
};

async function startApp() {
  const endpointFile = path.join(userData(), 'cli-endpoint.json');
  await fsp.rm(endpointFile, { force: true });
  const out = fs.openSync(logFile, 'a');
  const child = spawn(exe, appArgs, {
    env: {
      ...process.env,
      SNM_AUTO_START_CLI: '1',
      SNM_AUTO_START_CLI_TOKEN: 'i-understand-this-opens-a-local-control-channel',
    },
    stdio: ['ignore', out, out],
  });
  child.on('exit', (code, signal) => console.log(`app exited (${code ?? signal})`));
  const deadline = Date.now() + 120_000;
  let last = 'not written yet';
  while (Date.now() < deadline) {
    try {
      return { child, endpoint: JSON.parse(await fsp.readFile(endpointFile, 'utf8')).endpoint };
    } catch (err) {
      if (err.code !== 'ENOENT') last = err.message;
    }
    if (child.exitCode !== null) throw new Error(`the app quit before its CLI server opened (log ${logFile})`);
    await sleep(1_000);
  }
  throw new Error(`no CLI endpoint in ${endpointFile} after 120 s (${last}; log ${logFile})`);
}

async function connect(endpoint, password) {
  const cli = new AppCli(endpoint);
  await cli.connect(password);
  return cli;
}

/** What the update must keep, in a form that compares across versions (no balances, no timestamps). */
async function snapshot(cli) {
  const wallet = await cli.call('wallet.get');
  const settings = await cli.call('settings.get');
  const nodes = (await cli.call('nodes.list')) ?? [];
  const logins = (await cli.call('logins.list')) ?? [];
  return {
    address: wallet?.address ?? null,
    hasMnemonic: wallet?.hasMnemonic ?? null,
    settings: Object.fromEntries(Object.keys(SETTING).map((k) => [k, settings?.[k]])),
    nodes: nodes.map((n) => n.id ?? n.name).sort(),
    logins: logins.map((l) => `${l.username ?? l.user}@${l.host}:${l.port}`).sort(),
  };
}

/** The version of the app answering the CLI. `updater.status` has no version field; `verify.status` reports
 *  app.getVersion() as `app.version` with no network read. Releases older than the GitHub check lack the command. */
async function runningVersion(cli) {
  try {
    return (await cli.call('verify.status'))?.app?.version ?? null;
  } catch (err) {
    console.log(`verify.status not answered (older app?): ${err.message}`);
    return null;
  }
}

function stopApp(child) {
  if (child.exitCode !== null) return;
  // The app may hide to the tray on close; the test is over with it, so end the process tree.
  if (process.platform === 'win32') spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' });
  else child.kill('SIGKILL');
}

const { child, endpoint } = await startApp();
let cli;
try {
  cli = await connect(endpoint);
  if (phase === 'seed') {
    const made = await cli.call('wallet.create');
    check(typeof made?.address === 'string' || typeof made?.mnemonic === 'string', 'old app made a wallet');
    await cli.call(`settings.set --json '${JSON.stringify(SETTING)}'`);
    const snap = await snapshot(cli);
    check(!!snap.address, 'old app shows the wallet address', String(snap.address));
    check(snap.settings.minimizeToTrayOnClose === true, 'old app kept the changed setting');
    // Windows keeps the safeStorage key in "Local State", which Electron writes ~10 s after the first start; v0.3.3
    // and older do not wait for it (os-key.ts came later), so a kill before then loses the key. A real session lasts
    // longer than that: stop the old app only once the key is on disk.
    if (process.platform === 'win32') {
      const ls = path.join(userData(), 'Local State');
      const until = Date.now() + 90_000;
      let saved = false;
      while (!saved && Date.now() < until) {
        saved = !!(await fsp.readFile(ls, 'utf8').then((t) => JSON.parse(t).os_crypt?.encrypted_key, () => null));
        if (!saved) await sleep(1_000);
      }
      check(saved, 'old app saved its encryption key (Local State)');
    }
    await fsp.writeFile(stateFile, JSON.stringify({ version: await runningVersion(cli), ...snap }, null, 2));
    console.log(`seeded: ${JSON.stringify(snap)}`);
  } else {
    const before = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
    const after = await snapshot(cli);
    if (expectVersion) {
      const now = await runningVersion(cli);
      check(now === expectVersion, 'the new version is the one running', `${before.version} -> ${now}`);
    }
    check(after.address === before.address, 'wallet address kept', `${before.address} -> ${after.address}`);
    check(after.hasMnemonic === before.hasMnemonic, 'wallet recovery phrase kept', `${before.hasMnemonic} -> ${after.hasMnemonic}`);
    check(JSON.stringify(after.settings) === JSON.stringify(before.settings), 'settings kept', JSON.stringify(after.settings));
    check(JSON.stringify(after.nodes) === JSON.stringify(before.nodes), 'nodes kept', after.nodes.join(',') || 'none');
    check(JSON.stringify(after.logins) === JSON.stringify(before.logins), 'saved logins kept', after.logins.join(',') || 'none');
    // Setting a password re-seals every saved secret: an old key the new app cannot open fails here.
    const set = await cli.run(`security.setPassword --password "${PASSWORD}"`);
    check(set.ok, 'app password set over the old data (every secret re-sealed)', set.ok ? '' : set.error);
    cli.close();
    cli = await connect(endpoint, PASSWORD);
    const lock = await cli.run('security.lock');
    check(lock.ok, 'app locks', lock.ok ? '' : lock.error);
    cli.close();
    cli = await connect(endpoint, PASSWORD);
    const unlock = await cli.run(`security.unlock --password "${PASSWORD}"`);
    check(unlock.ok, 'app unlocks with the password', unlock.ok ? '' : unlock.error);
    const again = await snapshot(cli);
    check(again.address === before.address, 'wallet address after lock and unlock', String(again.address));
    const removed = await cli.run(`security.removePassword --password "${PASSWORD}"`);
    check(removed.ok, 'app password removed again (re-seals back)', removed.ok ? '' : removed.error);
    if (importKeyDir) {
      // C9: a key file whose folder and name have spaces and non-ASCII letters, as a person's profile path would.
      const key = throwawayKey();
      const file = path.join(importKeyDir, 'clé ключ 鍵 wallet.json');
      await fsp.mkdir(importKeyDir, { recursive: true });
      await fsp.writeFile(file, JSON.stringify(key.bytes));
      const out = await cli.run('wallet.logout');
      check(out.ok, 'wallet logged out', out.ok ? '' : out.error);
      const imp = await cli.run(`wallet.importKey --file "${file}"`);
      check(imp.ok, 'key file imported from a non-ASCII path', imp.ok ? file : imp.error);
      const w = await cli.call('wallet.get');
      check(w?.address === key.address, 'imported wallet has the key file address', `${w?.address} vs ${key.address}`);
    }
    if (userDataDir) {
      // C9: the app wrote its own files under the given profile path, and its log reads back as UTF-8.
      // "Local State" holds the safeStorage key on Windows only (macOS keeps it in the keychain, Linux in the secret
      // service) and Chromium writes it lazily, so a killed Mac/Linux app may never have one: not a profile-path fault.
      const names = ['store.json', 'wallet.secret', 'cli-endpoint.json', ...(process.platform === 'win32' ? ['Local State'] : [])];
      for (const name of names) {
        check(fs.existsSync(path.join(userDataDir, name)), `${name} written under the profile path`);
      }
      const log = await fsp.readFile(path.join(userDataDir, 'logs', 'app.log'), 'utf8').catch((err) => `unreadable: ${err.message}`);
      check(!log.startsWith('unreadable') && log.length > 0, 'app.log written under the profile path', log.startsWith('unreadable') ? log : `${log.length} chars`);
      check(!log.includes('\uFFFD'), 'app.log has no broken characters (U+FFFD)');
    }
  }
} catch (err) {
  check(false, `${phase} ran to the end`, err.message);
} finally {
  cli?.close();
  stopApp(child);
}
await sleep(2_000);
console.log(failures.length ? `${phase}: ${failures.length} FAILED` : `${phase}: all passed`);
process.exit(failures.length ? 1 : 0);
