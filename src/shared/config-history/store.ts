import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { rehearsalConfigRoot } from '../runtime/rehearsal-mode.js';
import { readStorageRootsConfig, storageHomeDir } from '../storage/roots-config.js';

export const HISTORY_REF = 'refs/heads/main';

export class ConfigHistoryError extends Error {
  readonly name = 'ConfigHistoryError';
}

export function defaultHistoryDir(home: string = os.homedir()): string {
  const rehearsal = rehearsalConfigRoot();
  if (rehearsal) return path.join(path.dirname(rehearsal), 'config.git');
  if (process.platform !== 'darwin') return path.join(home, '.nanoclaw', 'config.git');
  const configRoot =
    process.env.NANOCLAW_CONFIG_ROOT ??
    readStorageRootsConfig(home)?.configRoot ??
    path.join(storageHomeDir(home), 'config');
  return path.join(path.dirname(configRoot), 'config.git');
}

function gitEnv(gitDir: string, indexFile: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  env.GIT_DIR = gitDir;
  env.GIT_INDEX_FILE = indexFile;
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_AUTHOR_NAME = 'NanoClaw';
  env.GIT_AUTHOR_EMAIL = 'nanoclaw@localhost';
  env.GIT_COMMITTER_NAME = 'NanoClaw';
  env.GIT_COMMITTER_EMAIL = 'nanoclaw@localhost';
  return env;
}

function git(gitDir: string, indexFile: string, args: string[], input?: Buffer): string {
  try {
    return execFileSync('git', args, {
      env: gitEnv(gitDir, indexFile),
      input,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    const stderr = (error as { stderr?: Buffer | string }).stderr;
    const detail = typeof stderr === 'string' ? stderr : stderr?.toString('utf8');
    throw new ConfigHistoryError(`git ${args[0]} failed in ${gitDir}: ${detail?.trim() || String(error)}`, {
      cause: error,
    });
  }
}

export function ensureHistoryStore(gitDir: string): boolean {
  if (fs.existsSync(path.join(gitDir, 'HEAD'))) return false;
  fs.mkdirSync(path.dirname(gitDir), { recursive: true, mode: 0o700 });
  execFileSync('git', ['init', '--bare', '--initial-branch=main', gitDir], { stdio: 'pipe' });
  fs.chmodSync(gitDir, 0o700);
  return true;
}

export interface HistoryEntry {
  historyPath: string;
  content: Buffer;
}

export interface CommitAttribution {
  source: string;
  sessionIds: readonly string[];
  summary: string;
}

export interface CommitResult {
  commit: string;
  changed: boolean;
}

export function commitHistoryEntries(
  gitDir: string,
  entries: readonly HistoryEntry[],
  attribution: CommitAttribution,
): CommitResult {
  if (entries.length === 0) throw new ConfigHistoryError('Refusing to commit an empty entry set');

  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.historyPath)) {
      throw new ConfigHistoryError(`Duplicate history path in one commit: ${entry.historyPath}`);
    }
    seen.add(entry.historyPath);
  }

  ensureHistoryStore(gitDir);

  const indexFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-confighist-')), 'index');

  try {
    let parent: string | null = null;
    try {
      parent = git(gitDir, indexFile, ['rev-parse', '--verify', `${HISTORY_REF}^{commit}`]);
    } catch {
      parent = null;
    }

    if (parent) git(gitDir, indexFile, ['read-tree', parent]);

    for (const entry of entries) {
      const blob = git(gitDir, indexFile, ['hash-object', '-w', '--stdin'], entry.content);
      git(gitDir, indexFile, ['update-index', '--add', '--cacheinfo', `100644,${blob},${entry.historyPath}`]);
    }

    const tree = git(gitDir, indexFile, ['write-tree']);
    if (parent) {
      const parentTree = git(gitDir, indexFile, ['rev-parse', `${parent}^{tree}`]);
      if (parentTree === tree) return { commit: parent, changed: false };
    }

    const message = [
      attribution.summary,
      '',
      `source: ${attribution.source}`,
      `sessions: ${attribution.sessionIds.length > 0 ? attribution.sessionIds.join(',') : 'none'}`,
    ].join('\n');

    const commitArgs = ['commit-tree', tree, '-m', message];
    if (parent) commitArgs.push('-p', parent);
    const commit = git(gitDir, indexFile, commitArgs);

    git(gitDir, indexFile, parent ? ['update-ref', HISTORY_REF, commit, parent] : ['update-ref', HISTORY_REF, commit]);
    return { commit, changed: true };
  } finally {
    fs.rmSync(path.dirname(indexFile), { recursive: true, force: true });
  }
}

export function readHistoryEntry(gitDir: string, historyPath: string): Buffer | null {
  if (!fs.existsSync(path.join(gitDir, 'HEAD'))) return null;
  const indexFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-confighist-')), 'index');
  try {
    try {
      git(gitDir, indexFile, ['rev-parse', '--verify', `${HISTORY_REF}^{commit}`]);
    } catch {
      return null;
    }
    try {
      const out = execFileSync('git', ['cat-file', 'blob', `${HISTORY_REF}:${historyPath}`], {
        env: gitEnv(gitDir, indexFile),
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      return Buffer.from(out);
    } catch {
      return null;
    }
  } finally {
    fs.rmSync(path.dirname(indexFile), { recursive: true, force: true });
  }
}

export function listHistoryPaths(gitDir: string): string[] {
  if (!fs.existsSync(path.join(gitDir, 'HEAD'))) return [];
  const indexFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-confighist-')), 'index');
  try {
    try {
      git(gitDir, indexFile, ['rev-parse', '--verify', `${HISTORY_REF}^{commit}`]);
    } catch {
      return [];
    }
    const out = git(gitDir, indexFile, ['ls-tree', '-r', '--name-only', HISTORY_REF]);
    return out === '' ? [] : out.split('\n');
  } finally {
    fs.rmSync(path.dirname(indexFile), { recursive: true, force: true });
  }
}
