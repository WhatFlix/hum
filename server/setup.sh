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
fetch() { curl -fsSL --proto '=https' --retry 5 --retry-delay 3 --retry-all-errors --connect-timeout 20 -o "$2" "$1" || fail "could not download $1"; }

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

if ! command -v curl > /dev/null || ! command -v unzip > /dev/null || ! command -v xz > /dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get -o DPkg::Lock::Timeout=600 update -q
  apt-get -o DPkg::Lock::Timeout=600 install -yq curl ca-certificates unzip xz-utils
fi

mkdir -p "$APP"
work=$(mktemp -d "$APP/.new-XXXXXX")
trap 'rm -rf -- "$work"' EXIT

# ---- Node.js ----
fetch "$NODE_DIST/SHASUMS256.txt" "$work/node.txt"
line=$(grep -E "^[0-9a-f]{64}  node-v24\.[0-9]+\.[0-9]+-linux-$ARCH\.tar\.xz$" "$work/node.txt") || fail "nodejs.org's list has no Node.js 24 for this server"
tarball=${line#*  }
node=${tarball%.tar.xz}
if [ ! -x "$APP/$node/bin/node" ]; then
  say "downloading $node"
  fetch "$NODE_DIST/$tarball" "$work/$tarball"
  (cd "$work" && echo "$line" | sha256sum -c --quiet -) || fail "the Node.js download doesn't match its fingerprint"
  tar -xJf "$work/$tarball" -C "$work"
  rm -rf -- "${APP:?}/$node"
  mv "$work/$node" "$APP/$node"
fi

# ---- Groat ----
fetch "$RELEASES/SHA256SUMS.txt" "$work/SHA256SUMS.txt"
sum=$(grep -E '^[0-9a-f]{64}  Groat\.zip$' "$work/SHA256SUMS.txt") || fail "the release has no fingerprint for Groat.zip"
id=${sum:0:16}
if [ ! -d "$APP/groat-$id" ]; then
  say "downloading Groat"
  fetch "$RELEASES/Groat.zip" "$work/Groat.zip"
  (cd "$work" && echo "$sum" | sha256sum -c --quiet -) || fail "the Groat download doesn't match its fingerprint"
  unzip -q "$work/Groat.zip" -d "$work/unzipped"
  [ -f "$work/unzipped/Groat/src/public-node.ts" ] || fail "the newest Groat release is too old for a public node: it needs 1.5.0 or newer"
  mv "$work/unzipped/Groat" "$APP/groat-$id"
fi
chown -R root:root "$APP/$node" "$APP/groat-$id"
chmod -R u=rwX,go=rX "$APP/$node" "$APP/groat-$id"
chmod 755 "$APP"

# ---- its user, service and daily update ----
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
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$SELF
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

changed=
for unit in groat-node.service groat-node-update.service groat-node-update.timer; do
  if ! cmp -s "$work/$unit" "/etc/systemd/system/$unit"; then
    install -m 644 "$work/$unit" "/etc/systemd/system/$unit"
    changed=yes
  fi
done
if [ ! "$0" -ef "$SELF" ]; then
  grep -qs '^# groat-node-setup:' "$0" || fail "save this script to a file first, then run: sudo bash setup.sh"
  install -m 755 "$0" "$SELF"
fi
[ -z "$changed" ] || systemctl daemon-reload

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
old_groat=$(readlink "$APP/current" || true)
old_node=$(readlink "$APP/node" || true)
if [ "$old_groat" = "groat-$id" ] && [ "$old_node" = "$node" ] && [ -z "$changed" ] && systemctl is-active -q groat-node; then
  say "already up to date"
  exit 0
fi
if [ "$(cat "$APP/refused" 2> /dev/null || true)" = "$id $node" ] && systemctl is-active -q groat-node; then
  say "the newest version didn't work here last time: staying on the one that does"
  exit 0
fi
point current "groat-$id"
point node "$node"
systemctl enable -q groat-node.service
systemctl enable -q --now groat-node-update.timer
systemctl restart groat-node
if ! answers; then
  journalctl -u groat-node -n 20 --no-pager >&2 || true
  if [ -n "$old_groat" ] && [ -n "$old_node" ] && [ "$old_groat $old_node" != "groat-$id $node" ]; then
    echo "$id $node" > "$APP/refused"
    point current "$old_groat"
    point node "$old_node"
    systemctl restart groat-node
    answers || fail "neither the new version nor the old one answers: see journalctl -u groat-node"
    fail "the new version didn't answer, so the old one is back"
  fi
  fail "the node didn't answer: see journalctl -u groat-node"
fi
rm -f "$APP/refused"
# Only the versions in use, and the ones before them, are kept.
for old in "$APP"/groat-* "$APP"/node-v*; do
  case "${old##*/}" in "groat-$id" | "$node" | "$old_groat" | "$old_node") ;; *) rm -rf -- "$old" ;; esac
done

address=$(ip -4 route get 1.1.1.1 2> /dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p')
say "the node is running. In Groat on your PC: Network tab > Link another PC > ${address:-SERVER-ADDRESS}:$PORT"
