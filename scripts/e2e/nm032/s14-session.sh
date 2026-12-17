#!/usr/bin/env bash
# ─── NM032 S14: one paid client session to one recovered node, traffic through the tunnel ───
# Runs ON a node host (Docker + node-manager/dvpnd image) as the admin user, against a node on ANOTHER
# host. Pattern = #1b node tester's CLIENT_SCRIPT (audit/session-runner.js), cut to: init → daemon →
# client start (new per-GB voucher channel) → exit IP + 10 MB download through the tunnel → status → stop.
# The client key arrives in $DIR/wallet.json (0600, throwaway S14 wallet, never the funder) and is
# deleted with $DIR at the end, whatever happens.
# Usage: sudo bash s14-session.sh <dir-with-wallet.json> <nodeAddress> <nodeUri> <ownerPubkey> [escrowBase=200000]
set -u
DIR=$1; NODE=$2; NODE_URI=$3; OWNER=$4; ESCROW=${5:-200000}
trap 'rm -rf "$DIR"' EXIT
chmod 700 "$DIR"
printf 'RPC=https://api.devnet.solana.com\nWS=wss://api.devnet.solana.com\n' > "$DIR/rpc.env"
chmod 600 "$DIR/rpc.env" "$DIR/wallet.json"
IMAGE=$(docker images --format '{{.Repository}}:{{.Tag}}' | grep -m1 '^node-manager/dvpnd:prebuilt-0.3.0$' || true)
[ -n "$IMAGE" ] || { echo "FAIL no client image"; exit 2; }
NAME=nm032-s14-$(echo "$NODE" | cut -c1-8)
docker rm -f "$NAME" >/dev/null 2>&1

docker run --rm --name "$NAME" \
  --cap-add NET_ADMIN --cap-add NET_RAW --device /dev/net/tun:/dev/net/tun \
  --security-opt apparmor=unconfined --security-opt systempaths=unconfined \
  --sysctl net.ipv4.conf.all.src_valid_mark=1 --sysctl net.ipv6.conf.all.disable_ipv6=0 \
  -v "$DIR:/mnt/snt:ro" -e NODE="$NODE" -e NODE_URI="$NODE_URI" -e OWNER="$OWNER" -e ESCROW="$ESCROW" \
  --entrypoint /bin/sh "$IMAGE" -c '
set -u
H=/tmp/snt; I=$H/c1
. /mnt/snt/rpc.env
export SENTINEL_DVPN_RPC_URL="$RPC" SENTINEL_DVPN_RPC_WS_URL="$WS"
C="sentinel-dvpn --home $H/ctl --output json --key.name owner --daemon.endpoint $I/daemon.sock --instance c1"
mkdir -p $H/ctl/keys
install -m 600 /mnt/snt/wallet.json $H/ctl/keys/owner.json
echo "DIRECT_IP $(curl -s -m 10 https://api.ipify.org)"
sentinel-dvpnd init --instance c1 --home $I --owner "$OWNER" --plain-key --force > $H/init.log 2>&1 || { echo "FAIL init"; tail -5 $H/init.log; exit 10; }
install -m 600 /mnt/snt/wallet.json $I/keys/operator.json
sed -i "s#^dns_backend = .*#dns_backend = '"'"'resolvconf'"'"'#" $I/config.toml
sed -i "s#^dns_servers = .*#dns_servers = ['"'"'1.1.1.1'"'"']#" $I/config.toml
( unset SENTINEL_DVPN_RPC_URL SENTINEL_DVPN_RPC_WS_URL; export SENTINEL_DVPND_RPC_URL="$RPC" SENTINEL_DVPND_RPC_WS_URL="$WS"; exec sentinel-dvpnd run --instance c1 --home $I ) > $H/client.log 2>&1 &
DP=$!
trap "kill -TERM $DP 2>/dev/null; wait $DP 2>/dev/null" EXIT
i=0; while [ $i -lt 90 ] && ! $C daemon status 2>/dev/null | grep -q SERVING; do i=$((i+1)); sleep 1; done
$C daemon status 2>/dev/null | grep -q SERVING || { echo "FAIL daemon-not-ready"; tail -20 $H/client.log; exit 11; }
OUT=$(timeout 150 $C client start --node "$NODE" --new-channel --mode voucher --escrow-base-units "$ESCROW" 2>&1); RC=$?
echo "START_RC $RC"
SID=$(echo "$OUT" | grep -oE "\"id\": *\"[^\"]+\"" | head -1 | sed -E "s/.*: *\"([^\"]+)\"/\1/")
[ -n "$SID" ] || { echo "FAIL session-start"; echo "$OUT" | tail -8; grep -iE "\"level\":\"(error|warn)\"" $H/client.log | tail -6; exit 12; }
echo "SID $SID"
echo "$OUT" | grep -oE "\"(channel|signature|sig|tx|service|protocol)[a-z_]*\": *\"[^\"]+\"" | sed "s/^/START /"
PX=$(echo "$OUT" | grep -oE "\"proxy_endpoint\": *\"[^\"]*\"" | head -1 | sed -E "s/.*: *\"([^\"]*)\"/\1/")
XP=; [ -n "$PX" ] && XP="-x socks5h://$PX" && echo "PROXY $PX"
sleep 4
echo "TUNNEL_IP $(curl -s -m 15 $XP https://api.ipify.org)"
echo "DOWNLOAD $(curl -s -m 60 $XP -r 0-9999999 -o /dev/null -w "%{size_download} %{speed_download} %{http_code}" https://speed.cloudflare.com/__down?bytes=10000000)"
sleep 3
$C client status "$SID" 2>&1 | grep -E "\"(rx_bytes|tx_bytes|seconds|status|channel)[a-z_]*\"" | tr -d " " | sed "s/^/STATUS /"
echo "STOP $($C client stop "$SID" 2>&1 | tr -d "\n" | cut -c1-200)"
sleep 5
$C client sessions 2>&1 | tr -d " \n" | cut -c1-300 | sed "s/^/SESSIONS /"; echo
'
echo "EXIT $?"
