#!/usr/bin/env bash
set -euo pipefail
[[ $(id -u) == 0 && $(uname -m) == aarch64 ]] || { echo 'Run as root on the ARM64 runtime host.' >&2; exit 1; }
[[ $# == 1 && ${1:-} =~ ^[a-z_][a-z0-9_-]*$ && ${1:-} != root ]] || { echo 'Usage: bash setup/install-claude-desktop.sh DESKTOP_USER' >&2; exit 1; }
desktop_user=$1
code=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
host_user=$(stat -c '%U' "$code")
desktop_home=$(getent passwd "$desktop_user" | cut -d: -f6)
host_home=$(getent passwd "$host_user" | cut -d: -f6)
node_binary=$(command -v node)
[[ $host_user =~ ^[a-z_][a-z0-9_-]*$ && $host_user != "$desktop_user" ]] || exit 1
for location in "$code" "$desktop_home" "$host_home" "$node_binary"; do [[ $location =~ ^/[a-zA-Z0-9_./-]+$ ]] || exit 1; done
if id -nG "$desktop_user" | tr ' ' '\n' | grep -Eq '^(root|sudo|wheel|admin|docker)$'; then
  echo 'The desktop account must not have administrative or Docker groups.' >&2
  exit 1
fi
sudo -u "$desktop_user" sh -c 'cd /tmp; test ! -x "$1"' sh "$host_home" || { echo 'Isolate the runtime account home before preparing a desktop.' >&2; exit 1; }
grep -q -- '--unix-listen=' "$code/dist/server-login/worker.js"
grep -q -- "'-rfbportv6'" "$code/dist/server-login/worker.js"
apt-get update
apt-get install -y --no-install-recommends \
  libgtk-3-0t64 libnotify4 libnss3 libatspi2.0-0t64 libdrm2 libgbm1 libxcb-dri3-0 libsecret-1-0 libxtst6 libuuid1 \
  xdg-utils xdg-desktop-portal xdg-desktop-portal-gtk gnome-keyring libglib2.0-bin libasound2t64 libpipewire-0.3-0 curl gnupg
scratch=$(mktemp -d /tmp/nanoclaw-desktop-install.XXXXXX)

base=https://downloads.claude.ai/claude-desktop
curl -fsSL "$base/key.asc" -o "$scratch/key.asc"
key_info=$(gpg --batch --show-keys --with-colons "$scratch/key.asc")
# Checking the first fingerprint alone would also trust an appended foreign key.
[[ $(printf '%s\n' "$key_info" | awk -F: '$1=="pub" {n++} END {print n+0}') == 1 ]] || { echo 'Unexpected additional vendor key.' >&2; exit 1; }
fingerprint=$(printf '%s\n' "$key_info" | awk -F: '$1=="fpr" {print $10; exit}')
[[ $fingerprint == 31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE ]] || { echo 'Unexpected vendor signing key.' >&2; exit 1; }
gpg --batch --dearmor --output "$scratch/key.gpg" "$scratch/key.asc"
curl -fsSL "$base/apt/stable/dists/stable/InRelease" -o "$scratch/InRelease"
gpgv --keyring "$scratch/key.gpg" --output "$scratch/Release" "$scratch/InRelease"
"$node_binary" --input-type=module - "$scratch/Release" <<'NODE'
import fs from 'node:fs';
const release = fs.readFileSync(process.argv[2], 'utf8');
const expires = /^Valid-Until: (.+)$/m.exec(release)?.[1];
if (!expires || !(Date.parse(expires) > Date.now())) throw new Error('Expired vendor index');
NODE
index_hash=$(awk '/^SHA256:/ {inside=1; next} inside && /^[^ ]/ {inside=0} inside && $3=="main/binary-arm64/Packages" {print $1}' "$scratch/Release")
[[ $index_hash =~ ^[a-f0-9]{64}$ ]] || { echo 'Signed ARM64 index not found.' >&2; exit 1; }
curl -fsSL "$base/apt/stable/dists/stable/main/binary-arm64/Packages" -o "$scratch/Packages"
printf '%s  %s\n' "$index_hash" "$scratch/Packages" | sha256sum --check --status
"$node_binary" --input-type=module - "$scratch/Packages" "$scratch/package.json" <<'NODE'
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
let latest;
for (const block of fs.readFileSync(process.argv[2], 'utf8').split(/\n\s*\n/)) {
  const fields = Object.fromEntries(block.split('\n').filter(line => /^[A-Za-z0-9-]+: /.test(line)).map(line => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 2)]));
  if (fields.Package !== 'claude-desktop' || fields.Architecture !== 'arm64') continue;
  if (!/^[0-9A-Za-z.+~:-]+$/.test(fields.Version) || !/^pool\/main\/c\/claude-desktop\/claude-desktop_[0-9A-Za-z.+~:-]+_arm64\.deb$/.test(fields.Filename) || !/^[a-f0-9]{64}$/.test(fields.SHA256)) throw new Error('Invalid signed package metadata');
  if (!latest || spawnSync('dpkg', ['--compare-versions', fields.Version, 'gt', latest.Version]).status === 0) latest = fields;
}
if (!latest) throw new Error('No official ARM64 package');
fs.writeFileSync(process.argv[3], JSON.stringify(latest));
NODE
version=$("$node_binary" -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).Version' "$scratch/package.json")
filename=$("$node_binary" -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).Filename' "$scratch/package.json")
package_hash=$("$node_binary" -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).SHA256' "$scratch/package.json")
curl -fsSL "$base/apt/stable/$filename" -o "$scratch/claude.deb"
printf '%s  %s\n' "$package_hash" "$scratch/claude.deb" | sha256sum --check --status
user_root=$desktop_home/.local/opt/claude-desktop
sudo -u "$desktop_user" mkdir -p "$user_root/$version" "$desktop_home/.local/bin"
cat "$scratch/claude.deb" | sudo -u "$desktop_user" tee "$user_root/claude.deb" >/dev/null
sudo -u "$desktop_user" dpkg-deb -x "$user_root/claude.deb" "$user_root/$version"
binary="$user_root/$version/usr/lib/claude-desktop/claude-desktop"
sudo -u "$desktop_user" test -x "$binary"
printf '#!/bin/sh\nexec "%s" "$@"\n' "$binary" | sudo -u "$desktop_user" tee "$desktop_home/.local/bin/claude-desktop" >/dev/null
sudo -u "$desktop_user" chmod 0700 "$desktop_home/.local/bin/claude-desktop" "$user_root"
if [[ -f /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]]; then
  cat > "$scratch/apparmor" <<PROFILE
abi <abi/4.0>,
include <tunables/global>
profile pinejay-claude-desktop "$desktop_home/.local/opt/claude-desktop/*/usr/lib/claude-desktop/claude-desktop" flags=(unconfined) {
  userns,
}
PROFILE
  apparmor_parser -Q "$scratch/apparmor"
  install -m 0644 "$scratch/apparmor" /etc/apparmor.d/pinejay-claude-desktop
  apparmor_parser -r /etc/apparmor.d/pinejay-claude-desktop
fi
echo "Installed official Claude Desktop $version for $desktop_user. Not started."
