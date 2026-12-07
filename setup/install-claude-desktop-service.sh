#!/usr/bin/env bash
set -euo pipefail
[[ $(id -u) == 0 && $# == 1 && $1 =~ ^[a-z_][a-z0-9_-]*$ && $1 != root ]] || { echo 'Usage: sudo bash setup/install-claude-desktop-service.sh LOGIN_USER' >&2; exit 1; }
login_user=$1
code=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
host_user=$(stat -c '%U' "$code")
login_home=$(getent passwd "$login_user" | cut -d: -f6)
host_home=$(getent passwd "$host_user" | cut -d: -f6)
node_binary=$(command -v node)
[[ $host_user =~ ^[a-z_][a-z0-9_-]*$ && $host_user != root && $host_user != "$login_user" ]] || exit 1
for location in "$code" "$login_home" "$host_home" "$node_binary"; do [[ $location =~ ^/[a-zA-Z0-9_./-]+$ ]] || exit 1; done
if id -nG "$login_user" | tr ' ' '\n' | grep -Eq '^(root|sudo|wheel|admin|docker)$'; then
  echo 'Use an ordinary account without administrative or Docker groups.' >&2; exit 1
fi
sudo -u "$login_user" sh -c 'cd /tmp; test ! -x "$1"' sh "$host_home" || { echo 'Isolate the runtime home first.' >&2; exit 1; }
test -r "$code/dist/server-login/worker.js"
systemctl is-active --quiet pinejay-claude-desktop.service && { echo 'End Claude Desktop before updating its service.' >&2; exit 1; }
for executable in Xvfb openbox x11vnc websockify setfacl dbus-daemon dbus-update-activation-environment gnome-keyring-daemon gdbus; do command -v "$executable" >/dev/null; done
test -x /usr/bin/google-chrome-stable || { echo 'Install the official Google Chrome stable package first.' >&2; exit 1; }
sudo -u "$login_user" test -x "$login_home/.local/bin/claude-desktop" || { echo 'Install the official Claude Desktop app for this account first.' >&2; exit 1; }
test -f /usr/share/novnc/vnc.html
scratch=$(mktemp -d /tmp/pinejay-claude-desktop-install.XXXXXX)
trap 'rm -rf -- "$scratch"' EXIT
install -d -m 0755 /opt/pinejay-desktop-code/dist /opt/pinejay-desktop-code/node_modules
sed -e "s|@LOGIN_USER@|$login_user|g" -e "s|@LOGIN_HOME@|$login_home|g" \
  -e "s|@HOST_USER@|$host_user|g" -e "s|@CODE_ROOT@|$code|g" -e "s|@NODE@|$node_binary|g" \
  "$code/setup/claude-desktop.service" > "$scratch/pinejay-claude-desktop.service"
systemd-analyze verify "$scratch/pinejay-claude-desktop.service"
install -m 0644 "$scratch/pinejay-claude-desktop.service" /etc/systemd/system/pinejay-claude-desktop.service
printf '%s ALL=(root) NOPASSWD: /usr/bin/systemctl start pinejay-claude-desktop.service, /usr/bin/systemctl stop pinejay-claude-desktop.service\n' "$host_user" > "$scratch/sudoers"
visudo -cf "$scratch/sudoers"
install -m 0440 "$scratch/sudoers" /etc/sudoers.d/pinejay-claude-desktop
systemctl daemon-reload
echo 'Claude Desktop service installed, not started. Open it from the authenticated panel.'
