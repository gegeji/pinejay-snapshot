import path from 'path';

import { DATA_DIR, GROUPS_DIR } from '../config.js';

const GROUP_FOLDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const RESERVED_FOLDERS = new Set(['global']);

export function isValidGroupFolder(folder: string): boolean {
  if (!folder) return false;
  if (folder !== folder.trim()) return false;
  if (!GROUP_FOLDER_PATTERN.test(folder)) return false;
  if (folder.includes('/') || folder.includes('\\')) return false;
  if (folder.includes('..')) return false;
  if (RESERVED_FOLDERS.has(folder.toLowerCase())) return false;
  return true;
}

export function assertValidGroupFolder(folder: string): void {
  if (!isValidGroupFolder(folder)) {
    throw new Error(`Invalid group folder "${folder}"`);
  }
}

function ensureWithinBase(baseDir: string, resolvedPath: string): void {
  const rel = path.relative(baseDir, resolvedPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path escapes base directory: ${resolvedPath}`);
  }
}

function resolveValidatedPath(baseDir: string, folder: string): string {
  assertValidGroupFolder(folder);
  const resolved = path.resolve(baseDir, folder);
  ensureWithinBase(baseDir, resolved);
  return resolved;
}

export function resolveGroupFolderPath(folder: string): string {
  return resolveValidatedPath(GROUPS_DIR, folder);
}

export function resolveGroupIpcPath(folder: string): string {
  return resolveValidatedPath(path.resolve(DATA_DIR, 'ipc'), folder);
}
