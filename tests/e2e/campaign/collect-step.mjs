// ─── Test campaign: the next command for a node a lane left behind (plan B3 part 2) ───
// collect-lane-nodes.mjs runs on a NEW runner with the lane's restored app profile. The lane's server was its own
// runner, gone for good: a remote node is marked "server gone" (nodes.forgetServer) before any other step, or each
// step waits for a Reconnect that never comes. Chain calls then run in this runner's Docker (the prebuilt image).

/** @param {{ target?: string, removalStage?: string, serverGone?: boolean, pendingHostCleanup?: unknown }} n */
export function collectStep(n) {
  if (!n.removalStage) return 'nodes.remove';
  if (n.target === 'remote' && !n.serverGone) return 'nodes.forgetServer';
  // Funds are back and only the server's cleanup is left: forgetting the server again ends the record.
  if (n.target === 'remote' && n.removalStage === 'sweep' && n.pendingHostCleanup) return 'nodes.forgetServer';
  if (n.removalStage === 'unbonding' || n.removalStage === 'withdraw-bond') return 'nodes.withdrawBond';
  return 'nodes.retryRemoval';
}

/** The app drops a node's record only once its key is swept empty: an empty list is the only "done". */
export function collectDone(list) {
  return Array.isArray(list) && list.length === 0;
}

/**
 * The restored profile may list only the lane's own RPC (a counting or fault proxy on the lane runner, gone with it):
 * collect talks to the real devnet server only. No server given: refuse, never keep the dead proxy.
 * @param {string | undefined} url DEVNET_RPC_URL
 */
export function collectRpcSettings(url) {
  if (!url) throw new Error('collect needs DEVNET_RPC_URL: the lane profile may point at its dead proxy');
  return { rpcUrls: [url] };
}
