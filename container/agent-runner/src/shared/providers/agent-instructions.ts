import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { errToString, writeStructuredError } from '../../core/structured-events.js';

const GROUP_DIR = '/workspace/agent';
const INSTRUCTIONS_DIR = '.agent-instructions';

export function resolveClaudeImports(
  content: string,
  baseDir: string,
  seen: Set<string> = new Set(),
  rootRealPath?: string,
  trustedRoots: readonly string[] = [],
): string {
  const importRoot = rootRealPath ?? fs.realpathSync(baseDir);
  return content.replace(/^@(\S+)\s*$/gm, (_match, importPath: string) => {
    try {
      if (path.isAbsolute(importPath)) return '';
      const resolved = path.resolve(baseDir, importPath);
      if (!fs.existsSync(resolved)) return '';
      const targetRealPath = fs.realpathSync(resolved);
      const isInside = (root: string) => targetRealPath === root || targetRealPath.startsWith(`${root}${path.sep}`);
      if (!isInside(importRoot) && !trustedRoots.some(isInside)) return '';
      if (seen.has(targetRealPath)) return '';
      const nextSeen = new Set(seen);
      nextSeen.add(targetRealPath);
      const imported = fs.readFileSync(resolved, 'utf-8');
      const importedDir = path.dirname(resolved);
      const nextBase = path.basename(importedDir) === INSTRUCTIONS_DIR ? path.dirname(importedDir) : importedDir;
      return resolveClaudeImports(imported, nextBase, nextSeen, importRoot, trustedRoots);
    } catch (err) {
      writeStructuredError({
        severity: 'warn',
        summary: `CLAUDE.md import resolve failed: ${importPath}`,
        detail: {
          kind: 'observability.snapshot-parse-error',
          source: 'heartbeat',
          error: errToString(err),
        },
      });
      return '';
    }
  });
}

export const PRODUCT_INSTRUCTION_ROOTS: readonly string[] = ['/app/skills', '/app/src/shared/mcp-tools'];

function readComposedInstructions(groupDir: string, trustedRoots: readonly string[]): string | undefined {
  const composed = path.join(groupDir, INSTRUCTIONS_DIR, 'CLAUDE.md');
  if (!fs.existsSync(composed)) return undefined;
  return resolveClaudeImports(fs.readFileSync(composed, 'utf-8'), groupDir, new Set(), undefined, trustedRoots);
}

export function composeAgentInstructions(
  promptAddendum: string | undefined,
  groupDir: string = GROUP_DIR,
  trustedRoots: readonly string[] = PRODUCT_INSTRUCTION_ROOTS,
): string | undefined {
  const pieces = [readComposedInstructions(groupDir, trustedRoots), promptAddendum].filter((s): s is string =>
    Boolean(s),
  );
  return pieces.length > 0 ? pieces.join('\n\n---\n\n') : undefined;
}

const MEMORY_DELIVERY_FILE = 'agent-memory-delivered.json';

interface MemoryDelivery {
  threadId: string;
  sha256: string;
}

function readMemoryDelivery(stateDir: string): MemoryDelivery | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(stateDir, MEMORY_DELIVERY_FILE), 'utf-8')) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof (parsed as MemoryDelivery).threadId === 'string' &&
      typeof (parsed as MemoryDelivery).sha256 === 'string'
    ) {
      return parsed as MemoryDelivery;
    }
  } catch {}
  return null;
}

export function requireAgentContainer(): void {
  const installedRunner =
    process.platform === 'linux' &&
    import.meta.url.startsWith('file:///app/src/') &&
    Boolean(process.env.NANOCLAW_AGENT_GROUP_ID) &&
    fs.existsSync('/app/entrypoint.sh');
  if (process.env.PINEJAY_AGENT_CONTAINER !== '1' && !installedRunner) {
    throw new Error('Changing an agent profile requires a Pinejay agent container');
  }
}

function writeMemoryDelivery(stateDir: string, record: MemoryDelivery): void {
  requireAgentContainer();
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const target = path.join(stateDir, MEMORY_DELIVERY_FILE);
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record));
    fs.renameSync(tmp, target);
  } catch {}
}

export interface MemoryNote {
  text: string | null;
  commit(): void;
}

export function memoryNoteForThread(
  threadId: string,
  resumed: boolean,
  stateDir: string,
  groupDir: string = GROUP_DIR,
): MemoryNote {
  const none: MemoryNote = { text: null, commit: () => {} };
  let memory = '';
  try {
    const file = path.join(groupDir, 'AGENT_MEMORY.md');
    if (fs.lstatSync(file).isFile()) memory = fs.readFileSync(file, 'utf-8').trim();
  } catch {
    return none;
  }
  const record: MemoryDelivery = { threadId, sha256: createHash('sha256').update(memory).digest('hex') };
  if (!resumed) {
    writeMemoryDelivery(stateDir, record);
    return none;
  }
  const previous = readMemoryDelivery(stateDir);
  if (previous?.threadId === threadId && previous.sha256 === record.sha256) return none;
  const text =
    memory.length > 0
      ? `Current contents of AGENT_MEMORY.md, newer than the copy in your instructions:\n\n${memory}`
      : 'AGENT_MEMORY.md is now empty. Earlier copies of it in your instructions or in this conversation no longer apply.';
  return { text, commit: () => writeMemoryDelivery(stateDir, record) };
}

export function removeUserLevelInstructionFiles(env: NodeJS.ProcessEnv = process.env): string[] {
  requireAgentContainer();
  const home = env.HOME || os.homedir();
  const codexHome = env.CODEX_HOME || path.join(home, '.codex');
  const targets = [
    path.join(codexHome, 'AGENTS.md'),
    path.join(codexHome, 'AGENTS.override.md'),
    path.join(codexHome, 'hooks.json'),
  ];
  return targets.filter((target) => {
    try {
      fs.lstatSync(target);
    } catch {
      return false;
    }
    fs.rmSync(target, { recursive: true, force: true });
    return true;
  });
}
