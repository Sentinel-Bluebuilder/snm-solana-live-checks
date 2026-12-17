// ─── NM032: ask the running app to test SSH to each fixture host (no deploy, no chain) ───
// Usage: node ssh-probe.mjs --fixture C:\nm032\fixture.json
// Prints host, elapsed ms and the app's verdict; never prints a password.
import { readFileSync } from 'node:fs';
import { connectCli } from './nm032-cli.mjs';

const i = process.argv.indexOf('--fixture');
const fixture = JSON.parse(readFileSync(process.argv[i + 1], 'utf8'));
const cli = await connectCli();
for (const [k, c] of Object.entries(fixture.hosts)) {
  const auth = c.keyFile ? `--key-file ${c.keyFile}` : `--password ${c.password}`;
  const t0 = Date.now();
  const r = await cli.run(`ssh.test --host ${c.host} --username ${c.user || 'root'} ${auth}`, 90_000);
  const text = (r.ok ? r.text : r.error) || '';
  console.log(`${k} ${c.host} ok=${r.ok} ms=${Date.now() - t0} :: ${text.replaceAll(c.password || '\u0000', '***').slice(0, 220)}`);
}
cli.close();
