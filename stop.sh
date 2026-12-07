#!/bin/sh
# Stop NanoClaw v2.
# Usage: ./stop.sh

set -eu

PROJECT_ROOT="$(cd "$(dirname "$0")" && pwd)"
. "$PROJECT_ROOT/scripts/lib/state-root.sh"
# The compiled supervisor preflight reads the user service manager over the
# user bus, which `sudo -u nanoclaw` does not provide. See
# scripts/lib/systemd-user-bus.sh.
. "$PROJECT_ROOT/scripts/lib/systemd-user-bus.sh"
nanoclaw_systemd_user_bus
STATE_ROOT="$(nanoclaw_state_root "$PROJECT_ROOT")"
ENTRY="$PROJECT_ROOT/dist/index.js"
CONTROL="$PROJECT_ROOT/dist/host-runtime/control-cli.js"
SUPERVISOR_PREFLIGHT="$PROJECT_ROOT/dist/host-lifecycle/supervisor-preflight.js"
STOP_GRACE_SECONDS="${NANOCLAW_STOP_GRACE_SECONDS:-240}"
case "$STOP_GRACE_SECONDS" in
  ''|*[!0-9]*) STOP_GRACE_SECONDS=240 ;;
esac
if [ "$STOP_GRACE_SECONDS" -lt 240 ]; then
  STOP_GRACE_SECONDS=240
fi

if [ -z "${NODE:-}" ] && [ -f "$PROJECT_ROOT/.nvmrc" ]; then
  NVMRC_VER="$(tr -cd '0-9.' < "$PROJECT_ROOT/.nvmrc")"
  if [ -n "$NVMRC_VER" ] && [ -d "$HOME/.nvm/versions/node" ]; then
    PINNED_NODE_DIR="$(ls -d "$HOME/.nvm/versions/node/v${NVMRC_VER}"* 2>/dev/null | sort -V | tail -1)"
    if [ -n "$PINNED_NODE_DIR" ] && [ -x "$PINNED_NODE_DIR/bin/node" ]; then
      NODE="$PINNED_NODE_DIR/bin/node"
    fi
  fi
fi
NODE="${NODE:-$(command -v node || true)}"
if [ -z "$NODE" ]; then
  echo "✗ node not found on PATH. Set NODE=/path/to/node or install Node." >&2
  exit 1
fi

run_control() {
  COMMAND="$1"
  shift
  "$NODE" "$CONTROL" "$COMMAND" --project-root "$PROJECT_ROOT" "$@" --json
}

# Read the same checkout-wide manager state that failed-start rollback uses.
# A zero manager PID is not enough: launchd may be throttling a replacement and
# systemd may still have an auto-restart or queued Job with MainPID=0.
read_cleanup_state() {
  CLEANUP_STATE_STATUS=0
  CLEANUP_STATE_OUTPUT=$("$NODE" "$SUPERVISOR_PREFLIGHT" \
    --project-root "$PROJECT_ROOT" --node-path "$NODE" --cleanup-install-id "$INSTALL_ID" \
    --print-cleanup-state) || CLEANUP_STATE_STATUS=$?
  if [ "$CLEANUP_STATE_STATUS" -ne 0 ]; then return "$CLEANUP_STATE_STATUS"; fi
  case "$CLEANUP_STATE_OUTPUT" in
    *:*:*:*:*:*) ;;
    *) return 1 ;;
  esac
  CLEANUP_STATE_INSTALL_ID=${CLEANUP_STATE_OUTPUT%%:*}
  CLEANUP_STATE_REMAINDER=${CLEANUP_STATE_OUTPUT#*:}
  CLEANUP_STATE_DECISION=${CLEANUP_STATE_REMAINDER%%:*}
  CLEANUP_STATE_PID=${CLEANUP_STATE_REMAINDER#*:}
  CLEANUP_STATE_PID=${CLEANUP_STATE_PID%%:*}
  CLEANUP_STATE_TAIL=${CLEANUP_STATE_OUTPUT#*:*:*:}
  CLEANUP_STATE_RUNNING_MANAGER_COUNT=${CLEANUP_STATE_TAIL%%:*}
  CLEANUP_STATE_TAIL=${CLEANUP_STATE_TAIL#*:}
  CLEANUP_STATE_NON_QUIESCENT_MANAGER_COUNT=${CLEANUP_STATE_TAIL%%:*}
  CLEANUP_STATE_TAIL=${CLEANUP_STATE_TAIL#*:}
  case "$CLEANUP_STATE_TAIL" in
    *:*) return 1 ;;
  esac
  CLEANUP_STATE_ADDITIONAL_SUPERVISOR_COUNT=$CLEANUP_STATE_TAIL
  if [ "$CLEANUP_STATE_INSTALL_ID" != "$INSTALL_ID" ]; then return 1; fi
  case "$CLEANUP_STATE_DECISION" in
    none|launchd-loaded|launchd-unloaded|systemd-user|systemd-system) ;;
    *) return 1 ;;
  esac
  case "$CLEANUP_STATE_PID:$CLEANUP_STATE_RUNNING_MANAGER_COUNT:$CLEANUP_STATE_NON_QUIESCENT_MANAGER_COUNT:$CLEANUP_STATE_ADDITIONAL_SUPERVISOR_COUNT" in
    *[!0-9:]*|:*|*:|*::*) return 1 ;;
  esac
  if [ "${#CLEANUP_STATE_PID}" -gt 10 ] || [ "$CLEANUP_STATE_PID" -gt 2147483647 ] || \
     [ "${#CLEANUP_STATE_RUNNING_MANAGER_COUNT}" -gt 10 ] || \
     [ "${#CLEANUP_STATE_NON_QUIESCENT_MANAGER_COUNT}" -gt 10 ] || \
     [ "${#CLEANUP_STATE_ADDITIONAL_SUPERVISOR_COUNT}" -gt 10 ]; then
    return 1
  fi
}

