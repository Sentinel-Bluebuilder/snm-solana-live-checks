#!/usr/bin/env bash
# ─── NM032: run the Linux RC headless with the CLI server, in a throwaway HOME (S5 / S10 / S11) ───
# Everything the app writes (userData, cli.sock, known-hosts.json, logins) lives under $NMHOME, so a run
# never touches another app instance and is removed with `lx-app.sh stop <name>`.
#
# Usage: lx-app.sh start <name> <AppImage>     → prints the pid; socket at $NMHOME/.sentinel-node-manager-solana/cli.sock
#        lx-app.sh stop <name>                 → kills that run's exact pids, keeps logs, removes the rest
# S10 points the app at the 429 proxy through the CLI: settings.set --json '{"rpcUrls":["http://127.0.0.1:8899"]}'.
set -euo pipefail
CMD="${1:?start|stop}"
NAME="${2:?run name, e.g. s11}"
NMHOME="/tmp/nm032-lx-$NAME"

case "$CMD" in
  start)
    APP="${3:?path to the AppImage}"
    mkdir -p "$NMHOME/logs-keep"
    export HOME="$NMHOME" XDG_CONFIG_HOME="$NMHOME/.config"
    export SNM_AUTO_START_CLI=1 SNM_AUTO_START_CLI_TOKEN=i-understand-this-opens-a-local-control-channel
    # The app refuses to store a wallet key without an OS keyring (safeStorage), so each run gets its own
    # D-Bus session with a throwaway gnome-keyring under $NMHOME. `--login` creates the "login" collection from
    # stdin without the GUI prompter (there is no display for it); the password is a throwaway for this run only.
    # APPIMAGE_EXTRACT_AND_RUN avoids FUSE mounts in a non-login shell; --no-sandbox: no setuid sandbox on this VM.
    export NM032_APP="$APP"
    APPIMAGE_EXTRACT_AND_RUN=1 nohup dbus-run-session -- bash -c '
      printf "nm032-throwaway" | gnome-keyring-daemon --daemonize --login >/dev/null 2>&1
      eval "$(gnome-keyring-daemon --start --components=secrets 2>/dev/null)"
      exec xvfb-run -a -s "-screen 0 1280x800x24" "$NM032_APP" --no-sandbox --password-store=gnome-libsecret
    ' >"$NMHOME/logs-keep/app.stdout" 2>&1 &
    echo $! >"$NMHOME/xvfb.pid"
    for _ in $(seq 1 120); do
      [ -S "$NMHOME/.sentinel-node-manager-solana/cli.sock" ] && { echo "started $NAME pid $(cat "$NMHOME/xvfb.pid")"; exit 0; }
      sleep 2
    done
    echo "CLI socket never appeared; see $NMHOME/logs-keep/app.stdout" >&2
    exit 1
    ;;
  stop)
    [ -d "$NMHOME" ] || { echo "no run $NAME"; exit 0; }
    # Exact pids: the xvfb-run wrapper, and every process whose environment HOME is this run's dir.
    pids="$(cat "$NMHOME/xvfb.pid" 2>/dev/null || true)"
    for p in $(pgrep -u "$(id -u)" -f 'sentinel-node-manager|Sentinel|Xvfb|gnome-keyring|dbus-daemon|dbus-run-session' || true); do
      if tr '\0' '\n' <"/proc/$p/environ" 2>/dev/null | grep -qx "HOME=$NMHOME"; then pids="$pids $p"; fi
    done
    [ -n "${pids// /}" ] && kill $pids 2>/dev/null || true
    sleep 3
    cp -r "$NMHOME/.config/sentinel-node-manager-solana/logs" "$NMHOME/logs-keep/" 2>/dev/null || echo "no app logs dir"
    find "$NMHOME" -mindepth 1 -maxdepth 1 ! -name logs-keep -exec rm -rf {} +
    echo "stopped $NAME (pids:$pids); logs kept in $NMHOME/logs-keep"
    ;;
  *) echo "unknown command $CMD" >&2; exit 2 ;;
esac
