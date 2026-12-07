import fs from 'fs';
import path from 'path';

import { log } from '../log.js';

export const AGENT_INSTRUCTIONS_DIR = '.agent-instructions';
export const LOCAL_INSTRUCTIONS_FILE = 'CLAUDE.local.md';
export const STATIC_INSTRUCTIONS_FILE = 'CLAUDE.static.md';
export const AGENT_MEMORY_FILE = 'AGENT_MEMORY.md';
export const COMPOSED_INSTRUCTIONS_FILE = 'CLAUDE.md';
export const SHARED_INSTRUCTIONS_FILE = '.claude-shared.md';

export const INSTRUCTION_FILE_PATHS: readonly string[] = Object.freeze([
  `${AGENT_INSTRUCTIONS_DIR}/${STATIC_INSTRUCTIONS_FILE}`,
  `${AGENT_INSTRUCTIONS_DIR}/${LOCAL_INSTRUCTIONS_FILE}`,
]);

export function instructionFilePath(groupDir: string, fileName: string): string {
  return path.join(groupDir, AGENT_INSTRUCTIONS_DIR, fileName);
}

export function ensureInstructionsDir(groupDir: string): string {
  const dir = path.join(groupDir, AGENT_INSTRUCTIONS_DIR);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function migrateGroupInstructionFiles(groupDir: string): { moved: string[]; conflicts: string[] } {
  const moved: string[] = [];
  const conflicts: string[] = [];

  for (const fileName of [LOCAL_INSTRUCTIONS_FILE, STATIC_INSTRUCTIONS_FILE]) {
    const source = path.join(groupDir, fileName);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(source);
    } catch {
      continue;
    }
    if (!stat.isFile()) {
      conflicts.push(`${fileName} is not a regular file`);
      continue;
    }

    const target = instructionFilePath(groupDir, fileName);
    if (fs.existsSync(target)) {
      if (fs.readFileSync(target).equals(fs.readFileSync(source))) {
        fs.unlinkSync(source);
        moved.push(fileName);
      } else {
        conflicts.push(`${fileName} differs from ${AGENT_INSTRUCTIONS_DIR}/${fileName}`);
      }
      continue;
    }

    ensureInstructionsDir(groupDir);
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    fs.unlinkSync(source);
    moved.push(fileName);
  }
  return { moved, conflicts };
}

export function removeRootGeneratedFiles(groupDir: string): void {
  for (const fileName of [COMPOSED_INSTRUCTIONS_FILE, SHARED_INSTRUCTIONS_FILE]) {
    try {
      fs.unlinkSync(path.join(groupDir, fileName));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT')
        log.warn('Could not remove a generated file from the group root', { groupDir, fileName, code });
    }
  }
}

export function migrateAgentInstructionFiles(groupsDir: string): void {
  if (!fs.existsSync(groupsDir)) return;
  for (const entry of fs.readdirSync(groupsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'global') continue;
    const groupDir = path.join(groupsDir, entry.name);
    try {
      const { moved, conflicts } = migrateGroupInstructionFiles(groupDir);
      if (moved.length > 0) {
        log.info('Moved instruction files into the read-only directory', { group: entry.name, files: moved });
      }
      for (const conflict of conflicts) {
        log.warn('Instruction file not moved; a root CLAUDE.local.md goes to the memory file at the next start', {
          group: entry.name,
          conflict,
        });
      }
    } catch (err) {
      log.warn('Instruction file migration failed for a group', { group: entry.name, err });
    }
  }
}

function openMemoryFile(groupDir: string): number | null {
  const memoryFile = path.join(groupDir, AGENT_MEMORY_FILE);
  const flags = fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW;
  try {
    return fs.openSync(memoryFile, flags, 0o644);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') {
      fs.unlinkSync(memoryFile);
      log.warn('Replaced a link at the memory file with a regular file', { groupDir });
      return fs.openSync(memoryFile, flags, 0o644);
    }
    if (code === 'EISDIR') {
      log.warn('Memory file path is a directory; left in place', { groupDir });
      return null;
    }
    throw err;
  }
}

export function ensureMemoryFile(groupDir: string): void {
  const fd = openMemoryFile(groupDir);
  if (fd !== null) fs.closeSync(fd);
}

function appendToMemoryFile(groupDir: string, content: string): boolean {
  const fd = openMemoryFile(groupDir);
  if (fd === null) return false;
  try {
    const existing = fs.readFileSync(fd, 'utf8');
    const separator = existing.length === 0 ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
    fs.writeSync(fd, `${separator}${content.endsWith('\n') ? content : `${content}\n`}`);
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

export function reclaimRootLocalFile(groupDir: string): void {
  const rootFile = path.join(groupDir, LOCAL_INSTRUCTIONS_FILE);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(rootFile);
  } catch {
    return;
  }
  if (stat.isDirectory()) {
    log.warn('Group root has a directory named CLAUDE.local.md; left in place', { groupDir });
    return;
  }
  const content = stat.isFile() ? fs.readFileSync(rootFile, 'utf8') : '';
  if (content.trim().length > 0 && !appendToMemoryFile(groupDir, content)) return;
  fs.unlinkSync(rootFile);
  log.warn('Moved a CLAUDE.local.md from the group root into the memory file', { groupDir });
}
