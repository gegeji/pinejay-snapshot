#!/bin/sh
# Start NanoClaw v2.
# Usage: ./start.sh [--status]
#
# Three modes, auto-detected:
#   1. launchd-managed (preferred on macOS) — an install-id-scoped plist whose
#      cached manager definition matches this checkout and supervisor contract.
#   2. systemd-managed (Linux) — an install-id-scoped user or system unit with
#      Restart=on-failure and the same manager-visible contract.
#   3. Bare nohup — if no service definition exists (CI box, fresh checkout,
#      Linux dev), fall back to a detached nohup process.
#
# launchd logs: ~/Library/Logs/NanoClaw/nanoclaw*.log
# systemd and bare logs: logs/nanoclaw*.log

set -eu

STATUS_ONLY=0
case "${1:-}" in
  '') ;;
  --status)
    STATUS_ONLY=1
    shift
    ;;
  *)
    echo "Usage: $0 [--status]" >&2
    exit 2
    ;;
esac
if [ "$#" -ne 0 ]; then
  echo "Usage: $0 [--status]" >&2
  exit 2
fi

PROJECT_ROOT="$(cd "$(dirname "$0")" && pwd)"
. "$PROJECT_ROOT/scripts/lib/state-root.sh"
# systemctl --user and the compiled supervisor preflight need the user bus,
# which `sudo -u nanoclaw` does not provide. See scripts/lib/systemd-user-bus.sh.
. "$PROJECT_ROOT/scripts/lib/systemd-user-bus.sh"
nanoclaw_systemd_user_bus
STATE_ROOT="$(nanoclaw_state_root "$PROJECT_ROOT")"
INSTALL_ID_FILE="$STATE_ROOT/install-id"
if [ ! -f "$INSTALL_ID_FILE" ]; then
  echo "✗ $INSTALL_ID_FILE missing. Run setup before starting NanoClaw." >&2
  exit 1
fi
INSTALL_ID=$(cat "$INSTALL_ID_FILE" 2>/dev/null || true)
INSTALL_ID_BYTES=$(wc -c < "$INSTALL_ID_FILE" 2>/dev/null | tr -d '[:space:]' || true)
if [ "${#INSTALL_ID}" -ne 36 ] || { [ "$INSTALL_ID_BYTES" != 36 ] && [ "$INSTALL_ID_BYTES" != 37 ]; } || \
   ! printf '%s\n' "$INSTALL_ID" | LC_ALL=C grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'; then
  echo "✗ $INSTALL_ID_FILE is not one canonical lowercase installation UUID." >&2
  exit 1
fi
LABEL="com.nanoclaw.$INSTALL_ID"
UNIT_NAME="nanoclaw-$INSTALL_ID.service"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="$PROJECT_ROOT/logs"
LOG="$LOG_DIR/nanoclaw.log"
ERR="$LOG_DIR/nanoclaw.error.log"
LAUNCHD_LOG_DIR="$HOME/Library/Logs/NanoClaw"
LAUNCHD_LOG="$LAUNCHD_LOG_DIR/nanoclaw.log"
LAUNCHD_ERR="$LAUNCHD_LOG_DIR/nanoclaw.error.log"
ENTRY="$PROJECT_ROOT/dist/index.js"
CONTROL="$PROJECT_ROOT/dist/host-runtime/control-cli.js"
SUPERVISOR_PREFLIGHT="$PROJECT_ROOT/dist/host-lifecycle/supervisor-preflight.js"
CREDENTIAL_PROXY_PORT="${CREDENTIAL_PROXY_PORT:-$(sed -n 's/^[[:space:]]*CREDENTIAL_PROXY_PORT[[:space:]]*=[[:space:]]*//p' "$PROJECT_ROOT/.env" 2>/dev/null | tail -1 | sed 's/[[:space:]]*#.*$//; s/^["'\'']//; s/["'\'']$//')}"
CREDENTIAL_PROXY_PORT="${CREDENTIAL_PROXY_PORT:-3001}"
START_TIMEOUT_SECONDS="${NANOCLAW_START_TIMEOUT_SECONDS:-1020}"
MANAGER_PID_TIMEOUT_SECONDS="${NANOCLAW_MANAGER_PID_TIMEOUT_SECONDS:-30}"

case "$CREDENTIAL_PROXY_PORT" in
  ''|*[!0-9]*) CREDENTIAL_PROXY_PORT=3001 ;;
