#!/usr/bin/env bash
set -euo pipefail
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"
source "$PROJECT_ROOT/setup/lib/channel-install-entry.sh"
for key in TEAMS_APP_ID TEAMS_APP_PASSWORD TEAMS_APP_TYPE; do
  if [[ -z "${!key:-}" ]]; then
    printf '=== NANOCLAW SETUP: ADD_TEAMS ===\nSTATUS: failed\nERROR: %s env var not set\n=== END ===\n' "$key"
    exit 1
  fi
done
if [[ "$TEAMS_APP_TYPE" == SingleTenant && -z "${TEAMS_APP_TENANT_ID:-}" ]]; then
  printf '%s\n' '=== NANOCLAW SETUP: ADD_TEAMS ===' 'STATUS: failed' \
    'ERROR: TEAMS_APP_TENANT_ID required when TEAMS_APP_TYPE=SingleTenant' '=== END ==='
  exit 1
fi
nanoclaw_run_channel_install teams add "$@"
