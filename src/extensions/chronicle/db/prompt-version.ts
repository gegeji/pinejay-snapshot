import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function promptVersion(folder: string, file: string, groupsDir: string | null = promptGroupsDir): string | null {
  if (!groupsDir) return null;
  try {
    const content = fs.readFileSync(path.join(groupsDir, folder, file));
    return `${file}@${createHash('sha256').update(content).digest('hex').slice(0, 8)}`;
  } catch {
    return null;
  }
}

let promptGroupsDir: string | null = null;

export function setPromptGroupsDir(dir: string | null): void {
  promptGroupsDir = dir;
}

const CHECKER_PROMPTS: Record<string, { folder: string; file: string }> = {};

const inlinePrompts = new Map<string, string>();

export function registerInlinePrompt(key: string, label: string, text: string): void {
  inlinePrompts.set(key, `${label}@${createHash('sha256').update(text).digest('hex').slice(0, 8)}`);
}

export function inlinePromptVersion(key: string): string | null {
  return inlinePrompts.get(key) ?? null;
}

export function checkerPromptVersion(checker: string): string | null {
  const p = CHECKER_PROMPTS[checker];
  return p ? promptVersion(p.folder, p.file) : null;
}

export interface PromptFileStatus {
  file: string;
  codeHash: string | null;
  workspaceHash: string | null;
  action: 'installed' | 'unchanged' | 'replaced' | 'source-missing' | 'error';
  backup: string | null;
  errorType: string | null;
}

let lastSync: { syncedAt: string; files: PromptFileStatus[] } | null = null;

export function recordPromptSync(files: PromptFileStatus[], now: Date = new Date()): void {
  lastSync = { syncedAt: now.toISOString(), files };
}

export function promptSyncStatus(): { syncedAt: string; files: PromptFileStatus[] } | null {
  return lastSync;
}
