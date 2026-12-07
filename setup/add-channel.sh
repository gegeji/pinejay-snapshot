#!/usr/bin/env bash
set -euo pipefail
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"
source "$PROJECT_ROOT/setup/lib/channel-install-entry.sh"
channel=${1:?channel is required}
shift
case "$channel" in
  discord|gchat|github|imessage|linear|matrix|resend|teams|telegram|webex|wechat|whatsapp-cloud) ;;
  *) printf 'ERROR: unsupported channel: %s\n' "$channel" >&2; exit 1 ;;
esac
nanoclaw_run_channel_install "$channel" add "$@"
