#!/usr/bin/env bash

NANOCLAW_LIFECYCLE_LEASE_PID=''
NANOCLAW_LIFECYCLE_LEASE_DIR=''
NANOCLAW_LIFECYCLE_ASSERT_ROOT=''
NANOCLAW_LIFECYCLE_FUNCTRACE_WAS_SET=''
NANOCLAW_LIFECYCLE_HELPER_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
NANOCLAW_LIFECYCLE_NODE="${NANOCLAW_LIFECYCLE_NODE:-}"
source "$NANOCLAW_LIFECYCLE_HELPER_ROOT/setup/lib/diagnostics.sh"

nanoclaw_resolve_lifecycle_node() {
  local project_root=${1:?project root is required}
  local pinned_version='' pinned_dir=''
  if [[ -n "$NANOCLAW_LIFECYCLE_NODE" ]]; then
    [[ -x "$NANOCLAW_LIFECYCLE_NODE" ]] || {
      printf 'ERROR: NANOCLAW_LIFECYCLE_NODE is not executable: %s\n' "$NANOCLAW_LIFECYCLE_NODE" >&2
      return 1
    }
    return 0
  fi
  if [[ -f "$project_root/.nvmrc" ]]; then
    pinned_version=$(tr -cd '0-9.' < "$project_root/.nvmrc")
    if [[ -n "$pinned_version" && -d "$HOME/.nvm/versions/node" ]]; then
      pinned_dir=$(ls -d "$HOME/.nvm/versions/node/v${pinned_version}"* 2>/dev/null | sort -V | tail -1 || true)
      if [[ -n "$pinned_dir" && -x "$pinned_dir/bin/node" ]]; then
        NANOCLAW_LIFECYCLE_NODE="$pinned_dir/bin/node"
        return 0
      fi
    fi
  fi
  NANOCLAW_LIFECYCLE_NODE=$(command -v node || true)
  if [[ -z "$NANOCLAW_LIFECYCLE_NODE" || ! -x "$NANOCLAW_LIFECYCLE_NODE" ]]; then
    printf '%s\n' 'ERROR: node is required to hold the Host maintenance lease.' >&2
    return 1
  fi
}

nanoclaw_release_lifecycle_build() {
  local release_status=0 holder_status=0 holder_pid=''
  trap - DEBUG
  if [[ "${NANOCLAW_LIFECYCLE_FUNCTRACE_WAS_SET:-0}" != 1 ]]; then
    set +o functrace
  fi
  NANOCLAW_LIFECYCLE_FUNCTRACE_WAS_SET=''
  NANOCLAW_LIFECYCLE_ASSERT_ROOT=''
  if [[ -n "${NANOCLAW_LIFECYCLE_LEASE_PID:-}" ]]; then
    holder_pid=$NANOCLAW_LIFECYCLE_LEASE_PID
    if kill -0 "$holder_pid" 2>/dev/null; then
      if ! kill -TERM "$holder_pid" 2>/dev/null; then
        release_status=1
      fi
    else
      release_status=1
    fi
    if wait "$holder_pid" 2>/dev/null; then
      holder_status=0
    else
      holder_status=$?
      release_status=1
    fi
    NANOCLAW_LIFECYCLE_LEASE_PID=''
  fi
  if [[ -n "${NANOCLAW_LIFECYCLE_LEASE_DIR:-}" ]]; then
    rm -f -- "$NANOCLAW_LIFECYCLE_LEASE_DIR/ready.json"
    rm -f -- "$NANOCLAW_LIFECYCLE_LEASE_DIR/expected-owner.json"
    rm -f -- "$NANOCLAW_LIFECYCLE_LEASE_DIR/expected-lock-generation"
    rmdir -- "$NANOCLAW_LIFECYCLE_LEASE_DIR" 2>/dev/null || true
    NANOCLAW_LIFECYCLE_LEASE_DIR=''
  fi
  trap - EXIT HUP INT TERM
  if [[ "$release_status" -ne 0 ]]; then
    printf 'ERROR: Host maintenance lease holder exited unexpectedly (status %s); refusing to continue.\n' "$holder_status" >&2
    return 1
  fi
}