esac
case "$START_TIMEOUT_SECONDS" in
  ''|*[!0-9]*|0) echo "✗ NANOCLAW_START_TIMEOUT_SECONDS must be a positive integer." >&2; exit 2 ;;
esac
case "$MANAGER_PID_TIMEOUT_SECONDS" in
  ''|*[!0-9]*|0) echo "✗ NANOCLAW_MANAGER_PID_TIMEOUT_SECONDS must be a positive integer." >&2; exit 2 ;;
esac

if [ ! -f "$ENTRY" ]; then
  echo "✗ $ENTRY missing. Run: pnpm run build" >&2
  exit 1
fi
if [ ! -f "$CONTROL" ]; then
  echo "✗ $CONTROL missing. Run: pnpm run build" >&2
  exit 1
fi
if [ ! -f "$SUPERVISOR_PREFLIGHT" ]; then
  echo "✗ $SUPERVISOR_PREFLIGHT missing. Run: pnpm run build" >&2
  exit 1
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
echo "NanoClaw node: $("$NODE" --version 2>/dev/null || echo '?') ($NODE)"

LIFECYCLE_TRANSACTION_TOKEN=''
release_lifecycle_transaction() {
  TRANSACTION_STATUS=$?
  trap - EXIT HUP INT TERM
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

if [ "$STATUS_ONLY" -eq 0 ]; then
  LIFECYCLE_TRANSACTION_STATUS=0
  LIFECYCLE_TRANSACTION_TOKEN=$("$NODE" "$CONTROL" acquire-lifecycle-operation \
    --project-root "$PROJECT_ROOT" \
    --owner-pid "$$" \
    --operation start) || LIFECYCLE_TRANSACTION_STATUS=$?
  case "$LIFECYCLE_TRANSACTION_TOKEN" in
    ????????-????-????-????-????????????) ;;
    *) LIFECYCLE_TRANSACTION_STATUS=1 ;;
  esac
  if [ "$LIFECYCLE_TRANSACTION_STATUS" -ne 0 ]; then
    echo "✗ Another NanoClaw start or stop transaction owns this checkout." >&2
    exit "$LIFECYCLE_TRANSACTION_STATUS"
  fi
  trap release_lifecycle_transaction EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
fi

PREFLIGHT_STATUS=0
AUTOSTART_DISABLED_MARKER=$("$NODE" "$SUPERVISOR_PREFLIGHT" \
  --project-root "$PROJECT_ROOT" --node-path "$NODE" --expected-install-id "$INSTALL_ID" \
  --print-autostart-marker) || PREFLIGHT_STATUS=$?
if [ "$PREFLIGHT_STATUS" -ne 0 ]; then
  echo "✗ NanoClaw supervisor ownership is ambiguous; refusing to start." >&2
  exit 1
fi
if [ "$(uname -s)" = Darwin ]; then
  LABEL=$("$NODE" "$SUPERVISOR_PREFLIGHT" \
    --project-root "$PROJECT_ROOT" --node-path "$NODE" --expected-install-id "$INSTALL_ID" \
    --print-launchd-label)
  case "$LABEL" in
    "com.pinejay.$INSTALL_ID"|"com.nanoclaw.$INSTALL_ID") ;;
    *) echo "✗ Supervisor preflight returned an invalid installation label." >&2; exit 1 ;;
  esac
  PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
  if [ "$LABEL" = "com.pinejay.$INSTALL_ID" ]; then
    LAUNCHD_LOG_DIR="$HOME/Library/Logs/Pinejay"
    LAUNCHD_LOG="$LAUNCHD_LOG_DIR/pinejay.log"
    LAUNCHD_ERR="$LAUNCHD_LOG_DIR/pinejay.error.log"
    LOG_DIR="$LAUNCHD_LOG_DIR"
    LOG="$LAUNCHD_LOG"
    ERR="$LAUNCHD_ERR"
  fi
