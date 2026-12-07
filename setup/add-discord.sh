#!/usr/bin/env bash
set -euo pipefail
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"
source "$PROJECT_ROOT/setup/lib/channel-install-entry.sh"
for key in DISCORD_BOT_TOKEN DISCORD_APPLICATION_ID DISCORD_PUBLIC_KEY; do
  if [[ -z "${!key:-}" ]]; then
    printf '=== NANOCLAW SETUP: ADD_DISCORD ===\nSTATUS: failed\nERROR: %s env var not set\n=== END ===\n' "$key"
    exit 1
  fi
done
nanoclaw_run_channel_install discord add "$@"
