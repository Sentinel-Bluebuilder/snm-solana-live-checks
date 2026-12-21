#!/usr/bin/env bash
# macOS twin of ssh-self.sh: lets a macos-15-intel runner log in to itself over SSH with a key made for this job, with
# Docker reachable over that login (`sudo -n docker`, as the app runs it on a server). Docker runs in a colima (vz)
# Linux VM; $HOME is shared into the VM (virtiofs), so the app's node folders under ~/ bind-mount as on Linux.
# Apple silicon runners cannot run a VM: Intel only. Exports SNM_LIVE_SSH_USER / SNM_LIVE_SSH_KEY.
# Proven on 2026-12-21 (mac agent): bind mount, root-owned writes, /dev/net/tun and a wireguard link over SSH.
set -euo pipefail
[ "$(uname -s)/$(uname -m)" = Darwin/x86_64 ] || { echo "::error::ssh-self-mac.sh needs an Intel Mac runner"; exit 1; }
KEY="$RUNNER_TEMP/id_live"
BIN=/usr/local/bin

# Pinned downloads (Homebrew builds docker from source on macOS 15 Intel: 12 min). Hashes taken 2026-12-21.
fetch() { # url sha256 out
  curl -fsSL --retry 3 -o "$3" "$1"
  echo "$2  $3" | shasum -a 256 -c - >/dev/null || { echo "::error::checksum mismatch for $1"; exit 1; }
}
DL=$(mktemp -d)
if ! command -v docker >/dev/null; then
  fetch https://download.docker.com/mac/static/stable/x86_64/docker-29.1.3.tgz \
    f2edddb7724b8b3ec4a07a0b93d6c3c1961dad4084368e901512c5904bec503e "$DL/docker.tgz"
  tar -xzf "$DL/docker.tgz" -C "$DL"
  sudo install -m 755 "$DL/docker/docker" "$BIN/docker"
fi
if ! command -v limactl >/dev/null; then
  fetch https://github.com/lima-vm/lima/releases/download/v2.3.1/lima-2.3.1-Darwin-x86_64.tar.gz \
    56a2c9f6a78267d333ebd48da3e254898dc5dce81eb16757e8908404de909baf "$DL/lima.tgz"
  sudo tar -xzf "$DL/lima.tgz" -C /usr/local
fi
if ! command -v colima >/dev/null; then
  fetch https://github.com/abiosoft/colima/releases/download/v0.10.3/colima-Darwin-x86_64 \
    3082737fe8a98afda11cba7d9a20b6e56fe80c6153464beda04bec630758770b "$DL/colima"
  sudo install -m 755 "$DL/colima" "$BIN/colima"
fi
rm -rf "$DL"

# colima puts its VM under $XDG_CONFIG_HOME/colima when that is set; lanes.yml sets it to a deep workspace path and
# lima's ssh socket path then passes macOS's 104-char UNIX_PATH_MAX (run 50772625702). Pin it to a short home.
export COLIMA_HOME="$HOME/.colima"
# colima only honours COLIMA_HOME when the directory already exists (else it falls back to XDG_CONFIG_HOME):
# run 50784143359 still put the VM under the workspace. Create it, and hide XDG_CONFIG_HOME from colima too.
mkdir -p "$COLIMA_HOME"
SOCK_PROBE="$COLIMA_HOME/_lima/colima/ssh.sock.1234567890123456"
[ "${#SOCK_PROBE}" -lt 104 ] || { echo "::error::colima socket path too long: $SOCK_PROBE"; exit 1; }
if ! docker info >/dev/null 2>&1; then
  env -u XDG_CONFIG_HOME colima start --vm-type vz --mount-type virtiofs --cpu "${COLIMA_CPU:-3}" \
    --memory "${COLIMA_MEM_GB:-8}" --disk 60
fi
[ -S "$COLIMA_HOME/default/docker.sock" ] || { echo "::error::colima socket not under $COLIMA_HOME"; ls -la "$COLIMA_HOME"; exit 1; }
# root's docker (sudo -n docker) finds the VM through the default socket too, not only through HOME's context.
sudo ln -sf "$COLIMA_HOME/default/docker.sock" /var/run/docker.sock

# Remote Login. systemsetup needs Full Disk Access for its caller; launchctl does not.
sudo systemsetup -setremotelogin on >/dev/null 2>&1 \
  || sudo launchctl enable system/com.openssh.sshd
sudo launchctl bootstrap system /System/Library/LaunchDaemons/ssh.plist 2>/dev/null || true # already loaded: fine
ssh-keygen -q -t ed25519 -N '' -C snm-live -f "$KEY"
mkdir -p ~/.ssh
# The runner image ships ~/.ssh as 777: sshd (StrictModes) then ignores authorized_keys.
chmod 700 ~/.ssh
cat "$KEY.pub" >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
chmod go-w ~

U=$(whoami)
for i in 1 2 3 4 5; do
  ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -i "$KEY" "$U@127.0.0.1" 'sudo -n true' && break
  [ "$i" = 5 ] && { echo "::error::SSH to this runner failed"; exit 1; }
  sleep 3
done
# What a node needs from its host, asked over the same login the app uses.
ssh -o BatchMode=yes -i "$KEY" "$U@127.0.0.1" 'set -e
  d="$HOME/.snm-ssh-self-probe"; mkdir -p "$d"; echo in > "$d/in"
  sudo -n docker run --rm --cap-add NET_ADMIN --device /dev/net/tun -v "$d:/data" alpine:3 \
    sh -c "test \"\$(cat /data/in)\" = in && echo out > /data/out && test -c /dev/net/tun && ip link add wg0 type wireguard"
  test "$(cat "$d/out")" = out
  sudo -n rm -rf "$d"
  echo "docker $(sudo -n docker version --format "{{.Server.Version}}") over SSH: bind mount, tun, wireguard OK"'
echo "SSH to $U@127.0.0.1 with passwordless sudo and Docker works"
{
  echo "SNM_LIVE_SSH_USER=$U"
  echo "SNM_LIVE_SSH_KEY=$KEY"
} >> "$GITHUB_ENV"