fi
read_start_state() {
  START_STATE_STATUS=0
  START_STATE_OUTPUT=$("$NODE" "$SUPERVISOR_PREFLIGHT" \
    --project-root "$PROJECT_ROOT" --node-path "$NODE" --expected-install-id "$INSTALL_ID" \
    --print-start-state) || START_STATE_STATUS=$?
  if [ "$START_STATE_STATUS" -ne 0 ]; then return "$START_STATE_STATUS"; fi
  case "$START_STATE_OUTPUT" in
    *:*:*) ;;
    *) return 1 ;;
  esac
  START_STATE_INSTALL_ID=${START_STATE_OUTPUT%%:*}
  START_STATE_REMAINDER=${START_STATE_OUTPUT#*:}
  START_STATE_DECISION=${START_STATE_REMAINDER%%:*}
  START_STATE_PID=${START_STATE_REMAINDER#*:}
  case "$START_STATE_PID" in
    *:*) return 1 ;;
  esac
  if [ "$START_STATE_INSTALL_ID" != "$INSTALL_ID" ]; then return 1; fi
  case "$START_STATE_DECISION" in
    none|launchd-loaded|launchd-unloaded|systemd-user|systemd-system) ;;
    *) return 1 ;;
  esac
  case "$START_STATE_PID" in
    ''|*[!0-9]*) return 1 ;;
  esac
  if [ "${#START_STATE_PID}" -gt 10 ] || [ "$START_STATE_PID" -gt 2147483647 ]; then return 1; fi
  OBSERVED_INSTALL_ID="$START_STATE_INSTALL_ID"
  OBSERVED_START_DECISION="$START_STATE_DECISION"
  OBSERVED_MANAGER_PID="$START_STATE_PID"
}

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
  if [ "${#CLEANUP_STATE_PID}" -gt 10 ] || [ "$CLEANUP_STATE_PID" -gt 2147483647 ]; then return 1; fi
}

if ! read_start_state; then
  echo "✗ NanoClaw supervisor contract is invalid; refusing to start." >&2
  exit 1
fi
START_DECISION="$OBSERVED_START_DECISION"
MANAGER_PID="$OBSERVED_MANAGER_PID"

recheck_start_state() {
  EXPECTED_INSTALL_ID="$1"
  EXPECTED_DECISION="$2"
  EXPECTED_MANAGER_PID="$3"
  if ! read_start_state || [ "$OBSERVED_INSTALL_ID" != "$EXPECTED_INSTALL_ID" ] || \
     [ "$OBSERVED_START_DECISION" != "$EXPECTED_DECISION" ] || \
     [ "$OBSERVED_MANAGER_PID" != "$EXPECTED_MANAGER_PID" ]; then
    echo "✗ NanoClaw install identity or supervisor state changed after preflight." >&2
    return 1
  fi
}

is_managed_decision() {
  case "$1" in
    launchd-loaded|launchd-unloaded|systemd-user|systemd-system) return 0 ;;
    *) return 1 ;;
  esac
}

wait_for_manager_pid() {
  EXPECTED_DECISION="$1"
  ALLOWED_PREVIOUS_DECISION="${2:-$EXPECTED_DECISION}"
  DEADLINE=$(( $(date +%s) + MANAGER_PID_TIMEOUT_SECONDS ))
  while :; do
    if read_start_state; then
      if [ "$OBSERVED_START_DECISION" = "$EXPECTED_DECISION" ]; then
        if [ "$OBSERVED_MANAGER_PID" -gt 0 ]; then
          MANAGER_PID="$OBSERVED_MANAGER_PID"
          return 0
        fi
      elif [ "$OBSERVED_START_DECISION" != "$ALLOWED_PREVIOUS_DECISION" ]; then
        echo "✗ NanoClaw supervisor state changed while waiting for $EXPECTED_DECISION." >&2
        return 1
      fi
    fi
    if [ "$(date +%s)" -ge "$DEADLINE" ]; then
      echo "✗ $EXPECTED_DECISION did not publish a stable manager PID within ${MANAGER_PID_TIMEOUT_SECONDS}s." >&2
      return 1
    fi
    sleep 0.1
  done
}

run_control() {
  COMMAND="$1"
  shift
  "$NODE" "$CONTROL" "$COMMAND" --project-root "$PROJECT_ROOT" "$@" --json
}

ATTEMPT_KIND=none
ATTEMPT_DECISION=none
ATTEMPT_PREVIOUS_DECISION=none
ATTEMPT_PID=0

undo_attempt_manager() {
  case "$ATTEMPT_KIND" in
    launchd)
      if [ "$ATTEMPT_PREVIOUS_DECISION" = launchd-unloaded ]; then
        launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1
      fi
      ;;
    systemd)
      if [ "$ATTEMPT_DECISION" = systemd-user ]; then
        systemctl --user stop "$UNIT_NAME" >/dev/null 2>&1
      else
        systemctl stop "$UNIT_NAME" >/dev/null 2>&1
      fi
      ;;
  esac
}

