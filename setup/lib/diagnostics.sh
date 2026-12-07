
# shellcheck source=../../scripts/lib/state-root.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/../.." && pwd)/scripts/lib/state-root.sh"


ph_install_id() {
  local root="${NANOCLAW_PROJECT_ROOT:-${PROJECT_ROOT:-$PWD}}"
  local state_root
  state_root=$(nanoclaw_state_root "$root") || return 1
  local f="$state_root/install-id"
  local uuid_re='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

  if [ -e "$f" ]; then
    local existing bytes
    existing=$(cat "$f" 2>/dev/null) || return 1
    bytes=$(wc -c < "$f" 2>/dev/null | tr -d '[:space:]') || return 1
    [ "${#existing}" -eq 36 ] || return 1
    { [ "$bytes" = 36 ] || [ "$bytes" = 37 ]; } || return 1
    printf '%s\n' "$existing" | LC_ALL=C grep -Eq "$uuid_re" || return 1
    printf '%s' "$existing"
    return 0
  fi

  mkdir -p "$(dirname "$f")" 2>/dev/null || return 1
  local id
  id=$(uuidgen 2>/dev/null || cat /proc/sys/kernel/random/uuid 2>/dev/null || true)
  id=$(printf '%s' "$id" | tr 'A-Z' 'a-z')
  printf '%s\n' "$id" | LC_ALL=C grep -Eq "$uuid_re" || return 1

  # Hard-linking a temporary file into place is an atomic create-if-absent
  # operation on macOS and Linux.
  local tmp
  tmp=$(umask 077 && mktemp "${f}.tmp.XXXXXX") 2>/dev/null || return 1
  (umask 077 && printf '%s' "$id" > "$tmp") 2>/dev/null || {
    rm -f -- "$tmp"
    return 1
  }
  if ln "$tmp" "$f" 2>/dev/null; then
    chmod 600 "$f" 2>/dev/null || true
  fi
  rm -f "$tmp"

  local installed bytes
  installed=$(cat "$f" 2>/dev/null) || return 1
  bytes=$(wc -c < "$f" 2>/dev/null | tr -d '[:space:]') || return 1
  [ "${#installed}" -eq 36 ] || return 1
  { [ "$bytes" = 36 ] || [ "$bytes" = 37 ]; } || return 1
  printf '%s\n' "$installed" | LC_ALL=C grep -Eq "$uuid_re" || return 1
  printf '%s' "$installed"
}

ph_event() {
  ph_install_id >/dev/null || {
    printf '%s\n' 'NanoClaw setup could not create or validate data/install-id.' >&2
    return 1
  }
}
