#!/usr/bin/env bash
set -euo pipefail
if [[ $(id -u) != 0 || $(uname -s) != Linux ]]; then
  echo 'Run as root on the Linux runtime host.' >&2
  exit 1
fi
apt-get update
apt-get install -y --no-install-recommends xvfb openbox x11vnc novnc websockify xterm xauth fonts-noto-cjk util-linux acl dbus-daemon
node node_modules/playwright/cli.js install-deps chromium
runtime_user=${1:-nanoclaw}
[[ $runtime_user =~ ^[a-z_][a-z0-9_-]*$ ]] || exit 1
runtime_home=$(getent passwd "$runtime_user" | cut -d: -f6)
[[ $runtime_home =~ ^/[a-zA-Z0-9/_-]+$ ]] || exit 1
# Ubuntu's AppArmor blocks unprivileged user namespaces, which Chromium's sandbox needs.
if [[ -f /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]]; then
  cat > /etc/apparmor.d/nanoclaw-login-chromium <<EOF
abi <abi/4.0>,
include <tunables/global>
profile nanoclaw-login-chromium "$runtime_home/.cache/ms-playwright/chromium-*/chrome-linux-*/chrome" flags=(unconfined) {
  userns,
}
EOF
  apparmor_parser -r /etc/apparmor.d/nanoclaw-login-chromium
fi
echo 'As the runtime user, install the matching headed Chromium with: pnpm exec playwright install chromium'
echo 'Claude authorization also requires the official Claude CLI on the runtime user PATH.'
