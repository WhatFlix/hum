#!/bin/bash
# groat-node-setup: turns a new Ubuntu or Debian server into an always-on public Groat node.
#
# Easiest: paste this whole file into the "user data" / "cloud config" box when you create the server. It sets
# itself up, with no need to log in. Or, on a server you already have:   sudo bash setup.sh
#
# What it does:
#   - downloads Node.js (nodejs.org) and the newest Groat release (GitHub), and checks their fingerprints
#   - runs the node as its own user, "groat", which can't write anywhere but its own folder
#   - restarts it if it ever stops, and starts it when the server starts
#   - looks for a new Groat release once a day; if the new one doesn't work, it puts the old one back
# There is no wallet on the server. Only port 7778 is used.
#
#   systemctl status groat-node          is it running?
#   journalctl -u groat-node -n 50       what it said lately
#   sudo groat-node-setup                update now
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

RELEASES=${GROAT_RELEASES:-https://github.com/WhatFlix/hum/releases/latest/download}
NODE_DIST=${GROAT_NODE_DIST:-https://nodejs.org/dist/latest-v24.x}
APP=/opt/groat
PORT=7778
SELF=/usr/local/sbin/groat-node-setup

say() { echo "[groat] $*"; }
fail() { echo "[groat] $*" >&2; exit 1; }
fetch() { curl -fsSL --proto '=https' --retry 5 --retry-delay 3 --retry-all-errors --connect-timeout 20 --speed-limit 1000 --speed-time 60 -o "$2" "$1" || fail "could not download $1"; }

note() { cat "$APP/$1" 2> /dev/null || true; } # something an earlier run wrote down

[ "$(id -u)" = 0 ] || fail "run this as root: sudo bash setup.sh"
[ -d /run/systemd/system ] || fail "this needs a server that uses systemd (Ubuntu 22.04 or newer, Debian 12 or newer)"
case "$(uname -m)" in
  x86_64) ARCH=x64 ;;
  aarch64) ARCH=arm64 ;;
  *) fail "this kind of processor ($(uname -m)) isn't supported" ;;
esac

# One at a time: the daily update could start while someone runs this by hand.
exec 9> /run/groat-node-setup.lock
flock -w 600 9 || fail "another update is still running"

mkdir -p "$APP"
chmod 755 "$APP"
rm -rf -- "$APP"/.new-* # left by a run that was cut off
work=$(mktemp -d "$APP/.new-XXXXXX")
trap 'rm -rf -- "$work"' EXIT

# ---- its user, service and daily update ----
# These come first: if a download fails now, or the server restarts half-way, the update service finishes the job.
id groat > /dev/null 2>&1 || useradd --system --home-dir /var/lib/groat --shell /usr/sbin/nologin groat

# Room for the chain in memory: 70% of what the server has.
heap=$(awk '/^MemTotal/ { print int($2 / 1024 * 0.7) }' /proc/meminfo)

cat > "$work/groat-node.service" <<UNIT
[Unit]
Description=Groat public node
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
User=groat
StateDirectory=groat
WorkingDirectory=/var/lib/groat
ExecStart=$APP/node/bin/node --no-warnings --max-old-space-size=$heap $APP/current/src/public-node.ts --data /var/lib/groat --port $PORT
Restart=always
RestartSec=5
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
RestrictNamespaces=yes
RestrictSUIDSGID=yes
LockPersonality=yes
CapabilityBoundingSet=
SystemCallArchitectures=native

[Install]
WantedBy=multi-user.target
UNIT
cat > "$work/groat-node-update.service" <<UNIT
[Unit]
Description=Update the Groat public node
StartLimitIntervalSec=0
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$SELF
TimeoutStartSec=2h
Restart=on-failure
RestartSec=30min

[Install]
WantedBy=multi-user.target
UNIT
cat > "$work/groat-node-update.timer" <<UNIT
[Unit]
Description=Look for a new Groat release once a day

[Timer]
OnCalendar=daily
RandomizedDelaySec=6h
Persistent=yes

[Install]
WantedBy=timers.target
UNIT

