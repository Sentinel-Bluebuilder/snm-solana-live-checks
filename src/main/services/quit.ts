import { log } from './logger';
import { listNodes, stopNode } from './node-manager';
import { getSettings } from './settings';

/** Quitting never waits longer than this, whatever Docker or a server does. */
const STOP_MAX_MS = 45_000;

/**
 * "Stop nodes when the app quits": stops the running nodes, at the same time, however the app is closed.
 * Returns when they are stopped or the time is up; a failure is logged and never keeps the app open.
 */
export async function stopNodesForQuit(maxMs = STOP_MAX_MS): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<'late'>((r) => {
    timer = setTimeout(() => r('late'), maxMs);
  });
  const work = (async () => {
    if (!(await getSettings()).stopNodesOnQuit) return;
    const running = (await listNodes()).filter((n) => (n.status === 'online' || n.status === 'loading') && !n.removalStage);
    log.info('stopping nodes before quitting', { nodes: running.length });
    await Promise.all(running.map((n) => stopNode(n.id, { anyway: true }).catch((err: unknown) => log.warn('quit: node not stopped', { nodeId: n.id, err: (err as Error).message }))));
  })().catch((err: unknown) => log.warn('quit: nodes not stopped', { err: (err as Error).message }));
  if ((await Promise.race([work, limit])) === 'late') log.warn('quit: gave up waiting for nodes to stop', { seconds: maxMs / 1000 });
  clearTimeout(timer);
}