cleanup_attempt_host() {
  CLEANUP_STOP_STATUS=0
  run_control stop-cancelled-host --grace-seconds 240 \
    --expected-install-id "$INSTALL_ID" || CLEANUP_STOP_STATUS=$?
  if [ "$CLEANUP_STOP_STATUS" -ne 0 ]; then return "$CLEANUP_STOP_STATUS"; fi
  if [ "$ATTEMPT_KIND" = bare ]; then
    if [ "$ATTEMPT_PID" -le 0 ]; then
      echo "✗ Detached spawn may have had a side effect, but no exact PID was returned; cancellation remains active." >&2
      return 1
    fi
    run_control stop-host --grace-seconds 240 --expected-pid "$ATTEMPT_PID" \
      --expected-install-id "$INSTALL_ID" || CLEANUP_STOP_STATUS=$?
  fi
  return "$CLEANUP_STOP_STATUS"
}

cleanup_failed_start() {
  FAILURE_REASON="$1"
  echo "✗ $FAILURE_REASON; cancelling this exact start attempt." >&2
  CANCEL_STATUS=0
  run_control cancel-start --expected-install-id "$INSTALL_ID" || CANCEL_STATUS=$?
  if [ "$CANCEL_STATUS" -ne 0 ]; then
    echo "✗ Failed-start cleanup could not publish its cancellation marker (control exit $CANCEL_STATUS)." >&2
    return 1
  fi

  if ! read_cleanup_state; then
    echo "✗ Failed-start cleanup cannot establish exact supervisor ownership; cancellation remains active." >&2
    return 1
  fi
  if ! cleanup_attempt_host; then
    echo "✗ Failed-start cleanup could not authenticated-stop the original installation owner; cancellation remains active." >&2
    return 1
  fi

  if ! undo_attempt_manager; then
    echo "✗ Failed-start cleanup could not undo the exact supervisor start; cancellation remains active." >&2
    return 1
  fi

  CLEANUP_DEADLINE=$(( $(date +%s) + 240 ))
  while :; do
    if ! read_cleanup_state; then
      echo "✗ Failed-start cleanup cannot establish exact supervisor ownership; cancellation remains active." >&2
      return 1
    fi
    if ! cleanup_attempt_host; then
      echo "✗ Failed-start cleanup could not authenticated-stop the original installation owner; cancellation remains active." >&2
      return 1
    fi
    if [ "$CLEANUP_STATE_PID" -eq 0 ] && \
       [ "$CLEANUP_STATE_RUNNING_MANAGER_COUNT" -eq 0 ] && \
       [ "$CLEANUP_STATE_NON_QUIESCENT_MANAGER_COUNT" -eq 0 ]; then break; fi
    if [ "$(date +%s)" -ge "$CLEANUP_DEADLINE" ]; then
      echo "✗ Failed-start cleanup timed out with $CLEANUP_STATE_RUNNING_MANAGER_COUNT running and $CLEANUP_STATE_NON_QUIESCENT_MANAGER_COUNT non-quiescent checkout manager(s); cancellation remains active." >&2
      return 1
    fi
    sleep 0.1
  done

  if ! cleanup_attempt_host; then
    echo "✗ Failed-start cleanup found a replacement Host after manager stop; cancellation remains active." >&2
    return 1
  fi
  CLEANUP_ORPHANS_STATUS=0
  run_control cleanup-orphans --expected-install-id "$INSTALL_ID" || CLEANUP_ORPHANS_STATUS=$?
  VERIFY_STOPPED_STATUS=0
  run_control verify-stopped --expected-install-id "$INSTALL_ID" || VERIFY_STOPPED_STATUS=$?
  if [ "$CLEANUP_ORPHANS_STATUS" -ne 0 ] || [ "$VERIFY_STOPPED_STATUS" -ne 0 ]; then
    echo "✗ Failed-start cleanup found residual Host resources; cancellation remains active." >&2
    return 1
  fi
  FINAL_ATTEMPT_INSTALL_ID=$(cat "$INSTALL_ID_FILE" 2>/dev/null || true)
  FINAL_ATTEMPT_INSTALL_ID_BYTES=$(wc -c < "$INSTALL_ID_FILE" 2>/dev/null | tr -d '[:space:]' || true)
  if [ "$FINAL_ATTEMPT_INSTALL_ID" != "$INSTALL_ID" ] || \
     { [ "$FINAL_ATTEMPT_INSTALL_ID_BYTES" != 36 ] && [ "$FINAL_ATTEMPT_INSTALL_ID_BYTES" != 37 ]; }; then
    echo "✗ Failed-start cleanup found that data/install-id changed; cancellation remains active." >&2
    return 1
  fi
  if ! read_cleanup_state; then
    echo "✗ Failed-start cleanup cannot verify final supervisor state; cancellation remains active." >&2
    return 1
  fi
  if [ "$CLEANUP_STATE_PID" -ne 0 ] || \
     [ "$CLEANUP_STATE_RUNNING_MANAGER_COUNT" -ne 0 ] || \
     [ "$CLEANUP_STATE_NON_QUIESCENT_MANAGER_COUNT" -ne 0 ] || \
     [ "$CLEANUP_STATE_ADDITIONAL_SUPERVISOR_COUNT" -ne 0 ]; then
    echo "✗ Failed-start cleanup did not reach exact supervisor zero state (pid=$CLEANUP_STATE_PID running=$CLEANUP_STATE_RUNNING_MANAGER_COUNT non-quiescent=$CLEANUP_STATE_NON_QUIESCENT_MANAGER_COUNT additional=$CLEANUP_STATE_ADDITIONAL_SUPERVISOR_COUNT); cancellation remains active." >&2
    return 1
  fi
  case "$ATTEMPT_KIND:$ATTEMPT_PREVIOUS_DECISION:$CLEANUP_STATE_DECISION" in
    bare:none:none|launchd:launchd-loaded:launchd-loaded|launchd:launchd-unloaded:launchd-unloaded|systemd:systemd-user:systemd-user|systemd:systemd-system:systemd-system) ;;
    *)
      echo "✗ Failed-start cleanup left supervisor decision $CLEANUP_STATE_DECISION; cancellation remains active." >&2
      return 1
      ;;
  esac
  ALLOW_STATUS=0
  run_control allow-start --expected-install-id "$INSTALL_ID" || ALLOW_STATUS=$?
  if [ "$ALLOW_STATUS" -ne 0 ]; then
    echo "✗ Zero state is proven, but the cancellation marker could not be cleared." >&2
    return 1
  fi
  echo "✗ Failed start was rolled back to exact supervisor and Host zero state." >&2
  return 0
}

