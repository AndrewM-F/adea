#!/usr/bin/env bash
# Runs inside the private X server and D-Bus session. Never send a synthetic bridge request.
set -euo pipefail
[ "$#" -eq 1 ] && [ -x "$1" ] && [ -n "${DISPLAY:-}" ] && [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]
openssl rand -hex 32 | timeout 12 gnome-keyring-daemon --unlock --components=secrets >/dev/null
probe="$(openssl rand -hex 16)"
printf '%s' "$probe" | timeout 10 secret-tool store --label='Disposable Adea smoke' adea-smoke ready
[ "$(timeout 10 secret-tool lookup adea-smoke ready)" = "$probe" ]
timeout 10 secret-tool clear adea-smoke ready
unset probe
export ADEA_PROFILE=ci-native-smoke ADEA_DATA_DIR="$HOME/adea-data"
export ADEA_DISABLE_NONESSENTIAL_TRAFFIC=1 ADEA_STARTUP_TRACE=1
# A dedicated process group belongs to this session; never expose the raw packaged app log.
setsid "$1" > "$HOME/launcher.log" 2>&1 &
pid=$!
report() {
  awk '/desktop shell: startup (modules-loaded|server-bound|window-created|boot-ready|renderer-bridge-ready) [0-9]+ms$/ {
    sub(/^.*desktop shell: startup /, ""); print
  }' "$HOME/launcher.log" "$ADEA_DATA_DIR/logs/shell.log" 2>/dev/null | sort -u || true
}
# shellcheck disable=SC2329
cleanup() {
  kill -TERM -- "-$pid" 2>/dev/null || true
  sleep 1
  kill -KILL -- "-$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}
trap cleanup EXIT
for ((poll=0; poll<180; poll++)); do
  if report | grep -E '^renderer-bridge-ready [0-9]+ms$' >/dev/null &&
    timeout 3 xdotool search --onlyvisible --name '^ADEA$' >/dev/null 2>&1; then
    report
    printf '%s\n' 'Visible Adea window and actual renderer bridge verified'
    exit 0
  fi
  if ! kill -0 -- "-$pid" 2>/dev/null && ! kill -0 "$pid" 2>/dev/null; then break; fi
  sleep 1
done
report
printf '%s\n' 'Adea did not show its window and complete the renderer bridge in time' >&2
exit 1
