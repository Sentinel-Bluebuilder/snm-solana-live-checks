// ─── After a node was read ───
// Figures from the records are read again as soon as a node's status arrives, so a figure from the
// record and the same figure from the live status change together on every screen.

const SETTLE_MS = 1_000;

/** Calls `run` at most once a second while status updates (of one node, or of any) arrive. Returns the way to stop. */
export function onNodeRead(run: () => void, nodeId?: string): () => void {
  let timer: number | undefined;
  const off = window.api.nodes.onLiveStatus((u) => {
    if (u.wallet !== useApp.getState().wallet?.address) return;
    if (nodeId && u.nodeId !== nodeId) return;
    // Not started again by the next message: with many nodes there is always a next one.
    timer ??= window.setTimeout(() => {
      timer = undefined;
      run();
    }, SETTLE_MS);
  });
  return () => {
    window.clearTimeout(timer);
    off();
  };
}
import { useApp } from '../store/app';

