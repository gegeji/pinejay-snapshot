#!/bin/bash
#
# Start/stop a local llama.cpp server for Gemma-4-26B-A4B, exposing an
# OpenAI-compatible API on localhost:1234 so it can be plugged into a client's
# "Custom models and endpoints" picker (LM Studio slot — same /v1 protocol).
#
# Usage:
#   ./scripts/gemma4-server.sh start     # launch (idempotent) + wait for /health
#   ./scripts/gemma4-server.sh stop      # graceful TERM, then KILL
#   ./scripts/gemma4-server.sh restart
#   ./scripts/gemma4-server.sh status
#
# Why these flags:
#   -c 204800     200k context. Agentic clients (Junie/Cline) send ~24k-token
#                 requests on the very first turn; 8k gets rejected with
#                 "request exceeds context size". Model trained to 262k.
#   --parallel 1  dedicate the whole context to one client.
#   -fa on        flash attention; with gemma sliding-window attention this
#                 keeps KV tiny (200k ctx => ~22GB RSS, vs 18.6GB at 8k).
#   --jinja       gemma-4 chat template (required, else empty/garbled output).
#
# Environment overrides:
#   GEMMA4_BIN GEMMA4_MODEL GEMMA4_PORT GEMMA4_CTX GEMMA4_NGL GEMMA4_HOST GEMMA4_ALIAS

set -euo pipefail

GEMMA4_BIN="${GEMMA4_BIN:-llama-server}"
GEMMA4_MODEL="${GEMMA4_MODEL:-}"
GEMMA4_HOST="${GEMMA4_HOST:-127.0.0.1}"
GEMMA4_PORT="${GEMMA4_PORT:-1234}"
GEMMA4_CTX="${GEMMA4_CTX:-204800}"
GEMMA4_NGL="${GEMMA4_NGL:-99}"
GEMMA4_ALIAS="${GEMMA4_ALIAS:-gemma-4-26b-a4b-it}"

LOG_FILE="${TMPDIR:-/tmp}/gemma4-llama-server.log"
PID_FILE="${TMPDIR:-/tmp}/gemma4-llama-server.pid"

log() { echo "[gemma4] $*"; }
err() { echo "[gemma4] error: $*" >&2; }

find_pid() {
  local pid=""
  if [[ -f "$PID_FILE" ]]; then
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      echo "$pid"; return 0
    fi
  fi
  pid="$(lsof -nP -iTCP:"$GEMMA4_PORT" -sTCP:LISTEN -t 2>/dev/null | head -1 || true)"
  if [[ -n "$pid" ]]; then
    case "$(ps -o comm= -p "$pid" 2>/dev/null || true)" in
      *llama-server*) echo "$pid"; return 0 ;;
    esac
  fi
  return 1
}

health_code() {
  curl -s -o /dev/null -w '%{http_code}' --max-time 3 \
    "http://${GEMMA4_HOST}:${GEMMA4_PORT}/health" 2>/dev/null || true
}

rss_gb() {
  local pid="$1"
  ps -o rss= -p "$pid" 2>/dev/null | awk '{printf "%.1f GB", $1/1048576}'
}

cmd_start() {
  if pid="$(find_pid)"; then
    log "already running (PID $pid) on ${GEMMA4_HOST}:${GEMMA4_PORT} — nothing to do"
    return 0
  fi
  GEMMA4_BIN="$(command -v "$GEMMA4_BIN" || true)"
  [[ -x "$GEMMA4_BIN" ]]   || { err "llama-server not found/executable: $GEMMA4_BIN (override GEMMA4_BIN)"; return 1; }
  [[ -f "$GEMMA4_MODEL" ]] || { err "model gguf not found: $GEMMA4_MODEL (override GEMMA4_MODEL)"; return 1; }

  log "starting: ctx=${GEMMA4_CTX} ngl=${GEMMA4_NGL} port=${GEMMA4_PORT}"
  : > "$LOG_FILE"
  nohup "$GEMMA4_BIN" \
    -m "$GEMMA4_MODEL" \
    --host "$GEMMA4_HOST" --port "$GEMMA4_PORT" \
    -c "$GEMMA4_CTX" --parallel 1 -ngl "$GEMMA4_NGL" -fa on \
    --jinja --alias "$GEMMA4_ALIAS" \
    >> "$LOG_FILE" 2>&1 &
  local pid=$!
  disown
  echo "$pid" > "$PID_FILE"
  log "launched PID $pid (log: $LOG_FILE) — waiting for model load..."

  for _ in $(seq 1 150); do
    if ! kill -0 "$pid" 2>/dev/null; then
      err "server died during load. last log lines:"
      tail -25 "$LOG_FILE" >&2
      rm -f "$PID_FILE"
      return 1
    fi
    if [[ "$(health_code)" == "200" ]]; then
      log "READY on http://${GEMMA4_HOST}:${GEMMA4_PORT}  (model: ${GEMMA4_ALIAS}, RSS $(rss_gb "$pid"))"
      log "model picker: use the LM Studio slot pointed at http://${GEMMA4_HOST}:${GEMMA4_PORT}"
      return 0
    fi
    sleep 2
  done
  err "timed out waiting for /health (still loading?). check: $LOG_FILE"
  return 1
}

cmd_stop() {
  if ! pid="$(find_pid)"; then
    log "not running"
    rm -f "$PID_FILE"
    return 0
  fi
  log "stopping PID $pid (SIGTERM)..."
  kill "$pid" 2>/dev/null || true
  # llama-server only checks its signal flag inside the request loop; when idle
  # it's blocked in accept() and won't honor TERM. Give it a brief grace, then
  # SIGKILL — safe because this is a stateless inference server (no state to flush).
  for _ in $(seq 1 5); do
    kill -0 "$pid" 2>/dev/null || { log "stopped"; rm -f "$PID_FILE"; return 0; }
    sleep 1
  done
  log "idle (SIGTERM not honored) — sending SIGKILL"
  kill -9 "$pid" 2>/dev/null || true
  rm -f "$PID_FILE"
  log "killed"
}

cmd_status() {
  if pid="$(find_pid)"; then
    local code; code="$(health_code)"
    log "running: PID $pid  RSS $(rss_gb "$pid")  health=${code:-?}  ctx=${GEMMA4_CTX}"
    log "endpoint: http://${GEMMA4_HOST}:${GEMMA4_PORT}/v1  (model: ${GEMMA4_ALIAS})"
  else
    log "not running"
    return 1
  fi
}

case "${1:-}" in
  start)   cmd_start ;;
  stop)    cmd_stop ;;
  restart) cmd_stop; cmd_start ;;
  status)  cmd_status ;;
  *) echo "usage: $0 {start|stop|restart|status}" >&2; exit 2 ;;
esac
