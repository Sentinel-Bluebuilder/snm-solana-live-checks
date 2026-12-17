# NM032 Lane C — S0–S14 runbook (v0.3.2 "Recover nodes")

Owner: NMT (Lane C). Plan: `~/.claude/plans/gleaming-sparking-swing-of-2a4b52d3-eb29-4f90-899a-82f68025d7df.md`.
Standing facts (hosts, IPs, wallets, builds): `memory/NM032-BOARD.md`. Work items: `q.mjs` sector `NM32`.

## Rules for every scenario
- Devnet only. Test wallet `7PMp37MF…` via `TEST_KEYFILE` (S10 uses a long-history wallet instead).
  One wallet = one sequence; **7 s between transactions**; never print a key; never touch the funder key file.
- **Proof on chain, not on screen.** Every control action records its tx signature, then a chain read:
  `node scripts/e2e/nm032/chain-proof.mjs tx <sig>` / `account <pda>` / `balance <wallet>` (before and after → `diff`).
- Evidence goes to `evidence/nm032/<S#>-<build>-<UTC>/` on the run box, copied back to
  `Desktop/sentinel-node-manager-solana/evidence/nm032/` (gitignored if large) and one line on the board:
  `S#, build, PASS/FAIL, evidence path`.
- Every evidence folder holds: `steps.md` (what was done, UTC per step), `chain.ndjson` (chain-proof lines),
  `app.log` + `store.json` (+ `.bak`) copied from `%APPDATA%\sentinel-node-manager-solana\` (Win) after the step,
  screenshots `NN-<what>.png`, CLI output `cli.ndjson` when the CLI server is used.
- A FAIL → verdict within 60 min: HARNESS (fix this script, rerun) / ENV (row to NMI) / PRODUCT
  (`q.mjs new NM32 PRODUCT "<title>" owner=NMD log=<evidence> repro="…"`, inbox + SendMessage NMD).
- Never re-run a proven PASS. A PASS that later fails = REGRESSION, top priority.
- A scenario that changes a box (install, crash, uninstall) restores it and runs a selftest after.

## Fixture: the node set (S0 and S1 use the same set)
| # | Moniker | Host | Port base | Login |
|---|---|---|---|---|
| 1 | nm032-h1-a | nm032-host-1 | 41000 | password |
| 2 | nm032-h1-b | nm032-host-1 | 41010 | password |
| 3 | nm032-h2-a | nm032-host-2 | 41000 | SSH key |
| 4 | nm032-h2-b | nm032-host-2 | 41010 | SSH key |
| 5 | nm032-h3-a | nm032-host-3 | 41000 | different password |
| 6 | nm032-h3-b | nm032-host-3 | 41010 | different password |
| X | nm032-cancel | nm032-host-1 | 41020 | deploy cancelled **after** the `fund node` tx confirms (operator funded, no node account) |
Cost per deploy: 0.05 SOL seed + 1 tDVPN bond (returned at removal) + fees. Wallet holds 1.5 SOL + 20 tDVPN.

---

## S0 — Baseline: the bug reproduces on v0.3.0 (public release) · box ddv3-acwin-w11
1. Install v0.3.0 (public GitHub release) clean. Import `TEST_KEYFILE`. `balance` → `chain.ndjson`.
2. Deploy nodes 1–6 via SSH targets (fixture). Record each `fund node <moniker>` sig + node PDA (`account`).
3. Deploy X; cancel right after the fund tx confirms. Record the sig; confirm no node account for its operator.
4. Copy `store.json` (must list 6 nodes) → `00-store-before.json`.
5. **Hard-kill** the app (`taskkill /F /PID <exact app PID>`), then zero the file: write a 0-byte `store.json`
   (same as the reporter's 11-17 file). Delete nothing else.
6. Reopen 0.3.0 → expect: node list **empty**, wallet looks logged out. Screenshot + `app.log`.
7. Reporter's exact steps: re-import the wallet → log out → log in → list still empty
   (`store.json` now saved blank over the old one: copy it).
8. Redeploy on nm032-host-1 port 41000 → expect **"ports in use"** on 0.3.0. Screenshot.
9. Chain check: all 6 node accounts still exist (`account <pda>` ×6); containers still running on each host
   (`ssh <host> docker ps --format '{{.Names}} {{.Status}}'`).
**PASS (= bug reproduced)** when 6, 7 and 8 all show the bug while 9 shows nodes alive. Leave the box in this
state: it is the starting point for S1 (0.3.0 → RC upgrade path). Snapshot `store.json` for S13.

## S1 — The fix: install RC over the S0 state
1. Install `v0.3.2-rcN` over 0.3.0 (no uninstall). Open.
2. Expect banner "6 nodes restored from your wallet" + "Reconnect servers (3)"; rows view-only. Node X **not** listed (S2).
3. Reconnect servers: select all 3 hosts; host-1 password, host-2 key, host-3 different password (two logins
   in one window: retry the failed ones with the 2nd password). Remember = ON.
4. Expect per host "reconnected 2". All 6 rows full control. Node ids = home dir names on the host.
5. Control actions, each with tx sig + chain read (`chain.ndjson`):
   - restart node 1 (container `StartedAt` changes; node still listed on chain)
   - price change node 2 → read node account after: new price
   - protocol change node 3 → node account uri/protocol after
   - withdraw revenue node 4 (needs S14 session revenue first; else after S14) → withdraw tx ok
   - full removal node 6 → node account gone, `balance diff` shows bond (1 tDVPN) + seed back
   All signed with the **recovered** key (fee payer / signer = that node's operator, not a fresh one).
Upgrade path 2: repeat 1–4 from a 0.3.1 install (S13 state).

## S2 — Cancelled deploy is not a node
After S1 discovery: operator of X has a `fund node nm032-cancel` memo but no node account → not in the list,
not in Reconnect. `chain-proof memos <wallet>` shows 7 fund memos; list shows 6.

## S3 — Wrong password on one host
Reconnect with a wrong host-3 password → host-3 "Wrong login", host-1/2 reconnected. Retry host-3 only with the
right one → reconnected. No other host retried (app.log).

## S4 — Host stopped
`az vm stop nm032-host-2` (ledger line). Discover → host-2 rows stay view-only, "not answering". Start it again
(ledger), Reconnect → full control. Selftest host-2 (`docker ps`).

## S5 — Host key changed
Regenerate host-3 SSH host keys (`ssh-keygen -A` after removing `/etc/ssh/ssh_host_*`, restart sshd).
Reconnect → refused "host key changed"; nothing adopted. Restore the original host keys from the backup taken
first; Reconnect → ok.

## S6 — Damaged store.json
App closed. Truncate `store.json` mid-JSON (keep first half). Open → list restored from `.bak`, app.log has the
damaged-file line, the damaged file kept aside. Negative check: 0.3.0 on the same file → empty list.

## S7 — Remember logins on/off
Remember ON → restart app → all hosts full control with no prompt. Settings → Saved server logins → Forget host-1
→ restart → host-1 view-only, others full. Remember OFF on a reconnect → after restart that host is view-only.
Check the vault is encrypted at rest: `store.json` contains no plaintext password (grep the test passwords → 0 hits,
positive control: grep a known moniker → hit).

## S8 — No wipe, no duplicates
With a full list: run "Find my nodes" 3× + reimport the wallet + Reconnect again → still exactly 6 rows (5 after S1
removal), ids unchanged, `store.json` node count unchanged (startup info line in app.log).

## S9 — Docker Desktop off
Stop Docker Desktop on the Windows box (and no chain-call SSH server configured). Discover → nodes listed from the
wallet memos (moniker + operator + date), marked partial; no crash. Start Docker → full detail fills in.

## S10 — Long-history wallet + RPC 429s
Import a long-history wallet (≥ 1000 signatures; `9enW4x…` read-only is acceptable for discovery only — never
sign with it here). Point RPC through a 429 proxy (`Desktop/sentinel-solana/scripts/tools/rpc-log-proxy.py
--fail-first`). Discover completes, throttled (app.log shows back-off), finds its fund memos, UI stays responsive.

## S11 — Linux build via CLI server
On a Linux host with the RC AppImage/.deb running headless with the CLI server: `nodes.discover` then `nodes.adopt`
(host-1 login) → returns host-1's nodes with the right PDAs (compare with S0 records).

## S12 — Real crash loop (disk fix, not just recovery) · ddv3-acwin-w11
Script on the box: app CLI server drives saves in a loop (settings/price edits, no chain txs); from the laptop
`az vm restart --force` (or `az vm stop` without shutdown + start) mid-save. 20 rounds. After each: `store.json`
parses and node count = expected; record per round.
- RC: intact 20/20 = PASS.
- **Control 0.3.0: must lose the list at least once** in 20. If 0.3.0 survives 20/20, the test is too weak:
  shorten the kill delay / raise the save rate and rerun both.
Every VM action is a line in `~/memory/gcp-ledger.md`.
**Tooling (ready):** `s12-crash-loop.sh <label> 20` on the laptop (ssh + az only) drives `s12-save-loop.mjs`
(on the box: `nodes.watch`/`nodes.unwatch` of a FOREIGN node → 2 store.json rewrites per cycle, no tx; the app
refuses to watch its own nodes) and `s12-check-store.mjs --expect 6` (inspects store.json BEFORE the app reopens).
Power cut = `az vm stop --skip-shutdown` (no OS shutdown), not `az vm restart --force` (that redeploys).
**Default save driver = `wallet.refreshBalance`** (one RPC read + full store rewrite, no Docker): v0.3.0
(`f093268`) runs every chain READ through local Docker and has no chain-call server, and the box has no Docker
Desktop. Watch mode (`ADDR=6AaXvhWpFDMf8FimxSb2Tb3bKcgPmbZxj4Tdtb31nP8F`, #28's devnet node) only where a chain
reader exists.
Box setup: OpenSSH key login, auto-logon, Node 22, app NOT in Startup, task `NM032App` (made by
`box-install.ps1`), CLI server auto-start = USER env `SNM_AUTO_START_CLI=1` +
`SNM_AUTO_START_CLI_TOKEN=i-understand-this-opens-a-local-control-channel` (set on ddv3-acwin-w11 2026-11-22), scripts in `C:\nm032\`, `C:\nm032\golden-store.json` = store after S0 step 4.

## Drivers (CLI half; UI half stays manual with screenshots)
- S0 steps 1–4: `node C:\nm032\s0-baseline.mjs --fixture C:\nm032\fixture.json --out C:\nm032\evidence\S0-v0.3.0`
- S1–S3/S7/S8: `node C:\nm032\s1-recover.mjs --phase recover --s0 <S0 dir> --fixture … --out …`; S1 step 5: `--phase control`.
  `fixture.json` (never committed): `keyfile`, `hosts.h1/h2/h3` = `{host,user,password|keyFile}`, plus `hosts.h3.wrongPassword` for S3.

## Installs (S0, S1, S13)
`powershell -NoProfile -File C:\nm032\box-install.ps1 -Tag v0.3.0` (or `v0.3.1`; RC: `-Url <setup> -Sums <SHA256SUMS>`).
Checks the release SHA256SUMS (v0.3.0 x64 setup `8209f31a…`, v0.3.1 `e74272fd…`), installs silently over the
current one (upgrade path, no uninstall), prints the installed ProductVersion.

## S13 — Control: S1 on v0.3.1 must FAIL to recover
From the S0 wiped state, install v0.3.1 instead of the RC → nodes **do not** come back, no Reconnect window.
If it "passes", the S1 test is wrong.

## S14 — Recovered nodes still serve
After S1 adoption: a paid client session to each recovered node (dvpnd client container from #28b's image, or the
node test) connects and passes traffic (HTTP GET through the tunnel, bytes > 0). Record session tx sigs.

## End
Sweep the test wallet back to `9enW4x…` (BOOKS-cb33 pattern): remove remaining nodes (bonds back), withdraw
matured unbonds, send SOL + tDVPN back; `balance` before/after on the board. Done = all S0–S14 PASS on the final
RC, controls S12(0.3.0) and S13(0.3.1) shown failing, `q.mjs list sector=NM32` = 0 open rows.
