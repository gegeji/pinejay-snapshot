#!/usr/bin/env bash
set -euo pipefail
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"
source "$PROJECT_ROOT/setup/lib/channel-install-entry.sh"
if [[ -z "${TELEGRAM_BOT_TOKEN:-}" ]]; then
  printf '%s\n' '=== NANOCLAW SETUP: ADD_TELEGRAM ===' 'STATUS: failed' \
    'ERROR: TELEGRAM_BOT_TOKEN env var not set' '=== END ==='
  exit 1
fi
if ! [[ "$TELEGRAM_BOT_TOKEN" =~ ^[0-9]+:[A-Za-z0-9_-]{35,}$ ]]; then
  printf '%s\n' '=== NANOCLAW SETUP: ADD_TELEGRAM ===' 'STATUS: failed' \
    'ERROR: token format invalid (expected <digits>:<chars>)' '=== END ==='
  exit 1
fi
nanoclaw_run_channel_install telegram add "$@"
