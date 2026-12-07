import path from 'node:path';

import { resolveGroupFolderPath } from '../groups-host/group-folder.js';
import type { AgentGroup } from '../types.js';

export class GroupPathError extends Error {
  readonly name = 'GroupPathError';
}

function assertSafeRelativePath(relativePath: string): void {
  if (relativePath === '') throw new GroupPathError('Instruction path must not be empty');
  if (path.isAbsolute(relativePath)) {
    throw new GroupPathError(`Instruction path must be relative, received ${relativePath}`);
  }
  const normalized = path.normalize(relativePath);
  if (normalized.startsWith('..') || normalized.split(path.sep).includes('..')) {
    throw new GroupPathError(`Instruction path must not escape the group: ${relativePath}`);
  }
  if (normalized !== relativePath) {
    throw new GroupPathError(`Instruction path must already be normalized: ${relativePath} != ${normalized}`);
  }
}

export function instructionSourcePath(group: AgentGroup, relativePath: string): string {
  assertSafeRelativePath(relativePath);
  if (!group.folder) throw new GroupPathError(`Agent group ${group.id} has no folder`);
  return path.join(resolveGroupFolderPath(group.folder), relativePath);
}

export function instructionHistoryPath(group: AgentGroup, relativePath: string): string {
  assertSafeRelativePath(relativePath);
  if (!group.id) throw new GroupPathError('Agent group has no id');
  return ['groups', group.id, ...relativePath.split(path.sep)].join('/');
}