nanoclaw_lifecycle_lock_generation() {
  local lock_dir=${1:?lock directory is required}
  local identity='' kind=''
  # macOS and GNU stat spell the device/inode format differently.
  if identity=$(stat -f '%HT:%d:%i' "$lock_dir" 2>/dev/null); then
    kind=${identity%%:*}
    [[ "$kind" == 'Directory' ]] || return 1
    printf '%s\n' "${identity#*:}"
  else
    identity=$(stat -c '%F:%d:%i' -- "$lock_dir") || return 1
    kind=${identity%%:*}
    [[ "$kind" == 'directory' ]] || return 1
    printf '%s\n' "${identity#*:}"
  fi
}

nanoclaw_assert_lifecycle_build() {
  local project_root=${1:?project root is required}
  local expected_owner="${NANOCLAW_LIFECYCLE_LEASE_DIR:-}/expected-owner.json"
  local expected_generation="${NANOCLAW_LIFECYCLE_LEASE_DIR:-}/expected-lock-generation"
  local state_root
  state_root=$(nanoclaw_state_root "$project_root") || return 1
  local recorded_owner="$state_root/host-runtime.lock/owner.json"
  local recorded_generation=''
  if [[ -z "${NANOCLAW_LIFECYCLE_LEASE_PID:-}" ]] || \
     ! kill -0 "$NANOCLAW_LIFECYCLE_LEASE_PID" 2>/dev/null; then
    printf '%s\n' 'ERROR: Host maintenance lease holder is not running; refusing the next mutation step.' >&2
    return 1
  fi
  if [[ ! -f "$expected_generation" ]] || \
     ! recorded_generation=$(nanoclaw_lifecycle_lock_generation "$state_root/host-runtime.lock") || \
     [[ "$recorded_generation" != "$(<"$expected_generation")" ]]; then
    printf '%s\n' 'ERROR: Host maintenance lock directory generation changed; refusing the next mutation step.' >&2
    return 1
  fi
  if [[ ! -f "$expected_owner" || ! -f "$recorded_owner" ]] || \
     ! cmp -s -- "$expected_owner" "$recorded_owner"; then
    printf '%s\n' 'ERROR: Host maintenance lock ownership changed; refusing the next mutation step.' >&2
    return 1
  fi
}

nanoclaw_abort_lifecycle_build() {
  nanoclaw_release_lifecycle_build || true
  exit 130
}

nanoclaw_acquire_lifecycle_build() {
  local project_root=${1:?project root is required}
  local attempt ready_file ready_identity
  nanoclaw_resolve_lifecycle_node "$project_root" || return 1
  NANOCLAW_LIFECYCLE_LEASE_DIR=$(mktemp -d "${TMPDIR:-/tmp}/nanoclaw-build-lease.XXXXXX")
  ready_file="$NANOCLAW_LIFECYCLE_LEASE_DIR/ready.json"
  (
    cd "$NANOCLAW_LIFECYCLE_HELPER_ROOT"
    exec env -u NODE_OPTIONS -u NODE_PATH -u BASH_ENV -u ENV \
      "$NANOCLAW_LIFECYCLE_NODE" --import tsx \
      "$NANOCLAW_LIFECYCLE_HELPER_ROOT/scripts/hold-host-maintenance.ts" \
      --project-root "$project_root" --ready-file "$ready_file" --owner-pid "$$"
  ) &
  NANOCLAW_LIFECYCLE_LEASE_PID=$!
  for attempt in {1..100}; do
    if [[ -f "$ready_file" ]]; then
      if ! ready_identity=$(env -u NODE_OPTIONS -u NODE_PATH -u BASH_ENV -u ENV \
        "$NANOCLAW_LIFECYCLE_NODE" -e \
        'const fs=require("fs");const value=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(`${value.holderPid}:${value.ownerPid}:${value.identity?.pid}`)' \
        "$ready_file"); then
        printf '%s\n' 'ERROR: Host maintenance holder published unreadable identity.' >&2
        nanoclaw_release_lifecycle_build || true
        return 1
      fi
      if [[ "$ready_identity" != "$NANOCLAW_LIFECYCLE_LEASE_PID:$$:$$" ]] || \
         ! kill -0 "$NANOCLAW_LIFECYCLE_LEASE_PID" 2>/dev/null; then
        printf '%s\n' 'ERROR: Host maintenance holder identity does not match the direct child and installer.' >&2
        nanoclaw_release_lifecycle_build || true
        return 1
      fi
      trap nanoclaw_release_lifecycle_build EXIT
      trap nanoclaw_abort_lifecycle_build HUP INT TERM
      NANOCLAW_LIFECYCLE_ASSERT_ROOT="$project_root"
      # A DEBUG trap runs before every simple command; functrace makes functions,
      # command substitutions and subshells inherit it.
      if [[ $- == *T* ]]; then
        NANOCLAW_LIFECYCLE_FUNCTRACE_WAS_SET=1
      else
        NANOCLAW_LIFECYCLE_FUNCTRACE_WAS_SET=0
      fi
      set -o functrace
      trap 'nanoclaw_assert_lifecycle_build "$NANOCLAW_LIFECYCLE_ASSERT_ROOT"' DEBUG
      return 0
    fi
    if ! kill -0 "$NANOCLAW_LIFECYCLE_LEASE_PID" 2>/dev/null; then
      printf '%s\n' 'ERROR: Could not acquire the Host maintenance lease; refusing source/build mutation.' >&2
      nanoclaw_release_lifecycle_build || true
      return 1
    fi
    sleep 0.05
  done
  printf '%s\n' 'ERROR: Timed out acquiring the Host maintenance lease.' >&2
  nanoclaw_release_lifecycle_build
  return 1
}