port_owner_pid() {
  PORT="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -1
  fi
}

wait_for_ready() {
  EXPECTED_PID="${1:-}"
  READY_LOG="${2:-$LOG}"
  READY_ERR="${3:-$ERR}"
  echo "Waiting for NanoClaw ready record (timeout ${START_TIMEOUT_SECONDS}s)…"
  WAIT_STATUS=0
  if [ -n "$EXPECTED_PID" ]; then
    run_control wait-ready --timeout-seconds "$START_TIMEOUT_SECONDS" --expected-pid "$EXPECTED_PID" \
      --expected-install-id "$INSTALL_ID" || WAIT_STATUS=$?
  else
    run_control wait-ready --timeout-seconds "$START_TIMEOUT_SECONDS" || WAIT_STATUS=$?
  fi
  if [ "$WAIT_STATUS" -ne 0 ]; then
    echo "✗ NanoClaw did not become ready. Check: $READY_LOG and $READY_ERR" >&2
    return "$WAIT_STATUS"
  fi
  echo "NanoClaw ready."
}

run_systemctl() {
  if [ "$START_DECISION" = systemd-user ]; then
    systemctl --user "$@"
  else
    systemctl "$@"
  fi
}

if [ "${NANOCLAW_FORCE_AUTOSTART:-0}" != "1" ]; then
  if [ -n "$AUTOSTART_DISABLED_MARKER" ]; then
    echo "NanoClaw autostart remains disabled by: $AUTOSTART_DISABLED_MARKER"
  else
    echo "NanoClaw launchd autostart is disabled by default."
  fi
fi

release_start_transaction_for_handoff() {
  HANDOFF_RELEASE_STATUS=0
  "$NODE" "$CONTROL" release-lifecycle-operation \
    --project-root "$PROJECT_ROOT" \
    --owner-pid "$$" \
    --transaction-token "$LIFECYCLE_TRANSACTION_TOKEN" > /dev/null || HANDOFF_RELEASE_STATUS=$?
  if [ "$HANDOFF_RELEASE_STATUS" -ne 0 ]; then
    echo "✗ Could not release the start transaction before lifecycle handoff (control exit $HANDOFF_RELEASE_STATUS)." >&2
    return "$HANDOFF_RELEASE_STATUS"
  fi
  LIFECYCLE_TRANSACTION_TOKEN=''
  trap - EXIT HUP INT TERM
}

