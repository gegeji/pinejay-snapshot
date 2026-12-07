#!/usr/bin/env bash
# Idempotently install the WhatsApp adapter, without credentials or a Host restart.
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"
source "$PROJECT_ROOT/setup/lib/lifecycle-build.sh"

emit_status() {
  local status=$1 error=${2:-}
  echo "=== NANOCLAW SETUP: INSTALL_WHATSAPP ==="
  echo "STATUS: ${status}"
  [[ -n "$error" ]] && echo "ERROR: ${error}"
  echo "=== END ==="
}

nanoclaw_resolve_lifecycle_node "$PROJECT_ROOT" || {
  emit_status failed "Node resolution failed"
  exit 1
}

preflight=$("$NANOCLAW_LIFECYCLE_NODE" --import tsx scripts/install-whatsapp-channel.ts \
  --project-root "$PROJECT_ROOT" --preflight) || {
  emit_status failed "WhatsApp install preflight failed"
  exit 1
}

if [[ "$preflight" == installed ]]; then
  emit_status already-installed
  exit 0
fi
if [[ "$preflight" != needs-install ]]; then
  emit_status failed "Unexpected WhatsApp install preflight result: ${preflight}"
  exit 1
fi

nanoclaw_prepare_lifecycle_build "$PROJECT_ROOT" install-whatsapp "$@" || {
  emit_status failed "lifecycle stop/cutover verification failed"
  exit 1
}

if ! "$NANOCLAW_LIFECYCLE_NODE" --import tsx scripts/install-whatsapp-channel.ts \
  --project-root "$PROJECT_ROOT" --private-worker >&2; then
  emit_status failed "protected WhatsApp install failed"
  exit 1
fi
nanoclaw_release_lifecycle_build
emit_status installed
