import fs from 'node:fs';
import path from 'node:path';

import { isHostProcessIdentity, sameHostProcessIdentity, type HostProcessIdentity } from './process-identity.js';

export interface HostReadyRecord extends HostProcessIdentity {
  readyAt: string;
  runtimeBoardEnabled: boolean;
}

export interface PublishHostReadyOptions {
  readyAt?: string;
  runtimeBoardEnabled: boolean;
}

class InvalidHostReadyRecordError extends Error {}

function isCanonicalTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

export function publishHostReady(
  filePath: string,
  identity: HostProcessIdentity,
  options: PublishHostReadyOptions,
): HostReadyRecord {
  if (!isHostProcessIdentity(identity)) throw new Error('Host ready identity is invalid');
  const readyAt = options.readyAt ?? new Date().toISOString();
  if (!isCanonicalTimestamp(readyAt)) throw new Error('Host ready timestamp must be canonical UTC ISO');
  const record: HostReadyRecord = { ...identity, readyAt, runtimeBoardEnabled: options.runtimeBoardEnabled };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${identity.pid}.${identity.startNonce}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {}
    throw error;
  }
  return record;
}

export function readHostReady(filePath: string): HostReadyRecord | null {
  let source: string;
  try {
    source = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new InvalidHostReadyRecordError(`NanoClaw host ready record is not valid JSON: ${filePath}`, {
      cause: error,
    });
  }
  if (!isHostReadyRecord(parsed)) {
    throw new InvalidHostReadyRecordError(`NanoClaw host ready record is invalid: ${filePath}`);
  }
  return parsed;
}

export function removeHostReadyIfOwned(filePath: string, identity: HostProcessIdentity): boolean {
  let record: HostReadyRecord | null;
  try {
    record = readHostReady(filePath);
  } catch (error) {
    if (error instanceof InvalidHostReadyRecordError) return false;
    throw error;
  }
  if (!record || !sameHostProcessIdentity(record, identity)) return false;
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function isHostReadyRecord(value: unknown): value is HostReadyRecord {
  if (!isHostProcessIdentity(value)) return false;
  const record = value as Partial<HostReadyRecord>;
  return isCanonicalTimestamp(record.readyAt) && typeof record.runtimeBoardEnabled === 'boolean';
}