recover_interrupted_lifecycle() {
  if [ "${NANOCLAW_START_RECOVERY_ATTEMPTED:-0}" = 1 ]; then
    echo "✗ NanoClaw still requires recovery after one complete stop transaction; refusing to recurse or spawn." >&2
    exit 12
  fi
  echo "Recovering interrupted NanoClaw lifecycle state through canonical stop and zero-state verification."
  release_start_transaction_for_handoff || exit $?
  RECOVERY_STOP_STATUS=0
  bash "$PROJECT_ROOT/stop.sh" || RECOVERY_STOP_STATUS=$?
  if [ "$RECOVERY_STOP_STATUS" -ne 0 ]; then
    echo "✗ Interrupted lifecycle recovery could not prove NanoClaw zero state; no Host was spawned." >&2
    exit "$RECOVERY_STOP_STATUS"
  fi
  NANOCLAW_START_RECOVERY_ATTEMPTED=1 exec bash "$PROJECT_ROOT/start.sh"
}

reenter_after_departed_host() {
  if [ "${NANOCLAW_START_REENTRY_ATTEMPTED:-0}" = 1 ]; then
    echo "✗ The pre-existing Host disappeared again after one complete start recheck; refusing to recurse." >&2
    exit 10
  fi
  echo "The pre-existing Host exited during readiness; rechecking the complete start transaction once."
  release_start_transaction_for_handoff || exit $?
  NANOCLAW_START_REENTRY_ATTEMPTED=1 exec bash "$PROJECT_ROOT/start.sh"
}

HOST_STATUS=0
run_control status || HOST_STATUS=$?
if [ "$STATUS_ONLY" -eq 1 ]; then
  if is_managed_decision "$START_DECISION"; then
    case "$HOST_STATUS" in
      0)
        if [ "$MANAGER_PID" -le 0 ] || ! run_control wait-ready --timeout-seconds 0 --expected-pid "$MANAGER_PID" \
          --expected-install-id "$INSTALL_ID"; then
          echo "Cannot prove that the ready Host is the service manager's process." >&2
          exit 1
        fi
        ;;
      11)
        if [ "$MANAGER_PID" -le 0 ]; then
          echo "Cannot prove that the starting Host is the service manager's process." >&2
          exit 1
        fi
        IDENTITY_STATUS=0
        run_control wait-ready --timeout-seconds 0 --expected-pid "$MANAGER_PID" \
          --expected-install-id "$INSTALL_ID" || IDENTITY_STATUS=$?
        if [ "$IDENTITY_STATUS" -eq 0 ]; then HOST_STATUS=0
        elif [ "$IDENTITY_STATUS" -ne 5 ]; then
          echo "Cannot prove that the starting Host is the service manager's process." >&2
          exit 1
        fi
        ;;
      10)
        if [ "$MANAGER_PID" -gt 0 ]; then HOST_STATUS=11; fi
        ;;
    esac
  fi
  case "$HOST_STATUS" in
    0) echo "NanoClaw is ready." ;;
    10) echo "NanoClaw is stopped." ;;
    11) echo "NanoClaw is starting." ;;
    12) echo "NanoClaw recovery is required before start." ;;
    *) echo "Cannot establish NanoClaw Host status (control exit $HOST_STATUS)." >&2 ;;
  esac
  exit "$HOST_STATUS"
fi
case "$HOST_STATUS" in
  0)
    if is_managed_decision "$START_DECISION"; then
      if [ "$MANAGER_PID" -le 0 ] || ! run_control wait-ready --timeout-seconds 0 --expected-pid "$MANAGER_PID" \
        --expected-install-id "$INSTALL_ID"; then
        echo "✗ The ready Host is not the process owned by $START_DECISION." >&2
        exit 1
      fi
    fi
    recheck_start_state "$INSTALL_ID" "$START_DECISION" "$MANAGER_PID" || exit 1
    echo "NanoClaw is already ready."
    exit 0
    ;;
  11)
    if is_managed_decision "$START_DECISION" && [ "$MANAGER_PID" -le 0 ]; then
      echo "✗ A Host is starting, but $START_DECISION has no running manager process." >&2
      exit 1
    fi
    recheck_start_state "$INSTALL_ID" "$START_DECISION" "$MANAGER_PID" || exit 1
    echo "NanoClaw is already starting."
    EXISTING_WAIT_STATUS=0
    if is_managed_decision "$START_DECISION"; then
      wait_for_ready "$MANAGER_PID" || EXISTING_WAIT_STATUS=$?
    else
      wait_for_ready || EXISTING_WAIT_STATUS=$?
    fi
    case "$EXISTING_WAIT_STATUS" in
      0) ;;
      10) reenter_after_departed_host ;;
      12) recover_interrupted_lifecycle ;;
      *) exit "$EXISTING_WAIT_STATUS" ;;
    esac
    recheck_start_state "$INSTALL_ID" "$START_DECISION" "$MANAGER_PID" || exit 1
    exit 0
    ;;
  12) recover_interrupted_lifecycle ;;
  10) ;;
  *) echo "✗ Cannot establish NanoClaw Host status (control exit $HOST_STATUS)." >&2; exit "$HOST_STATUS" ;;
