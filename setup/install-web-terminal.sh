#!/usr/bin/env bash
set -euo pipefail
live=false
if [[ ${1:-} == --live-update ]]; then live=true; shift; fi
[[ $(id -u) == 0 && $# == 1 && $1 =~ ^[a-z_][a-z0-9_-]*$ && $1 != root ]] || { echo 'Usage: sudo bash setup/install-web-terminal.sh [--live-update] TERMINAL_USER' >&2; exit 1; }
terminal_user=$1
code=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
host_user=$(stat -c '%U' "$code")
terminal_home=$(getent passwd "$terminal_user" | cut -d: -f6)
host_home=$(getent passwd "$host_user" | cut -d: -f6)
node_binary=$(command -v node)
[[ $host_user =~ ^[a-z_][a-z0-9_-]*$ && $host_user != root && $host_user != "$terminal_user" ]] || exit 1
for location in "$code" "$terminal_home" "$host_home" "$node_binary"; do [[ $location =~ ^/[a-zA-Z0-9_./-]+$ ]] || exit 1; done
if id -nG "$terminal_user" | tr ' ' '\n' | grep -Eq '^(root|sudo|wheel|admin|docker)$'; then
  echo 'Use an ordinary account without administrative or Docker groups.' >&2; exit 1
fi
sudo -u "$terminal_user" sh -c 'cd /tmp; test ! -x "$1"' sh "$host_home" || { echo 'Isolate the runtime home and all configured data roots first.' >&2; exit 1; }
test -r "$code/dist/server-login/terminal-worker.js"
scratch=$(mktemp -d /tmp/pinejay-terminal-install.XXXXXX)
trap 'rm -rf "$scratch"' EXIT
if $live; then
  [[ $(systemctl show -p User --value pinejay-terminal.service) == "$terminal_user" ]]
  [[ $(systemctl show -p FragmentPath --value pinejay-terminal.service) == /etc/systemd/system/pinejay-terminal.service ]]
  [[ $(systemctl show -p WorkingDirectory --value pinejay-terminal.service) == "$terminal_home" ]]
  grep -Fq "BindReadOnlyPaths=$code/dist:/opt/pinejay-terminal-code/dist $code/node_modules:/opt/pinejay-terminal-code/node_modules" /etc/systemd/system/pinejay-terminal.service
  grep -Fxq "ExecStart=$node_binary /opt/pinejay-terminal-code/dist/server-login/terminal-worker.js /run/pinejay-terminal $host_user" /etc/systemd/system/pinejay-terminal.service
  systemctl is-active --quiet pinejay-terminal.service
  original_pid=$(systemctl show -p MainPID --value pinejay-terminal.service)
else
  systemctl is-active --quiet pinejay-terminal.service && { echo 'Close the terminal before updating it.' >&2; exit 1; }
  apt-get update
  apt-get install -y --no-install-recommends tmux acl curl ca-certificates
[[ $(uname -m) == aarch64 ]] || { echo 'This installer currently supports ARM64 Linux.' >&2; exit 1; }
curl -fsSL https://github.com/sorenisanerd/gotty/releases/download/v1.10.0/gotty_v1.10.0_linux_arm64.tar.gz -o "$scratch/gotty.tar.gz"
printf '%s  %s\n' 3265a24ebdbe7e8cdef6a0f61e270b5bc861694a713295ac5734b5472ff2e5bc "$scratch/gotty.tar.gz" | sha256sum --check --status
tar -xzf "$scratch/gotty.tar.gz" -C "$scratch" ./gotty
curl -fsSL https://raw.githubusercontent.com/sorenisanerd/gotty/v1.10.0/LICENSE -o "$scratch/LICENSE"
install -d -m 0755 /opt/pinejay-terminal
install -m 0755 "$scratch/gotty" /opt/pinejay-terminal/gotty
install -m 0644 "$scratch/LICENSE" /opt/pinejay-terminal/LICENSE
fi
install -d -m 0755 /opt/pinejay-terminal-code/dist /opt/pinejay-terminal-code/node_modules
install -d -m 0755 /usr/local/libexec
cat > "$scratch/shell" <<'SHELL'
#!/bin/bash
set -e
printf '0\n' > /proc/self/oom_score_adj
if [[ $# == 0 ]]; then exec /bin/bash -l; fi
exec /bin/bash "$@"
SHELL
install -o root -g root -m 0755 "$scratch/shell" /usr/local/libexec/pinejay-terminal-shell
cat > "$scratch/status" <<STATUS
#!/bin/bash
set -euo pipefail
[[ \$# == 0 ]] || exit 1
cd /
state=\$(/usr/bin/systemctl show -p ActiveState --value pinejay-terminal.service)
if [[ \$state == inactive || \$state == failed ]]; then printf '{"state":"missing"}\n'; exit; fi
[[ \$state == active ]] || exit 1
invocation=\$(/usr/bin/systemctl show -p InvocationID --value pinejay-terminal.service)
[[ \$invocation =~ ^[a-f0-9]{32}\$ ]] || exit 1
socket=/run/pinejay-terminal/tmux.sock
if [[ ! -S \$socket ]]; then printf '{"state":"missing"}\n'; exit; fi
result=\$(/usr/sbin/runuser -u '$terminal_user' -- /usr/bin/tmux -S \$socket list-sessions -F '#{session_name} #{pid} #{session_created} #{session_windows} #{session_id}')
row=\$(printf '%s\n' "\$result" | /usr/bin/awk '\$1 == "shell" && substr(\$5, 1, 1) == "$" { print \$2, \$3, \$4, substr(\$5, 2) }')
if [[ -z \$row ]]; then printf '{"state":"missing"}\n'; exit; fi
read -r pid created windows session_id <<< "\$row"
[[ \$pid =~ ^[0-9]+\$ && \$created =~ ^[0-9]+\$ && \$windows =~ ^[0-9]+\$ && \$session_id =~ ^[0-9]+\$ ]] || exit 1
panes=\$(/usr/sbin/runuser -u '$terminal_user' -- /usr/bin/tmux -S \$socket list-panes -s -t shell -F '#{pane_dead}')
read -r count dead <<< "\$(printf '%s\n' "\$panes" | /usr/bin/awk '{ n++; d+=\$1 } END { print n,d+0 }')"
printf '{"state":"running","identity":"%s:%s:%s:%s","windows":%s,"panes":%s,"deadPanes":%s}\n' "\$invocation" "\$pid" "\$created" "\$session_id" "\$windows" "\$count" "\$dead"
STATUS
install -o root -g root -m 0755 "$scratch/status" /usr/local/libexec/pinejay-terminal-status
sed -e "s|@TERMINAL_USER@|$terminal_user|g" -e "s|@TERMINAL_HOME@|$terminal_home|g" \
  -e "s|@HOST_USER@|$host_user|g" -e "s|@CODE_ROOT@|$code|g" -e "s|@NODE@|$node_binary|g" \
  "$code/setup/web-terminal.service" > "$scratch/pinejay-terminal.service"
systemd-analyze verify "$scratch/pinejay-terminal.service"
install -m 0644 "$scratch/pinejay-terminal.service" /etc/systemd/system/pinejay-terminal.service
printf '%s ALL=(root) NOPASSWD: /usr/bin/systemctl start pinejay-terminal.service, /usr/bin/systemctl stop pinejay-terminal.service, /usr/local/libexec/pinejay-terminal-status ""\n' "$host_user" > "$scratch/sudoers"
visudo -cf "$scratch/sudoers"
install -m 0440 "$scratch/sudoers" /etc/sudoers.d/pinejay-terminal
systemctl daemon-reload
if $live; then
  cgroup=$(systemctl show -p ControlGroup --value pinejay-terminal.service)
  [[ $cgroup == /system.slice/pinejay-terminal.service ]]
  [[ $(cat "/sys/fs/cgroup$cgroup/memory.oom.group") == 0 ]]
  [[ $(cat "/sys/fs/cgroup$cgroup/memory.max") == 17179869184 ]]
  [[ $(cat "/sys/fs/cgroup$cgroup/memory.high") == 12884901888 ]]
  [[ $(systemctl show -p OOMPolicy --value pinejay-terminal.service) == continue ]]
  # Open the proc file before checking it, so a recycled PID cannot redirect the write.
  while read -r pid; do
    (
      exec {oom_fd}<> "/proc/$pid/oom_score_adj" || exit 0
      executable=$(readlink "/proc/$pid/exe") || exit 0
      grep -Fxq "0::$cgroup" "/proc/$pid/cgroup" || exit 0
      read -r score <&"$oom_fd" || exit 0
      [[ $score =~ ^-?[0-9]+$ ]] || exit 1
      if (( score < 0 )); then score=0; fi
      if [[ ( $pid == "$original_pid" && $executable == "$(readlink -f "$node_binary")" ) || $executable == /usr/bin/tmux || $executable == /opt/pinejay-terminal/gotty ]]; then score=-900; fi
      printf '%s\n' "$score" >&"$oom_fd" || [[ ! -d /proc/$pid ]]
    )
  done < "/sys/fs/cgroup$cgroup/cgroup.procs"
  runuser -u "$terminal_user" -- tmux -S /run/pinejay-terminal/tmux.sock set-option -g default-shell /usr/local/libexec/pinejay-terminal-shell
  runuser -u "$terminal_user" -- tmux -S /run/pinejay-terminal/tmux.sock set-option -g remain-on-exit failed
  [[ $(systemctl show -p MainPID --value pinejay-terminal.service) == "$original_pid" ]]
  echo 'Terminal policy updated without restarting the service.'
  exit 0
fi
systemctl disable pinejay-terminal.service
echo 'Web terminal installed. Service remains stopped; use the authenticated panel to open it.'
