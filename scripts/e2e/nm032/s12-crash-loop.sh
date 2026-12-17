#!/usr/bin/env bash
# ─── NM032 S12: real power cut mid-save, N rounds (runs on the laptop: ssh + az only) ───
#
# Box prerequisites (Lane B / one-time setup, record on the board):
#   - Windows box with OpenSSH server, key login for $WIN_USER, Node 22 on PATH
#   - auto-logon for $WIN_USER (so an interactive session exists after each power cut)
#   - app NOT in Startup; an interactive scheduled task "NM032App" (run only when user is
#     logged on) that starts the installed app, so the store is inspected BEFORE the app opens
#   - CLI server enabled in the app settings; scripts copied to C:\nm032\
#   - store holds $EXPECT nodes (S0 fixture) and $ADDR is one of their node PDAs;
#     a copy of that store at C:\nm032\golden-store.json (restored after every round)
#
# Each round: start app → start save loop → wait a random 20–50 s → hard power-off
# (`az vm stop --skip-shutdown`, no OS shutdown) → start VM → check store.json before the
# app opens. Results: one JSON line per round in $OUT.
#
# Usage: s12-crash-loop.sh <build-label> <rounds=20>
#   env: RG VM WIN_HOST WIN_USER SSH_KEY ADDR EXPECT  (OUT defaults to evidence dir)
set -euo pipefail

LABEL="${1:?build label, e.g. v0.3.0 or v0.3.2-rc1}"
ROUNDS="${2:-20}"
: "${RG:?}" "${VM:?}" "${WIN_HOST:?}" "${WIN_USER:?}" "${SSH_KEY:?}" "${EXPECT:?}"
ADDR="${ADDR:-wallet}"  # wallet = wallet.refreshBalance saves (no Docker; works on 0.3.0 and the RC)
STAMP="$(date -u +%Y%m%dT%H%MZ)"
OUT="${OUT:-$HOME/Desktop/sentinel-node-manager-solana/evidence/nm032/S12-$LABEL-$STAMP}"
LEDGER="$HOME/memory/gcp-ledger.md"
mkdir -p "$OUT"

SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 -i "$SSH_KEY" "$WIN_USER@$WIN_HOST")

ledger() { echo "- $(date -u +%FT%TZ) NM032 NMT S12 $LABEL: $*" >> "$LEDGER"; }

wait_ssh() {
  for _ in $(seq 1 60); do
    if "${SSH[@]}" "echo up" >/dev/null 2>"$OUT/ssh-wait.err"; then return 0; fi
    sleep 10
  done
  echo "[s12] ssh never came back; see $OUT/ssh-wait.err" >&2
  return 1
}

wait_pipe() {
  for _ in $(seq 1 30); do
    # PS 5.1 Test-Path cannot see named pipes, and pipe paths do not survive ssh quoting: probe with node.
    if "${SSH[@]}" "node C:\\nm032\\s12-pipe-check.mjs" 2>>"$OUT/pipe-wait.err" | grep -q ok; then
      return 0
    fi
    sleep 5
  done
  echo "[s12] CLI pipe never appeared" >&2
  return 1
}

lost=0
for round in $(seq 1 "$ROUNDS"); do
  echo "[s12] $LABEL round $round/$ROUNDS"
  wait_ssh
  "${SSH[@]}" "schtasks /run /tn NM032App" >>"$OUT/round-$round.log" 2>&1
  wait_pipe
  # Save loop in the background over ssh; output kept for proof the loop was live at the cut.
  "${SSH[@]}" "node C:\\nm032\\s12-save-loop.mjs --addr $ADDR --seconds 300" >"$OUT/round-$round-saves.log" 2>&1 &
  loop_pid=$!
  delay=$(( 20 + RANDOM % 31 ))
  sleep "$delay"
  saves_at_cut=$(awk '/^\[save\]/{n++} END{print n+0}' "$OUT/round-$round-saves.log")
  ledger "power-off round $round (az vm stop --skip-shutdown $VM) after ${delay}s, saves=$saves_at_cut"
  az vm stop -g "$RG" -n "$VM" --skip-shutdown --output none
  kill "$loop_pid" 2>/dev/null || echo "[s12] save loop already ended (ssh dropped)" >>"$OUT/round-$round.log"
  ledger "start round $round"
  az vm start -g "$RG" -n "$VM" --output none
  wait_ssh
  # Inspect BEFORE the app opens (it is not in Startup).
  set +e
  line=$("${SSH[@]}" "node C:\\nm032\\s12-check-store.mjs --expect $EXPECT" 2>>"$OUT/round-$round.log")
  rc=$?
  set -e
  echo "{\"round\":$round,\"delay\":$delay,\"savesAtCut\":$saves_at_cut,\"check\":${line:-null}}" >> "$OUT/rounds.ndjson"
  if [ "$rc" -ne 0 ]; then
    lost=$((lost + 1))
    echo "[s12] round $round: store NOT intact" >&2
    # Keep the damaged file as evidence (box + laptop) BEFORE the golden restore overwrites it.
    if "${SSH[@]}" "powershell -NoProfile -ExecutionPolicy Bypass -File C:\\nm032\\s12-box.ps1 -Action keep -Round $round" >>"$OUT/round-$round.log" 2>&1; then
      mkdir -p "$OUT/lost-r$round"
      # Windows sshd does not expand a remote wildcard: name the file (a .bak, if any, stays on the box).
      scp -q -o BatchMode=yes -i "$SSH_KEY" "$WIN_USER@$WIN_HOST:C:/nm032/lost-r$round/store.json" "$OUT/lost-r$round/" 2>>"$OUT/round-$round.log" \
        || echo "[s12] round $round: scp of the damaged store failed (kept on the box in C:\\nm032\\lost-r$round)" >&2
    else
      echo "[s12] round $round: could not keep the damaged store (see round-$round.log)" >&2
    fi
  fi
  # Every round starts from the same known-good store (C:\nm032\golden-store.json). A failed restore
  # would poison every later round, so it stops the run.
  if ! "${SSH[@]}" "powershell -NoProfile -ExecutionPolicy Bypass -File C:\\nm032\\s12-box.ps1 -Action restore" >>"$OUT/round-$round.log" 2>&1; then
    echo "[s12] round $round: golden restore FAILED; stopping (see round-$round.log)" >&2
    exit 1
  fi
  if [ "$saves_at_cut" -eq 0 ]; then
    echo "[s12] round $round: WARNING no save happened before the cut (round does not count)" >&2
  fi
done

echo "{\"label\":\"$LABEL\",\"rounds\":$ROUNDS,\"lost\":$lost,\"out\":\"$OUT\"}" | tee "$OUT/summary.json"
# RC: PASS iff lost == 0. Control 0.3.0: must have lost >= 1 (else strengthen: shorter delay / more saves).