for unit in groat-node.service groat-node-update.service groat-node-update.timer; do
  if ! cmp -s "$work/$unit" "/etc/systemd/system/$unit"; then
    install -m 644 "$work/$unit" "/etc/systemd/system/$unit"
    touch "$APP/restart-needed" # on the disk, so that it also happens if this run is cut off
  fi
done
if [ ! "$0" -ef "$SELF" ]; then
  grep -qs '^# groat-node-setup:' "$0" || fail "save this script to a file first, then run: sudo bash setup.sh"
  install -m 755 "$0" "$SELF.tmp"
  sync -f "$SELF.tmp"
  mv "$SELF.tmp" "$SELF"
fi
sync -f /etc/systemd/system
systemctl daemon-reload
systemctl enable -q groat-node-update.service
systemctl enable -q --now groat-node-update.timer
# Started by hand or by the server's first boot, there's nobody to try again after a failure but the update service.
if [ -z "${INVOCATION_ID:-}" ] || [ ! "$0" -ef "$SELF" ]; then
  finish() {
    local code=$?
    rm -rf -- "$work"
    [ "$code" = 0 ] || { say "it will keep trying by itself in the background"; systemctl start --no-block groat-node-update.service; }
  }
  trap finish EXIT
fi

if ! command -v curl > /dev/null || ! command -v unzip > /dev/null || ! command -v xz > /dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  # A new server is often busy updating itself, and then apt refuses: keep trying for ten minutes.
  until=$((SECONDS + 600))
  until { dpkg --configure -a || true; } && apt-get update -q && apt-get install -yq curl ca-certificates unzip xz-utils; do
    [ "$SECONDS" -lt "$until" ] || fail "could not install curl, unzip and xz-utils"
    sleep 10
  done
fi