esac

if is_managed_decision "$START_DECISION" && [ "$MANAGER_PID" -gt 0 ]; then
  echo "NanoClaw is starting under $START_DECISION (PID: $MANAGER_PID)."
  MANAGED_WAIT_STATUS=0
  wait_for_ready "$MANAGER_PID" \
    "$([ "$START_DECISION" = launchd-loaded ] && printf '%s' "$LAUNCHD_LOG" || printf '%s' "$LOG")" \
    "$([ "$START_DECISION" = launchd-loaded ] && printf '%s' "$LAUNCHD_ERR" || printf '%s' "$ERR")" || MANAGED_WAIT_STATUS=$?
  case "$MANAGED_WAIT_STATUS" in
    0) ;;
    10) reenter_after_departed_host ;;
    12) recover_interrupted_lifecycle ;;
    *) exit "$MANAGED_WAIT_STATUS" ;;
  esac
  recheck_start_state "$INSTALL_ID" "$START_DECISION" "$MANAGER_PID" || exit 1
  exit 0
fi

mkdir -p "$LOG_DIR"

PORT_PID=$(port_owner_pid "$CREDENTIAL_PROXY_PORT")
if [ -n "$PORT_PID" ]; then
  echo "✗ Port $CREDENTIAL_PROXY_PORT is occupied by another process (PID: $PORT_PID)." >&2
  exit 1
fi

if [ "$START_DECISION" = launchd-loaded ] || [ "$START_DECISION" = launchd-unloaded ]; then
  recheck_start_state "$INSTALL_ID" "$START_DECISION" "$MANAGER_PID" || exit 1
  ATTEMPT_KIND=launchd
  ATTEMPT_DECISION=launchd-loaded
  ATTEMPT_PREVIOUS_DECISION="$START_DECISION"
  MANAGER_START_STATUS=0
  if [ "$START_DECISION" = launchd-loaded ]; then
    LAUNCHD_TARGET="gui/$(id -u)/$LABEL"
    launchctl kickstart "$LAUNCHD_TARGET" || MANAGER_START_STATUS=$?
    echo "NanoClaw launchd job started (label: $LABEL)."
  else
    launchctl bootstrap "gui/$(id -u)" "$PLIST" || MANAGER_START_STATUS=$?
    echo "NanoClaw spawned via launchd. Logs: $LAUNCHD_LOG"
    # A freshly bootstrapped RunAtLoad job can sit queued forever without
    # ever spawning ("pended nondemand spawn = speculative", runs = 0 in
    # `launchctl print`) when it is re-bootstrapped inside the plist's
    # ThrottleInterval. kickstart is a demand spawn and a no-op when
    # bootstrap already spawned the job.
    if [ "$MANAGER_START_STATUS" -eq 0 ]; then
      launchctl kickstart "gui/$(id -u)/$LABEL" || true
    fi
  fi
  if [ "$MANAGER_START_STATUS" -ne 0 ]; then
    cleanup_failed_start "launchd start command failed after the launch attempt" || true
    exit 1
  fi
  if ! wait_for_manager_pid launchd-loaded "$START_DECISION"; then
    cleanup_failed_start "launchd did not publish a manager PID" || true
    exit 1
  fi
  ATTEMPT_PID="$MANAGER_PID"
  if ! wait_for_ready "$MANAGER_PID" "$LAUNCHD_LOG" "$LAUNCHD_ERR"; then
    cleanup_failed_start "launchd Host did not become ready" || true
    exit 1
  fi
  if ! recheck_start_state "$INSTALL_ID" launchd-loaded "$MANAGER_PID"; then
    cleanup_failed_start "final launchd supervisor validation failed" || true
    exit 1
  fi
  exit 0
fi

