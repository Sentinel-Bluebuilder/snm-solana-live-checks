// ─── NM032: is the app's CLI server answering? Prints "ok" and exits 0, else exits 1 ───
// A plain connect + close (no hello), so it never takes the single-client lock.
import net from 'node:net';
import { PIPE } from './nm032-cli.mjs';

const sock = net.createConnection(PIPE);
const timer = setTimeout(() => {
  console.error('[pipe-check] timeout');
  process.exit(1);
}, 3000);
sock.once('connect', () => {
  clearTimeout(timer);
  console.log('ok');
  sock.destroy();
  process.exit(0);
});
sock.once('error', (err) => {
  clearTimeout(timer);
  console.error(`[pipe-check] ${err.code || err.message}`);
  process.exit(1);
});
