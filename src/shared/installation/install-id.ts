import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CANONICAL_INSTALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

class MissingInstallIdError extends Error {}

export function isCanonicalInstallId(value: unknown): value is string {
  return typeof value === 'string' && CANONICAL_INSTALL_ID.test(value);
}

function readInstallIdSource(filePath: string): string {
  let source: string;
  try {
    source = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new MissingInstallIdError(`NanoClaw install id is missing: ${filePath}`, { cause: error });
    }
    throw error;
  }
  const installId = source.endsWith('\n') ? source.slice(0, -1) : source;
  if (source !== installId && installId.includes('\n')) {
    throw new Error(`NanoClaw install id must be a canonical lowercase UUID: ${filePath}`);
  }
  if (!isCanonicalInstallId(installId)) {
    throw new Error(`NanoClaw install id must be a canonical lowercase UUID: ${filePath}`);
  }
  return installId;
}

export function readRequiredInstallId(filePath: string): string {
  return readInstallIdSource(filePath);
}

export function ensureInstallId(filePath: string, generate: () => string = randomUUID): string {
  try {
    return readInstallIdSource(filePath);
  } catch (error) {
    if (!(error instanceof MissingInstallIdError)) throw error;
  }

  const installId = generate().toLowerCase();
  if (!isCanonicalInstallId(installId)) {
    throw new Error('Generated NanoClaw install id is not a canonical lowercase UUID');
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    fs.writeFileSync(tempPath, `${installId}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.linkSync(tempPath, filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {}
  }
  return readInstallIdSource(filePath);
}