# ---- what's the newest? ----
fetch "$NODE_DIST/SHASUMS256.txt" "$work/node.txt"
line=$(grep -E "^[0-9a-f]{64}  node-v24\.[0-9]+\.[0-9]+-linux-$ARCH\.tar\.xz$" "$work/node.txt") || fail "nodejs.org's list has no Node.js 24 for this server"
tarball=${line#*  }
node=${tarball%.tar.xz}
fetch "$RELEASES/SHA256SUMS.txt" "$work/SHA256SUMS.txt"
sum=$(grep -E '^[0-9a-f]{64}  Groat\.zip$' "$work/SHA256SUMS.txt") || fail "the release has no fingerprint for Groat.zip"
id=${sum:0:16}
new="groat-$id $node"
too_old="the newest Groat release is too old for a public node: it needs 1.5.0 or newer"
[ "$(note too-old)" != "$id" ] || fail "$too_old"
# If these didn't work last time, they may be damaged on the disk: download them again, but only once.
again=
[ "$(note failed)" != "$new" ] || again=yes

# ---- Node.js ----
if [ -n "$again" ] || [ ! -x "$APP/$node/bin/node" ]; then
  say "downloading $node"
  fetch "$NODE_DIST/$tarball" "$work/$tarball"
  (cd "$work" && echo "$line" | sha256sum -c --quiet -) || fail "the Node.js download doesn't match its fingerprint"
  tar -xJf "$work/$tarball" -C "$work"
  sync -f "$work" # all of it on the disk before it's trusted
  rm -rf -- "${APP:?}/$node"
  mv "$work/$node" "$APP/$node"
fi

# ---- Groat ----
if [ -n "$again" ] || [ ! -d "$APP/groat-$id" ]; then
  say "downloading Groat"
  fetch "$RELEASES/Groat.zip" "$work/Groat.zip"
  (cd "$work" && echo "$sum" | sha256sum -c --quiet -) || fail "the Groat download doesn't match its fingerprint"
  unzip -q "$work/Groat.zip" -d "$work/unzipped"
  [ -f "$work/unzipped/Groat/src/public-node.ts" ] || { echo "$id" > "$APP/too-old"; fail "$too_old"; }
  sync -f "$work"
  rm -rf -- "${APP:?}/groat-$id"
  mv "$work/unzipped/Groat" "$APP/groat-$id"
fi
chown -R root:root "$APP/$node" "$APP/groat-$id"
chmod -R u=rwX,go=rX "$APP/$node" "$APP/groat-$id"

if command -v ufw > /dev/null && [[ "$(ufw status)" == *"Status: active"* ]]; then ufw allow "$PORT/tcp" > /dev/null; fi

# ---- switch over, and back again if it doesn't answer ----
point() { ln -sfn "$2" "$APP/.$1.tmp" && mv -T "$APP/.$1.tmp" "$APP/$1"; }
answers() {
  # Checking a long chain can take minutes, so give it time, but not if it keeps stopping.
  local until=$((SECONDS + 1200))
  while [ "$SECONDS" -lt "$until" ]; do
    sleep 2
    if [[ "$(curl -fs -m 3 "http://127.0.0.1:$PORT/p2p/status" 2> /dev/null)" == *'"chainId"'* ]] && systemctl is-active -q groat-node; then return 0; fi
    if [ "$(systemctl show -p NRestarts --value groat-node)" -ge 3 ]; then return 1; fi
  done
  return 1
}
start() {
  point current "$1"
  point node "$2"
  sync -f "$APP"
  # A full stop and reset, or systemd goes on counting the restarts of the version before.
  systemctl stop groat-node || true
  systemctl reset-failed groat-node 2> /dev/null || true
  systemctl start groat-node
}
# The last version that answered. Not simply the one in use: the server may have restarted while a new one was on trial.
good_groat='' good_node=''
[ ! -f "$APP/good" ] || read -r good_groat good_node < "$APP/good" || true
if [ ! -d "$APP/$good_groat" ] || [ ! -d "$APP/$good_node" ]; then good_groat='' good_node=''; fi
if [ "$good_groat $good_node" = "$new" ] && [ ! -e "$APP/restart-needed" ] && systemctl is-active -q groat-node; then
  rm -f "$APP/failed"
  say "already up to date"
  exit 0
fi
if [ "$(note refused)" = "$new" ] && [ -n "$good_groat" ]; then
  say "the newest version didn't work here last time: staying on the one that does"
  if [ "$(readlink "$APP/current") $(readlink "$APP/node")" != "$good_groat $good_node" ] || [ -e "$APP/restart-needed" ] || ! systemctl is-active -q groat-node; then
    start "$good_groat" "$good_node"
    rm -f "$APP/restart-needed"
  fi
  exit 0
fi
systemctl enable -q groat-node.service
start "groat-$id" "$node"
if ! answers; then
  journalctl -u groat-node -n 20 --no-pager >&2 || true
  if [ -n "$good_groat" ] && [ "$good_groat $good_node" != "$new" ]; then
    echo "$new" > "$APP/refused"
    start "$good_groat" "$good_node"
    answers || fail "neither the new version nor the old one answers: see journalctl -u groat-node"
    fail "the new version didn't answer, so the old one is back"
  fi
  # systemd keeps trying to start it: it may be something else, such as a full disk, that passes.
  case "$(note failed)" in
    "$new") echo "$new, also when downloaded again" > "$APP/failed" ;;
    "$new,"*) ;;
    *) echo "$new" > "$APP/failed" ;;
  esac
  fail "the node didn't answer: see journalctl -u groat-node"
fi
echo "$new" > "$APP/good.tmp"
sync -f "$APP"
mv "$APP/good.tmp" "$APP/good"
rm -f "$APP/refused" "$APP/failed" "$APP/too-old" "$APP/restart-needed"
# Only the versions in use, and the ones before them, are kept.
for old in "$APP"/groat-* "$APP"/node-v*; do
  case "${old##*/}" in "groat-$id" | "$node" | "$good_groat" | "$good_node") ;; *) rm -rf -- "$old" ;; esac
done

address=$(ip -4 route get 1.1.1.1 2> /dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' || true)
case "$address" in # many clouds give the server a private address and keep the public one to themselves
  10.* | 192.168.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].* | 100.6[4-9].* | 100.[7-9][0-9].* | 100.1[01][0-9].* | 100.12[0-7].*) address= ;;
esac
say "the node is running. In Groat on your PC: Network tab > Link another PC > ${address:-the address your provider shows for this server, then }:$PORT"
