import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { log } from '../../shared/log.js';
import { recordPromptSync } from './db/prompt-version.js';

export const CHRONICLE_SYNCED_FILES: ReadonlyArray<{ folder: string; file: string }> = [
  { folder: 'chronicle_check_assistant', file: 'ASSIST.md' },
  { folder: 'chronicle_compiler', file: 'RECORDING.md' },
  { folder: 'chronicle_agent', file: 'references/db-schema.md' },
  { folder: 'chronicle_agent', file: 'references/protocols.md' },
  { folder: 'chronicle_agent', file: 'references/entity-facets.md' },
];

export const CHRONICLE_WITHDRAWN_FILES: ReadonlyArray<{ folder: string; file: string }> = [
  { folder: 'chronicle_agent', file: 'RECORDING.md' },
  { folder: 'chronicle_agent', file: 'tools/chronicle-db.sh' },
  { folder: 'chronicle_web_agent', file: 'tools/chronicle-query.sh' },
];

export type PromptSyncAction = 'installed' | 'unchanged' | 'replaced' | 'source-missing' | 'error';

export interface PromptSyncResult {
  folder: string;
  file: string;
  action: PromptSyncAction;
  backup?: string;
  codeHash: string | null;
  workspaceHash: string | null;
  errorType?: string;
}

const shortHash = (content: Buffer): string => createHash('sha256').update(content).digest('hex').slice(0, 8);

const stamp = (now: Date): string =>
  now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');

function writeAtomically(target: string, content: Buffer, mode: number): void {
  const temp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, content, { mode });
    fs.chmodSync(temp, mode);
    fs.renameSync(temp, target);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

const readOrNull = (file: string): Buffer | null => {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
};

export function syncChroniclePrompts(
  roots: { codeRoot: string; workspaceRoot: string },
  now: Date = new Date(),
): PromptSyncResult[] {
  const results = CHRONICLE_SYNCED_FILES.map(({ folder, file }): PromptSyncResult => {
    const source = path.join(roots.codeRoot, 'groups', folder, file);
    const target = path.join(roots.workspaceRoot, folder, file);
    const hashOf = (b: Buffer | null) => (b ? shortHash(b) : null);
    try {
      const wanted = readOrNull(source);
      if (path.resolve(source) === path.resolve(target)) {
        const own = hashOf(wanted);
        return { folder, file, action: 'unchanged', codeHash: own, workspaceHash: own };
      }
      if (wanted === null) {
        log.warn('chronicle shipped file missing from the checkout; the workspace copy is left as it is', {
          file,
          source,
        });
        return { folder, file, action: 'source-missing', codeHash: null, workspaceHash: hashOf(readOrNull(target)) };
      }
      const mode = fs.statSync(source).mode & 0o777;
      const codeHash = shortHash(wanted);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const current = readOrNull(target);
      if (current === null) {
        writeAtomically(target, wanted, mode);
        log.info('chronicle prompt file installed', { file, hash: codeHash });
        return { folder, file, action: 'installed', codeHash, workspaceHash: codeHash };
      }
      if (current.equals(wanted)) return { folder, file, action: 'unchanged', codeHash, workspaceHash: codeHash };
      const backup = backupName(path.dirname(target), path.basename(file), now);
      fs.copyFileSync(target, path.join(path.dirname(target), backup));
      writeAtomically(target, wanted, mode);
      log.info('chronicle prompt file replaced', {
        file,
        backup,
        workspaceHash: shortHash(current),
        checkoutHash: codeHash,
      });
      return { folder, file, action: 'replaced', backup, codeHash, workspaceHash: codeHash };
    } catch (err) {
      const errorType = errorKind(err);
      log.error('chronicle prompt file could not be synced', { file, errorType });
      return {
        folder,
        file,
        action: 'error',
        errorType,
        codeHash: hashOf(readOrNull(source)),
        workspaceHash: hashOf(readOrNull(target)),
      };
    }
  });
  setAsideWithdrawnFiles(roots, now);
  recordPromptSync(
    results.map((r) => ({
      file: `${r.folder}/${r.file}`,
      codeHash: r.codeHash,
      workspaceHash: r.workspaceHash,
      action: r.action,
      backup: r.backup ?? null,
      errorType: r.errorType ?? null,
    })),
    now,
  );
  return results;
}

function backupName(dir: string, name: string, now: Date): string {
  const prefix = `${name} (${stamp(now)})`;
  let backup = `${prefix}.bak`;
  for (let n = 2; fs.existsSync(path.join(dir, backup)); n++) backup = `${prefix}-${n}.bak`;
  return backup;
}

function setAsideWithdrawnFiles(roots: { codeRoot: string; workspaceRoot: string }, now: Date): void {
  if (path.resolve(roots.codeRoot, 'groups') === path.resolve(roots.workspaceRoot)) return;
  for (const { folder, file } of CHRONICLE_WITHDRAWN_FILES) {
    const target = path.join(roots.workspaceRoot, folder, file);
    if (!fs.existsSync(target)) continue;
    try {
      const backup = backupName(path.dirname(target), path.basename(file), now);
      fs.renameSync(target, path.join(path.dirname(target), backup));
      log.info('chronicle withdrawn workspace file set aside', { file: `${folder}/${file}`, backup });
    } catch (err) {
      log.error('chronicle withdrawn workspace file could not be set aside', {
        file: `${folder}/${file}`,
        errorType: errorKind(err),
      });
    }
  }
}

export function errorKind(err: unknown): string {
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)) return code;
    const name = (err as { name?: unknown }).name;
    if (typeof name === 'string' && name) return name;
  }
  return 'Error';
}
