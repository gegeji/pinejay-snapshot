#!/usr/bin/env bash

nanoclaw_run_channel_install() {
  local channel=${1:?channel is required}
  local mode=${2:?install or add mode is required}
  shift 2
  local persist_args=() preflight='' worker_result='' already=false status_type='' node_path=''
  if [[ "$mode" == add ]]; then
    persist_args=(--persist-env)
  elif [[ "$mode" != install ]]; then
    printf 'ERROR: unsupported channel entry mode: %s\n' "$mode" >&2
    return 1
  fi
  status_type=$(printf '%s_%s' "$mode" "$channel" | tr '[:lower:]-' '[:upper:]_')
  node_path=$(command -v node || true)
  if [[ "$node_path" != /* || ! -x "$node_path" ]]; then
    printf '%s\n' 'ERROR: an absolute executable Node path is required for channel maintenance.' >&2
    return 1
  fi

  nanoclaw_channel_status() {
    local status=$1 error=${2:-} username=${3:-}
    printf '=== NANOCLAW SETUP: %s ===\n' "$status_type"
    printf 'STATUS: %s\n' "$status"
    printf 'ADAPTER_ALREADY_INSTALLED: %s\n' "$already"
    [[ -n "$username" ]] && printf 'BOT_USERNAME: %s\n' "$username"
    [[ -n "$error" ]] && printf 'ERROR: %s\n' "$error"
    printf '=== END ===\n'
  }

  if ! preflight=$("$node_path" --import tsx scripts/install-channel.ts \
    --project-root "$PROJECT_ROOT" --channel "$channel" --preflight "${persist_args[@]}"); then
    nanoclaw_channel_status failed "channel install preflight failed"
    return 1
  fi
  if [[ "$preflight" == installed ]]; then
    already=true
    if [[ "$mode" == install ]]; then
      nanoclaw_channel_status already-installed
      return 0
    fi
  elif [[ "$preflight" != absent ]]; then
    nanoclaw_channel_status failed "unexpected channel install preflight result: $preflight"
    return 1
  fi

  if ! bash "$PROJECT_ROOT/stop.sh" >&2; then
    nanoclaw_channel_status failed "verified Host stop failed"
    return 1
  fi
  if ! "$node_path" --import tsx scripts/install-channel.ts \
    --project-root "$PROJECT_ROOT" --channel "$channel" --maintenance-operation "${persist_args[@]}" >&2; then
    nanoclaw_channel_status failed "protected channel transaction failed"
    return 1
  fi
  if ! worker_result=$("$node_path" --import tsx scripts/install-channel.ts \
    --project-root "$PROJECT_ROOT" --channel "$channel" --preflight "${persist_args[@]}"); then
    nanoclaw_channel_status failed "post-transaction channel verification failed"
    return 1
  fi
  if [[ "$worker_result" != installed ]]; then
    nanoclaw_channel_status failed "unexpected post-transaction state: $worker_result"
    return 1
  fi

  if [[ "$mode" == add ]]; then
    if ! bash start.sh >&2; then
      nanoclaw_channel_status failed "bash start.sh failed after committed channel transaction"
      return 1
    fi
    sleep 5
    if [[ "$channel" == telegram ]]; then
      local info='' username=''
      info=$(curl -fsS --max-time 8 \
        "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getMe" 2>/dev/null || true)
      if [[ "$info" == *'"ok":true'* ]]; then
        username=$(printf '%s' "$info" | sed -nE 's/.*"username":"([^"]+)".*/\1/p')
      fi
      nanoclaw_channel_status success '' "$username"
      return 0
    fi
    nanoclaw_channel_status success
    return 0
  fi

  nanoclaw_channel_status installed
}
