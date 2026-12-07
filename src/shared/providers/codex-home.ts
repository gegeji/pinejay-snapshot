import fs from 'node:fs';
import path from 'node:path';

import { log } from '../log.js';
import type { VolumeMount } from './provider-container-registry.js';

export const CODEX_CONTAINER_HOME = '/home/node/.codex';

export type CodexAuthMode = 'oauth' | 'proxy';

export const CODEX_OAUTH_OUTLET = 'codex-oauth';

const CODEX_DISABLED_FEATURE_LINES = [
  '',
  '# NanoClaw isolation gives every session its own CODEX_HOME; Codex assumes one per',
  '# machine. Leaving these on re-materializes an unused plugin marketplace per session.',
  '[features]',
  'plugins = false',
  'remote_plugin = false',
] as const;

export function codexAuthStoreDir(stateDir: string): string {
  return path.join(stateDir, 'codex-auth');
}

function removeSessionCredential(codexDir: string): void {
  try {
    fs.unlinkSync(path.join(codexDir, 'auth.json'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

export interface LegacyCodexLoginSweep {
  removed: number;
  skipped: number;
  failed: number;
}

function realSubdirectories(dir: string, summary: LegacyCodexLoginSweep): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) summary.skipped += 1;
    else if (entry.isDirectory()) found.push(path.join(dir, entry.name));
  }
  return found;
}

function sessionCodexDir(sessionDir: string): string | null | 'absent' {
  const codexDir = path.join(sessionDir, 'codex');
  const stat = fs.lstatSync(codexDir, { throwIfNoEntry: false });
  if (!stat) return 'absent';
  if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
  return path.relative(fs.realpathSync(sessionDir), fs.realpathSync(codexDir)) === 'codex' ? codexDir : null;
}

export function removeLegacySessionCodexLogins(v2SessionsDir: string): LegacyCodexLoginSweep {
  const summary: LegacyCodexLoginSweep = { removed: 0, skipped: 0, failed: 0 };
  for (const groupDir of realSubdirectories(v2SessionsDir, summary)) {
    for (const sessionDir of realSubdirectories(groupDir, summary)) {
      try {
        const codexDir = sessionCodexDir(sessionDir);
        if (codexDir === 'absent') continue;
        if (codexDir === null) {
          summary.skipped += 1;
          continue;
        }
        const copy = path.join(codexDir, 'auth.json');
        const stat = fs.lstatSync(copy, { throwIfNoEntry: false });
        if (!stat) continue;
        if (!stat.isFile() && !stat.isSymbolicLink()) {
          summary.skipped += 1;
          continue;
        }
        fs.unlinkSync(copy);
        summary.removed += 1;
      } catch {
        summary.failed += 1;
      }
    }
  }
  if (summary.removed > 0 || summary.skipped > 0 || summary.failed > 0) {
    log.info('codex: removed legacy session login copies', { ...summary });
  }
  return summary;
}

function writeNanoclawCodexConfig(codexDir: string, mode: CodexAuthMode, model: string | undefined): void {
  const lines = [
    '# Managed by NanoClaw. Do not mirror host ~/.codex/config.toml here.',
    '# Host Codex App config may contain UI-only or version-skewed fields.',
    `# NanoClaw auth mode: ${mode}`,
  ];
  if (model) lines.push(`model = ${JSON.stringify(model)}`);
  lines.push(...CODEX_DISABLED_FEATURE_LINES);
  fs.writeFileSync(path.join(codexDir, 'config.toml'), `${lines.join('\n')}\n`);
}

export function materializeCodexHome(
  sessionDir: string,
  options: { mode: CodexAuthMode; model?: string | undefined },
): VolumeMount[] {
  const codexDir = path.join(sessionDir, 'codex');
  fs.mkdirSync(codexDir, { recursive: true });
  removeSessionCredential(codexDir);
  writeNanoclawCodexConfig(codexDir, options.mode, options.model);
  return [{ hostPath: codexDir, containerPath: CODEX_CONTAINER_HOME, readonly: false }];
}
