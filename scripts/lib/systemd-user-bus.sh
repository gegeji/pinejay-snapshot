#!/bin/sh
# Let `systemctl --user` reach this user's systemd manager without a login
# session.
#
# The production Host is a user unit of the `nanoclaw` account, which has
# lingering enabled, so its manager and /run/user/<uid> exist whether or not
# anyone is logged in. `sudo -u nanoclaw` does not open a PAM session, so
# XDG_RUNTIME_DIR is unset and every `systemctl --user` call fails with
# "Failed to connect to user scope bus". The runtime directory of a lingering
# user is fixed, so it is filled in here.
#
# Only when the variable is unset and /run/user/<uid> is a directory owned by
# this uid; otherwise nothing changes and systemctl reports its own error.
#
# Usage: nanoclaw_systemd_user_bus   → exports XDG_RUNTIME_DIR when applicable

nanoclaw_systemd_user_bus() {
  if [ -n "${XDG_RUNTIME_DIR:-}" ]; then
    return 0
  fi
  nanoclaw_systemd_user_bus_uid="$(id -u)"
  nanoclaw_systemd_user_bus_dir="/run/user/${nanoclaw_systemd_user_bus_uid}"
  if [ -d "$nanoclaw_systemd_user_bus_dir" ] && [ -O "$nanoclaw_systemd_user_bus_dir" ]; then
    XDG_RUNTIME_DIR="$nanoclaw_systemd_user_bus_dir"
    export XDG_RUNTIME_DIR
  fi
}