if [ ! -f "$CONTROL" ]; then
  if [ ! -e "$ENTRY" ] && [ ! -e "$STATE_ROOT/install-id" ] && \
     [ ! -e "$STATE_ROOT/host-runtime.lock" ] && [ ! -e "$STATE_ROOT/host-ready.json" ] && \
     [ ! -e "$STATE_ROOT/started-containers.json" ]; then
    echo "NanoClaw has no outgoing Host build; nothing to stop."
    exit 0
  fi
  if ! command -v pnpm >/dev/null 2>&1; then
    echo "✗ pnpm is required for the Stage 4e pre-build cutover proof." >&2
    exit 1
  fi
  pnpm exec tsx "$PROJECT_ROOT/scripts/verify-stage4e-cutover.ts" \
    --project-root "$PROJECT_ROOT" \
    --evidence-path "$STATE_ROOT/migrations/stage4e-cutover-evidence.json" \
    --json
  pnpm exec tsx "$PROJECT_ROOT/scripts/verify-stage4e-cutover.ts" \
    --scoped-supervisors \
    --project-root "$PROJECT_ROOT" \
    --evidence-path "$STATE_ROOT/migrations/stage4e-scoped-zero-state-evidence.json" \
    --json
  echo "Outgoing controller-less build is stopped; global and install-scoped supervision are both absent."
  exit 0
fi

if [ ! -f "$SUPERVISOR_PREFLIGHT" ]; then
  echo "✗ $SUPERVISOR_PREFLIGHT missing; run pnpm build before stopping NanoClaw." >&2
  exit 1
fi

INSTALL_ID_FILE="$STATE_ROOT/install-id"
if [ ! -f "$INSTALL_ID_FILE" ]; then
  echo "✗ $INSTALL_ID_FILE missing; cannot bind the stop transaction." >&2
  exit 1
fi

INSTALL_ID_CAPTURE=$(mktemp "${TMPDIR:-/tmp}/nanoclaw-stop-install-id.XXXXXX")
cleanup_install_id_capture() {
  if [ -n "${INSTALL_ID_CAPTURE:-}" ]; then
    rm -f -- "$INSTALL_ID_CAPTURE"
  fi
}
trap cleanup_install_id_capture EXIT HUP INT TERM

LIFECYCLE_TRANSACTION_TOKEN=''
release_stop_transaction() {
  TRANSACTION_STATUS=$?
  trap - EXIT HUP INT TERM
  cleanup_install_id_capture
  if [ -n "$LIFECYCLE_TRANSACTION_TOKEN" ]; then
    RELEASE_STATUS=0
    "$NODE" "$CONTROL" release-lifecycle-operation \
      --project-root "$PROJECT_ROOT" \
      --owner-pid "$$" \
      --transaction-token "$LIFECYCLE_TRANSACTION_TOKEN" > /dev/null || RELEASE_STATUS=$?
    if [ "$RELEASE_STATUS" -ne 0 ]; then
      echo "✗ Could not release the NanoClaw lifecycle transaction (control exit $RELEASE_STATUS)." >&2
      if [ "$TRANSACTION_STATUS" -eq 0 ]; then TRANSACTION_STATUS=$RELEASE_STATUS; fi
    fi
  fi
  exit "$TRANSACTION_STATUS"
}

