#!/usr/bin/env bash
# Export HEAD as the tree for the public repo: a fresh squashed first commit, never this repo's history.
# Leaves out the agent notes, test runs, and files that only make sense on the private fleet.
#   bash tools/export-public.sh <empty target dir>
set -euo pipefail
out=${1:?usage: export-public.sh <empty target dir>}
[ -e "$out" ] && [ -n "$(ls -A "$out")" ] && { echo "refusing: $out is not empty" >&2; exit 1; }
mkdir -p "$out"
git -C "$(dirname "$0")/.." archive HEAD -- . \
  ':!memory' ':!CLAUDE.md' ':!tests/e2e/e2e-state.json' ':!tests/e2e/reports' \
  ':!.github/workflows/notify-builder-sync.yml' ':!scripts/fund-app-wallet.mjs' ':!scripts/vm-docker-cells.ps1' \
  ':!docs/CB33-PORT-MAP.md' ':!tools/export-public.sh' ':!evidence' ':!scripts/e2e/nm032' | tar -x -C "$out"
if find "$out" -iname '*europa*' | grep -q .; then echo 'refusing: a Europa font file is in the export' >&2; exit 1; fi
echo "exported $(find "$out" -type f | wc -l) files to $out"