nanoclaw_prepare_lifecycle_build() {
  local project_root=${1:?project root is required}
  if [[ "${NANOCLAW_PRIVATE_MAINTENANCE:-0}" != 1 ]]; then
    local operation=${2:?fixed lifecycle operation is required before entering private maintenance}
    shift 2
    [[ "$#" -eq 0 ]] || {
      printf '%s\n' 'ERROR: lifecycle maintenance operations do not accept arbitrary script arguments.' >&2
      return 1
    }
    case "$operation" in
      add-whatsapp|install-whatsapp) ;;
      *)
        printf 'ERROR: unsupported lifecycle maintenance operation: %s\n' "$operation" >&2
        return 1
        ;;
    esac
    nanoclaw_resolve_lifecycle_node "$project_root" || return 1
    exec env -u NODE_OPTIONS -u NODE_PATH -u BASH_ENV -u ENV \
      "$NANOCLAW_LIFECYCLE_NODE" --import tsx \
      "$NANOCLAW_LIFECYCLE_HELPER_ROOT/scripts/launch-host-maintenance-command.ts" \
      --project-root "$project_root" \
      --operation-json "{\"kind\":\"lifecycle-script\",\"operation\":\"$operation\"}"
  fi
  local host_entry="$project_root/dist/index.js"
  local control_entry="$project_root/dist/host-runtime/control-cli.js"
  local had_lifecycle_state=0

  local lifecycle_state_root
  lifecycle_state_root=$(nanoclaw_state_root "$project_root") || return 1
  if [[ -e "$host_entry" || -e "$control_entry" || -e "$lifecycle_state_root/install-id" || \
        -e "$lifecycle_state_root/host-runtime.lock" || -e "$lifecycle_state_root/host-ready.json" || \
        -e "$lifecycle_state_root/started-containers.json" ]]; then
    had_lifecycle_state=1
  fi

  if ! NANOCLAW_PROJECT_ROOT="$project_root" ph_install_id >/dev/null; then
    printf '%s\n' 'ERROR: Could not create or validate data/install-id; refusing source/build mutation.' >&2
    return 1
  fi

  if [[ -f "$control_entry" ]]; then
    printf '%s\n' 'Stopping the existing NanoClaw build before replacing dist/…' >&2
    if ! env -u NODE_OPTIONS -u NODE_PATH -u BASH_ENV -u ENV bash "$project_root/stop.sh" >&2; then
      printf '%s\n' 'ERROR: NanoClaw stop or stopped-state verification failed; refusing to overwrite dist/.' >&2
      return 1
    fi
    nanoclaw_acquire_lifecycle_build "$project_root"
    return $?
  fi

  if [[ "$had_lifecycle_state" -eq 1 ]]; then
    printf '%s\n' 'Running the Stage 4d -> 4e zero-state proof before replacing dist/…' >&2
    if ! env -u NODE_OPTIONS -u NODE_PATH -u BASH_ENV -u ENV bash "$project_root/stop.sh" >&2; then
      printf '%s\n' 'ERROR: Stage 4d -> 4e zero-state proof failed; refusing source/build mutation.' >&2
      return 1
    fi
    nanoclaw_acquire_lifecycle_build "$project_root"
    return $?
  fi

  printf '%s\n' 'Fresh install: no outgoing NanoClaw build to stop.' >&2
  nanoclaw_acquire_lifecycle_build "$project_root"
}
