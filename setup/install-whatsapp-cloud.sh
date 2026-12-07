#!/usr/bin/env bash
set -euo pipefail
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"
source "$PROJECT_ROOT/setup/lib/channel-install-entry.sh"
nanoclaw_run_channel_install whatsapp-cloud install "$@"
