#!/usr/bin/env bash
set -euo pipefail
[[ $(id -u) == 0 && $# == 1 && $1 =~ ^[a-z_][a-z0-9_-]*$ && $1 != root ]] || { echo 'Usage: sudo bash setup/install-claude-code-login.sh LOGIN_USER' >&2; exit 1; }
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
sudo -u "$login_user" test -x "$login_home/.local/bin/claude"
test -r "$code/dist/server-login/worker.js"
systemctl is-active --quiet pinejay-claude-code-login.service && { echo 'Close the sign-in window before updating it.' >&2; exit 1; }
systemctl is-active --quiet pinejay-claude-code-token.service && { echo 'Close the token window before updating it.' >&2; exit 1; }
test "$(systemctl show pinejay-browser.service -p User --value)" = "$login_user" || { echo 'Install the persistent browser for the same ordinary account first.' >&2; exit 1; }
for executable in Xvfb openbox x11vnc websockify xterm setfacl; do command -v "$executable" >/dev/null; done
test -x /usr/bin/google-chrome-stable || { echo 'Install the official Google Chrome stable package before configuring sign-in.' >&2; exit 1; }
scratch=$(mktemp -d /tmp/pinejay-code-login-install.XXXXXX)
install -d -m 0755 /opt/pinejay-login-code/dist /opt/pinejay-login-code/node_modules
for purpose in claude-code claude-code-token; do
  name=pinejay-claude-code-login
  [[ $purpose == claude-code-token ]] && name=pinejay-claude-code-token
  sed -e "s|@LOGIN_USER@|$login_user|g" -e "s|@LOGIN_HOME@|$login_home|g" \
    -e "s|@HOST_USER@|$host_user|g" -e "s|@CODE_ROOT@|$code|g" -e "s|@NODE@|$node_binary|g" \
    -e "s|@RUNTIME_NAME@|$name|g" -e "s|@LOGIN_PURPOSE@|$purpose|g" \
    "$code/setup/claude-code-login.service" > "$scratch/$name.service"
  systemd-analyze verify "$scratch/$name.service"
  install -m 0644 "$scratch/$name.service" "/etc/systemd/system/$name.service"
done
printf '%s ALL=(root) NOPASSWD: /usr/bin/systemctl start pinejay-claude-code-login.service, /usr/bin/systemctl stop pinejay-claude-code-login.service, /usr/bin/systemctl start pinejay-claude-code-token.service, /usr/bin/systemctl stop pinejay-claude-code-token.service\n' "$host_user" > "$scratch/sudoers"
visudo -cf "$scratch/sudoers"
install -m 0440 "$scratch/sudoers" /etc/sudoers.d/pinejay-claude-code-login
systemctl daemon-reload
echo 'Claude Code sign-in installed. Service remains stopped; use the authenticated panel to open it.'