# Restart=on-failure leaves the Host stopped after its exit 0 while crashes
# still restart.
if [ "$START_DECISION" = systemd-user ] || [ "$START_DECISION" = systemd-system ]; then
  if ! command -v systemctl >/dev/null 2>&1; then
    echo "✗ $UNIT_NAME exists, but systemctl is unavailable." >&2
    exit 1
  fi
  recheck_start_state "$INSTALL_ID" "$START_DECISION" "$MANAGER_PID" || exit 1
  ATTEMPT_KIND=systemd
  ATTEMPT_DECISION="$START_DECISION"
  ATTEMPT_PREVIOUS_DECISION="$START_DECISION"
  MANAGER_START_STATUS=0
  run_systemctl start "$UNIT_NAME" || MANAGER_START_STATUS=$?
  echo "NanoClaw spawned via systemd (${START_DECISION#systemd-} service). Logs: $LOG"
  if [ "$MANAGER_START_STATUS" -ne 0 ]; then
    cleanup_failed_start "systemd start command failed after the launch attempt" || true
    exit 1
  fi
  if ! wait_for_manager_pid "$START_DECISION"; then
    cleanup_failed_start "systemd did not publish a manager PID" || true
    exit 1
  fi
  ATTEMPT_PID="$MANAGER_PID"
  if ! wait_for_ready "$MANAGER_PID"; then
    cleanup_failed_start "systemd Host did not become ready" || true
    exit 1
  fi
  if ! recheck_start_state "$INSTALL_ID" "$START_DECISION" "$MANAGER_PID"; then
    cleanup_failed_start "final systemd supervisor validation failed" || true
    exit 1
  fi
  exit 0
fi

if [ "$START_DECISION" != none ]; then
  echo "✗ Compiled supervisor preflight returned an unknown decision: $START_DECISION" >&2
  exit 1
fi

# XPC_SERVICE_NAME leaks into the child when launched from Terminal.app and
# confuses some macOS frameworks.
unset XPC_SERVICE_NAME 2>/dev/null || true
ulimit -n 10240 2>/dev/null || true
echo "NanoClaw fd soft limit: $(ulimit -n)"
# `nohup` ignores terminal hangup but does not create a new session, and
# callers such as CI or agent command runners may kill the whole invoking
# process group after this script returns.
PYTHON3_BIN="$(command -v python3 || true)"
NOHUP_BIN="$(command -v nohup || true)"
recheck_start_state "$INSTALL_ID" "$START_DECISION" "$MANAGER_PID" || exit 1
ATTEMPT_KIND=bare
ATTEMPT_DECISION=none
SPAWN_STATUS=0
if [ -n "$PYTHON3_BIN" ] && [ -n "$NOHUP_BIN" ]; then
  PID=$("$PYTHON3_BIN" - "$NOHUP_BIN" "$NODE" "$ENTRY" "$PROJECT_ROOT" "$LOG" "$ERR" "$INSTALL_ID" <<'PY'
import os
import subprocess
import sys

nohup, node, entry, root, log_path, err_path, install_id = sys.argv[1:]
environment = os.environ.copy()
environment["NANOCLAW_INSTALL_ID"] = install_id
with open(log_path, "ab", buffering=0) as stdout, open(err_path, "ab", buffering=0) as stderr:
    child = subprocess.Popen(
        [nohup, node, entry],
        cwd=root,
        env=environment,
        stdin=subprocess.DEVNULL,
        stdout=stdout,
        stderr=stderr,
        start_new_session=True,
        close_fds=True,
    )
print(child.pid)
PY
  ) || SPAWN_STATUS=$?
else
  NANOCLAW_INSTALL_ID="$INSTALL_ID" nohup "$NODE" "$ENTRY" >> "$LOG" 2>> "$ERR" &
  PID=$!
fi
case "${PID:-}" in
  ''|*[!0-9]*|0) ATTEMPT_PID=0 ;;
  *) ATTEMPT_PID="$PID" ;;
esac
if [ "$SPAWN_STATUS" -ne 0 ] || [ "$ATTEMPT_PID" -le 0 ]; then
  cleanup_failed_start "detached Host spawn failed after the launch attempt" || true
  exit 1
fi
echo "NanoClaw spawned (PID: $PID). Logs: $LOG"
if ! wait_for_ready "$PID"; then
  cleanup_failed_start "detached Host did not become ready" || true
  exit 1
fi
if ! recheck_start_state "$INSTALL_ID" none 0; then
  cleanup_failed_start "final detached supervisor validation failed" || true
  exit 1
fi
