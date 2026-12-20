#!/usr/bin/env bash
# Scans every finished job log of this run for a wallet key file (64 numbers in brackets) and for the RPC URL's
# key part. Exit 1 on any hit. Used by lanes.yml and proved by leak-scan-control.yml (a planted fake key must fail).
# Env: GH_TOKEN, GITHUB_REPOSITORY, GITHUB_RUN_ID, DEVNET_RPC_URL (optional), LEAK_SKIP_JOB (optional job name).
set -euo pipefail
dir=$(mktemp -d)
n=0
for id in $(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/jobs?per_page=100" \
  --jq ".jobs[] | select(.status==\"completed\" and .name!=\"${LEAK_SKIP_JOB:-}\") | .id"); do
  if gh api "repos/$GITHUB_REPOSITORY/actions/jobs/$id/logs" > "$dir/$id.txt"; then n=$((n + 1)); else echo "::warning::no log for job $id"; fi
done
if [ "$n" -eq 0 ]; then echo "::error::no job log could be read: the scan proves nothing"; exit 1; fi
bad=0
if grep -lE '\[ *([0-9]{1,3} *, *){63}[0-9]{1,3} *\]' "$dir"/*.txt; then echo "::error::a key file appears in a log"; bad=1; fi
key=$(node -e "try { const u = new URL(process.env.DEVNET_RPC_URL || ''); console.log((u.search.split('=')[1] || u.pathname.replace(/\//g, '')).slice(0, 24)) } catch (e) { console.log('') }")
if [ -n "$key" ] && grep -lF "$key" "$dir"/*.txt; then echo "::error::the RPC key appears in a log"; bad=1; fi
echo "scanned $n job logs, problems: $bad"
exit $bad