LIFECYCLE_TRANSACTION_STATUS=0
LIFECYCLE_TRANSACTION_TOKEN=$("$NODE" "$CONTROL" acquire-lifecycle-operation \
  --project-root "$PROJECT_ROOT" \
  --owner-pid "$$" \
  --operation stop) || LIFECYCLE_TRANSACTION_STATUS=$?
case "$LIFECYCLE_TRANSACTION_TOKEN" in
  ????????-????-????-????-????????????) ;;
  *) LIFECYCLE_TRANSACTION_STATUS=1 ;;
esac
if [ "$LIFECYCLE_TRANSACTION_STATUS" -ne 0 ]; then
  echo "✗ Another NanoClaw start or stop transaction owns this checkout." >&2
  exit "$LIFECYCLE_TRANSACTION_STATUS"
fi
trap release_stop_transaction EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

if ! "$NODE" "$SUPERVISOR_PREFLIGHT" \
  --project-root "$PROJECT_ROOT" \
  --print-install-id > "$INSTALL_ID_CAPTURE"; then
  echo "✗ $INSTALL_ID_FILE is not one canonical lowercase installation UUID." >&2
  exit 1
fi
IFS= read -r INSTALL_ID < "$INSTALL_ID_CAPTURE"
rm -f -- "$INSTALL_ID_CAPTURE"
INSTALL_ID_CAPTURE=''

run_control cancel-start --expected-install-id "$INSTALL_ID"
run_control stop-bound-host --grace-seconds "$STOP_GRACE_SECONDS" --expected-install-id "$INSTALL_ID"

STOP_DEADLINE=$(( $(date +%s) + STOP_GRACE_SECONDS ))
while :; do
  run_control stop-cancelled-host --grace-seconds "$STOP_GRACE_SECONDS" \
    --expected-install-id "$INSTALL_ID"
  if ! read_cleanup_state; then
    echo "✗ Cannot establish NanoClaw supervisor cleanup state; start cancellation remains active." >&2
    exit 1
  fi
  if [ "$CLEANUP_STATE_ADDITIONAL_SUPERVISOR_COUNT" -ne 0 ]; then
    echo "✗ Additional NanoClaw supervisors still point at this checkout; start cancellation remains active." >&2
    exit 1
  fi
  if [ "$CLEANUP_STATE_PID" -eq 0 ] && \
     [ "$CLEANUP_STATE_RUNNING_MANAGER_COUNT" -eq 0 ] && \
     [ "$CLEANUP_STATE_NON_QUIESCENT_MANAGER_COUNT" -eq 0 ]; then
    run_control cleanup-orphans --expected-install-id "$INSTALL_ID"
    run_control verify-stopped --expected-install-id "$INSTALL_ID"

    if ! read_cleanup_state; then
      echo "✗ Cannot verify final NanoClaw supervisor state; start cancellation remains active." >&2
      exit 1
    fi
    if [ "$CLEANUP_STATE_ADDITIONAL_SUPERVISOR_COUNT" -ne 0 ]; then
      echo "✗ Additional NanoClaw supervisors appeared during stop; start cancellation remains active." >&2
      exit 1
    fi
    if [ "$CLEANUP_STATE_PID" -eq 0 ] && \
       [ "$CLEANUP_STATE_RUNNING_MANAGER_COUNT" -eq 0 ] && \
       [ "$CLEANUP_STATE_NON_QUIESCENT_MANAGER_COUNT" -eq 0 ]; then
      if ! "$NODE" "$SUPERVISOR_PREFLIGHT" \
        --project-root "$PROJECT_ROOT" \
        --expected-install-id "$INSTALL_ID" \
        --print-install-id > /dev/null; then
        echo "✗ NanoClaw installation id changed during stop (expected $INSTALL_ID); start cancellation remains active." >&2
        exit 1
      fi
      run_control allow-start --expected-install-id "$INSTALL_ID"
      break
    fi
  fi
  if [ "$(date +%s)" -ge "$STOP_DEADLINE" ]; then
    echo "✗ NanoClaw stop timed out with $CLEANUP_STATE_RUNNING_MANAGER_COUNT running and $CLEANUP_STATE_NON_QUIESCENT_MANAGER_COUNT non-quiescent checkout manager(s); start cancellation remains active." >&2
    exit 1
  fi
  sleep 0.1
done
echo "NanoClaw stopped."
