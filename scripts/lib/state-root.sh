#!/bin/sh
# Resolve an installation's state directory the way the host does.
#
# Usage: nanoclaw_state_root <project_root>   → prints the directory
# Exit 1 (with a message on stderr) only when a declaration exists but cannot be
# read. A missing declaration resolves to "<project_root>/data".

nanoclaw_state_root() {
  nanoclaw_state_root_project="$1"
  if [ -z "$nanoclaw_state_root_project" ]; then
    printf '%s\n' 'ERROR: nanoclaw_state_root requires a project root.' >&2
    return 1
  fi
  nanoclaw_state_root_config="${HOME}/.config/nanoclaw/storage-roots.json"
  if [ "$(uname -s)" = Darwin ]; then
    nanoclaw_state_root_new="${HOME}/.config/pinejay/storage-roots.json"
    if { [ -e "$nanoclaw_state_root_new" ] || [ -L "$nanoclaw_state_root_new" ]; } &&
       { [ -e "$nanoclaw_state_root_config" ] || [ -L "$nanoclaw_state_root_config" ]; }; then
      printf '%s\n' 'ERROR: conflicting Pinejay and NanoClaw storage declarations.' >&2
      return 1
    fi
    if [ -e "$nanoclaw_state_root_new" ] || [ -L "$nanoclaw_state_root_new" ]; then
      nanoclaw_state_root_config="$nanoclaw_state_root_new"
    fi
  fi
  if [ ! -e "$nanoclaw_state_root_config" ] && [ ! -L "$nanoclaw_state_root_config" ]; then
    printf '%s\n' "${nanoclaw_state_root_project}/data"
    return 0
  fi
  nanoclaw_state_root_node="$(command -v node || true)"
  if [ -z "$nanoclaw_state_root_node" ]; then
    printf '%s\n' 'ERROR: Node.js is required to validate the storage declaration.' >&2
    return 1
  fi
  # Match roots-config.ts validation and canonical JSON hashing. Node uses the
  # same Unicode ordering and number serialization as the Host; Python does not.
  "$nanoclaw_state_root_node" --input-type=module - "$nanoclaw_state_root_config" "$nanoclaw_state_root_project" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
const [file, project] = process.argv.slice(2);
const physical = value => {
  try { return fs.realpathSync(value); } catch { return path.resolve(value); }
};
const canonical = value => {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, child]) => JSON.stringify(key) + ':' + canonical(child)).join(',') + '}';
  return JSON.stringify(value) ?? 'null';
};
try {
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!config || typeof config !== 'object' || config.formatVersion !== 1) throw new Error('invalid formatVersion');
  for (const key of ['installId', 'codeRoot', 'configRoot', 'stateRoot', 'workspaceRoot', 'cacheRoot', 'configHash']) {
    if (typeof config[key] !== 'string' || !config[key].trim()) throw new Error('missing ' + key);
  }
  if (config.mode !== undefined && config.mode !== 'rehearsal') throw new Error('unknown mode');
  if (config.rehearsalCheckout !== undefined && (config.mode !== 'rehearsal' ||
      typeof config.rehearsalCheckout !== 'string' || !path.isAbsolute(config.rehearsalCheckout))) {
    throw new Error('invalid rehearsalCheckout');
  }
  const { configHash, ...rest } = config;
  if (crypto.createHash('sha256').update(canonical(rest), 'utf8').digest('hex') !== configHash) {
    throw new Error('configHash does not match its contents');
  }
  const served = [physical(config.codeRoot)];
  if (config.mode === 'rehearsal' && config.rehearsalCheckout) served.push(physical(config.rehearsalCheckout));
  console.log(served.includes(physical(project)) ? path.resolve(config.stateRoot) : path.join(path.resolve(project), 'data'));
} catch (error) {
  console.error('ERROR: cannot read ' + file + ': ' + error.message);
  process.exitCode = 1;
}
NODE
}
