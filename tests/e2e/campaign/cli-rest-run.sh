#!/usr/bin/env bash
# Campaign 5b part 2b: every CLI command cli-e2e.mjs does not reach (tests/e2e/cli-rest.mjs), on a CI runner, in the
# order its usage gives, app restarts included. The bond and forget phases wait for a bond to unlock: left out (owner
# rule 12-21, unlocks never delay the campaign). A failed phase is recorded and the next one still runs.
# Needs (from lanes.yml): app-start.sh / app-restart.sh / app-stop.sh in $RUNNER_TEMP, the lane key, SSH to this runner.
#   bash tests/e2e/campaign/cli-rest-run.sh <keyfile> <ssh-user> <ssh-key> <public-ip>
set -u
KEY=$1 SSH_USER=$2 SSH_KEY=$3 PUBLIC=$4
SSH="--ssh-host 127.0.0.1 --ssh-user $SSH_USER --ssh-key $SSH_KEY --ssh-port 22 --public-host $PUBLIC --skip-port-check"
# The relay needs a second public machine: relay-e2e.mjs proves those commands, not this runner.
# A runner has no UPnP router and takes no inbound traffic: these must refuse clearly (checked in the network phase).
RELAY=relay.status,relay.checkServer,relay.setup,relay.recheck,relay.repair,relay.useFor,relay.remove
failed=()
run() { # name, command...
  local name=$1; shift
  echo "━━━━ $name"
  if ! "$@"; then failed+=("$name"); fi
}
wait_app() { node tests/e2e/campaign/wait-cli.mjs --max 240; }

# A Windows runner has no Linux Docker (its engine runs Windows containers): the kept node goes to the WSL2 server
# (SSH to 127.0.0.1) and cli-rest.mjs runs with --kept remote (local Docker commands must refuse clearly there).
if [ "${LANE_OS:-linux}" = windows ]; then
  SSH="$SSH --kept remote"
  run 'cli-e2e --keep (server node with paid history, no Linux Docker here)' env TEST_KEYFILE="$KEY" HELIUS_RPC_URL="$DEVNET_RPC_URL" \
    node tests/e2e/cli-e2e.mjs --target remote --ssh-host 127.0.0.1 --ssh-user "$SSH_USER" --ssh-key "$SSH_KEY" --ssh-port 22 \
    --keep --no-hns --public-host "$PUBLIC" --skip-port-check
else
  run 'cli-e2e --keep (local node with paid history)' env TEST_KEYFILE="$KEY" HELIUS_RPC_URL="$DEVNET_RPC_URL" \
    node tests/e2e/cli-e2e.mjs --target local --keep --no-hns --public-host "$PUBLIC" --skip-port-check
fi
for p in read network more protocols sessions remote; do run "cli-rest $p" node tests/e2e/cli-rest.mjs --phase "$p" $SSH; done
run 'restart the app' bash "$RUNNER_TEMP/app-restart.sh"; wait_app
run 'cli-rest reconnect' node tests/e2e/cli-rest.mjs --phase reconnect $SSH
if [ "${LANE_OS:-linux}" = windows ]; then
  # TEST-LIST A14: a log-off (WM_QUERYENDSESSION) with server nodes running and "stop nodes on quit" on; the app exits.
  run 'cli-rest sessionend (A14 log-off, nodes running)' node tests/e2e/cli-rest.mjs --phase sessionend $SSH
  run 'start the app after the log-off' bash "$RUNNER_TEMP/app-start.sh"; wait_app
  run 'cli-rest sessionback' node tests/e2e/cli-rest.mjs --phase sessionback $SSH
fi
run 'stop the app' bash "$RUNNER_TEMP/app-stop.sh"
run 'cli-rest lose (app stopped)' node tests/e2e/cli-rest.mjs --phase lose $SSH
run 'start the app' bash "$RUNNER_TEMP/app-start.sh"; wait_app
for p in adopt docker client remove; do run "cli-rest $p" node tests/e2e/cli-rest.mjs --phase "$p" $SSH; done
run 'cli-rest coverage' node tests/e2e/cli-rest.mjs --phase coverage $SSH --not-here "$RELAY" --refusal-ok network.openPorts,network.closePorts,network.checkServer,nodes.retryRemoval \
  --time-gated nodes.withdrawBond,nodes.forgetServer

echo "━━━━ cli-rest run: ${#failed[@]} step(s) failed${failed:+: ${failed[*]}}"
[ ${#failed[@]} -eq 0 ]
