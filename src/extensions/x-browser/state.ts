import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { lockSync } from 'proper-lockfile';

export function xStateRevision(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

export function writeXState(file: string, state: unknown, expectedRevision?: string): boolean {
  const release = lockSync(file, { realpath: false });
  const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    if (expectedRevision !== undefined && xStateRevision(file) !== expectedRevision) return false;
    writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
    renameSync(temporary, file);
    return true;
  } finally {
    rmSync(temporary, { force: true });
    release();
  }
}
