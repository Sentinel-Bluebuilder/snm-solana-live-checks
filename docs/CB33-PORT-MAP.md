# cb33 / 26de5240 port map (S13)

Source: public `sentinel-official/sentinel-solana` @ `26de5240` (= cb33092e + README), cloned at
`Desktop/sentinel-upstream-26de5240`. Mapped by reading the source; nothing here has been run yet.

## Tree layout
| Old (cf4c / dfe36c7) | New (26de5240) |
|---|---|
| `sentinel-dvpnctl/` module, binary `dvpnctl` | `sentinel-dvpn/` module, binary `sentinel-dvpn` |
| `sentinel-dvpnd/`, binary `dvpnd` | `sentinel-dvpnd/`, binary `sentinel-dvpnd` |
| Go 1.27.1 | Go **1.27.3** (both go.mod files) |
| — | new `sentinel-snapshot/` (not needed for the node image) |

Both modules still `replace` `sentinel-go-sdk` and `sentinel-programs/clients/go` with sibling dirs, so the
Docker context stays the tree root. App files to change: `docker/dvpnd.Dockerfile` (module paths, Go
version, binary names), `src/main/services/image-source.ts` `BUILD_MODULES` (`sentinel-dvpnctl` → `sentinel-dvpn`).

## Daemon (`sentinel-dvpnd`)
- Instance model: `--instance <tag>` (`c<N>`, `n<N>`, `p<N>`), `--home` is only a dev/test override of the
  instance folder.
- `init` (old `init --role node --home X --force`): `--owner <base58>` **required**, `--country`,
  `--api-hosts`, `--api-port` (0 = free port for a node), `--service` (default wireguard),
  `--prices.channel-per-gb|channel-per-hour|lease-per-hour`, `--peer-allow-private`, `--plain-key`,
  `--force`, `--new-key`. Prints JSON `{dir, id, key_name, public_key, role, tag, tls_sha256, api_port, reset}`.
  It creates a separate **operator key**; the owner is only a public key. The deploy flow must change: the
  owner wallet grants the operator (owner grants) instead of the node signing as the owner.
- `start` → **`run`**. Also `service`, `doctor`, `host`, `group` (not used by the app yet).

## CLI (`sentinel-dvpn`)
Global flags: `--home`, `--key.name` (default `owner`), `--output json|table` (default json), `--rpc.url`,
`--rpc.ws-url`, `--daemon.endpoint`, `--peer.allow-private`, `--tx.*` (paymaster, priority fee).

| App call (`dvpnctl.ts`) | New |
|---|---|
| `node show/list-node/delist-node/close-node` | same names |
| `node unbonding show` | same |
| `node unbonding search --owner` | same (verified on the image; `--owner` present) |
| `node sessions/session/close-session/redeem/positions/redemptions/inspect` | same names |
| `program params`, `program status` | same names (query.go) |
| `lease search --node` | same (verified; also `--owner`) |
| `daemon status`, `daemon version` | same (verified) |
| — | new: `node status`, `node sync`, `node heartbeat`, `node sweep-node-fees`, `grant`, `ticket` |

## Keys: no grant needed
The app keeps writing the node key over the generated operator key, so the daemon's
signer IS the owner. `auth.Authorize` and `program.GrantAddress` both return early when
signer == owner (sentinel-go-sdk `auth/auth.go:138`, `program/client.go:116`), so no
`grant open-grant` transaction is needed.

## Done in code (unit-tested, not yet run against a real image)
- `cli-layout.ts`: layout `cb33` with `binariesFor`, `homePathsFor`, `nodeCommandFor`, init translation
  (drop `--role`, add `--instance n1`, newer renames).
- `cli-probe.ts`: asks `sentinel-dvpnd init --help` first, then `dvpnd init --help`; cached per host + image.
- `dvpnctl.ts`, `deploy.ts`, `node-manager.ts`, `node-runtime.ts`, `docker.ts`: binary names, flat paths and
  start command come from the probed layout; older images keep working.
- `image-source.ts` `sourceKind`: a tree with `sentinel-dvpn/go.mod` and no `sentinel-dvpnctl/` builds with
  `docker/dvpnd-cb33.Dockerfile` (Go 1.27.3, entrypoint `sentinel-dvpnd`).
- Tests: `tests/unit/cli-cb33.test.ts` (fixtures written from source; replace with captured `--help`).

## S13 rows → where they are checked
| S13 row | Check |
|---|---|
| deploy local / remote | `tests/e2e/cli-e2e.mjs` P4 (`--target local` / `--target remote --ssh-host …`) |
| remove remote | P12 + P13 `--finish`; leftover probe (container after P12; container, `~/.dvpnd-nodes/<id>`, ufw rules after P13), with a positive control before removal |
| store writes | unit `store-write.test.ts` (Q0408) |
| overlapping commands | unit `keyed-serial.test.ts` (Q0410). The CLI server runs one client at a time, so the e2e cannot overlap commands |
| settings validation | P2: unknown key, non-boolean, plain-http RPC, bad upstreamDir refused in plain words; settings unchanged after |

## Verified on a real image (FS36, 2026-11-07)
Evidence: `~/memory/evidence/FS36-s13-image-1107.md` + `FS36-s13-image-cli-1107.txt`.
- `docker/dvpnd-cb33.Dockerfile` builds against clean 26de5240 (95.9 MB image). It needs **docker buildx**
  (BuildKit cache mounts + heredoc RUN); Ubuntu's `docker.io` has none. The app already refuses a host without
  buildx before uploading anything (Q0394, `buildxMissingError`).
- `golang:1.27.3-alpine3.24` resolves. Both binaries' `version` say commit 26de5240, devnet, the app's program + mint.
- The command rows above marked "verified"; `sentinel-dvpnd init --help` is the unit-test fixture.

## S13 run 1 (FS36, 2026-11-07, 10e83e5, remote throwaway Azure host): 69 pass · 12 fail · 8 skip
Evidence: `~/memory/evidence/FS36-s13-e2e-report-1107.md`, `FS36-s13-target-node-1107.txt`.
- **Proved:** init + `run` + open/list/relist/stop/start/close; the init JSON parses (the node opened on chain
  with the id and TLS pin from it); every flat config.toml patch lands in its table (`[api] hosts/port`,
  `[prices]`, `[redeem] threshold_base_units = 1`, `[rpc] url`) and `[tx.paymaster] url` stays empty.
- **Fixed in 09f30fd:** cb33 daemon calls need `--instance` even with `[daemon] endpoint` set
  (`daemonCallArgs`); the paid-session client container still ran `dvpnd` (now layout-aware: `sentinel-dvpnd
  --instance c1`, flat home, `keys/operator.json`, RPC passed as `run` flags so `[tx.paymaster] url` is never
  touched); the e2e "unknown session" checks passed on that flag error (now must be a not-found).
- **Not app bugs:** node `[rpc] url` = public devnet because the lane key was not sourced in that shell; ufw was
  inactive on the host; the cloud firewall filtered the node ports.
- **Open:** P8, prices not on chain within 180 s. cb33's `sync_config` job runs at start (gocron
  `WithStartImmediately`) and every 5 min, so a longer wait is not the fix; needs the node's log around `update_node`.

## Still to do
1. P8 cause (node log), then S13 run 2 on 09f30fd+ with the lane key sourced, ufw on, node ports open upstream.
2. `--finish` leftover checks after unbonding.
