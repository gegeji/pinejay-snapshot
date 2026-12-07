import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { DATA_DIR } from '../config.js';
import { getDb } from '../db/connection.js';

export const AGENT_CREDENTIAL_PREFIX = 'npa_';
const CREDENTIAL_PATTERN = /^npa_[A-Za-z0-9_-]{43}$/;
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export type AgentCredentialScope = 'read' | 'write';

export const AGENT_REQUEST_AUDIT_ACTION = 'panel_agent_request';

export interface AgentCredentialRecord {
  id: string;
  name: string;
  scope: AgentCredentialScope;
  sha256: string;
  createdAt: string;
  createdBy: string;
  revokedAt: string | null;
}

interface AgentCredentialFile {
  version: 1;
  credentials: AgentCredentialRecord[];
}

export type AgentCredentialSummary = Omit<AgentCredentialRecord, 'sha256'> & { lastUsedAt: string | null };

export interface AgentCredentialIdentity {
  id: string;
  name: string;
  scope: AgentCredentialScope;
  actorId: string;
}

export type AgentCredentialCheck =
  | { kind: 'valid'; identity: AgentCredentialIdentity }
  | { kind: 'revoked'; identity: AgentCredentialIdentity }
  | { kind: 'unknown' };

export function agentCredentialFile(stateRoot: string = DATA_DIR): string {
  return path.join(stateRoot, 'runtime-board', 'agent-credentials.json');
}

export function agentActorId(name: string): string {
  return `agent:${name}`;
}

export function isAgentCredentialScope(value: unknown): value is AgentCredentialScope {
  return value === 'read' || value === 'write';
}

function digest(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

function readFile(file: string): AgentCredentialFile {
  if (!fs.existsSync(file)) return { version: 1, credentials: [] };
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<AgentCredentialFile>;
  if (parsed.version !== 1 || !Array.isArray(parsed.credentials)) {
    throw new Error(`Unsupported agent credential file: ${file}`);
  }
  return parsed as AgentCredentialFile;
}

function writeFile(file: string, data: AgentCredentialFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, file);
}

function identityOf(record: AgentCredentialRecord): AgentCredentialIdentity {
  return { id: record.id, name: record.name, scope: record.scope, actorId: agentActorId(record.name) };
}

function lastUsedAt(actorId: string): string | null {
  const row = getDb()
    .prepare(`SELECT MAX(timestamp) AS at FROM audit_events WHERE actor_kind = 'agent' AND actor_id = ?`)
    .get(actorId) as { at: string | null } | undefined;
  return row?.at ?? null;
}

function summary({ sha256: _sha256, ...rest }: AgentCredentialRecord): AgentCredentialSummary {
  return { ...rest, lastUsedAt: lastUsedAt(agentActorId(rest.name)) };
}

export function issueAgentCredential(
  file: string,
  input: { name: unknown; scope: unknown; createdBy: string },
  now: Date = new Date(),
): { secret: string; credential: AgentCredentialSummary } {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!NAME_PATTERN.test(name)) {
    throw new Error('--name is required: lower-case letters, digits, ".", "_" or "-", at most 64 characters');
  }
  if (!isAgentCredentialScope(input.scope)) throw new Error('--scope must be read or write');
  const data = readFile(file);
  if (data.credentials.some((record) => record.name === name)) {
    throw new Error(`An agent credential named ${name} already exists; names are never reused`);
  }
  const secret = `${AGENT_CREDENTIAL_PREFIX}${randomBytes(32).toString('base64url')}`;
  const record: AgentCredentialRecord = {
    id: randomBytes(4).toString('hex'),
    name,
    scope: input.scope,
    sha256: digest(secret),
    createdAt: now.toISOString(),
    createdBy: input.createdBy,
    revokedAt: null,
  };
  data.credentials.push(record);
  writeFile(file, data);
  return { secret, credential: summary(record) };
}

export function listAgentCredentials(file: string): AgentCredentialSummary[] {
  return readFile(file).credentials.map(summary);
}

export function revokeAgentCredential(file: string, id: string, now: Date = new Date()): AgentCredentialSummary {
  const data = readFile(file);
  const record = data.credentials.find((credential) => credential.id === id);
  if (!record) throw new Error(`Unknown agent credential: ${id}`);
  record.revokedAt ??= now.toISOString();
  writeFile(file, data);
  return summary(record);
}

export function revokeAllAgentCredentials(file: string, now: Date = new Date()): AgentCredentialSummary[] {
  const data = readFile(file);
  const revoked = data.credentials.filter((record) => !record.revokedAt);
  for (const record of revoked) record.revokedAt = now.toISOString();
  if (revoked.length > 0) writeFile(file, data);
  return revoked.map(summary);
}

export interface AgentRequestAuditRow {
  at: string;
  status: string;
  method: string | null;
  path: string | null;
  httpStatus: number | null;
}

export function agentCredentialAudit(file: string, id: string, limit = 50): AgentRequestAuditRow[] {
  const record = readFile(file).credentials.find((credential) => credential.id === id);
  if (!record) throw new Error(`Unknown agent credential: ${id}`);
  const rows = getDb()
    .prepare(
      `SELECT timestamp, status, target_path, metadata_json FROM audit_events
       WHERE actor_kind = 'agent' AND actor_id = ? AND action = ?
       ORDER BY timestamp DESC, rowid DESC LIMIT ?`,
    )
    .all(agentActorId(record.name), AGENT_REQUEST_AUDIT_ACTION, Math.max(1, Math.min(limit, 1000))) as {
    timestamp: string;
    status: string;
    target_path: string | null;
    metadata_json: string;
  }[];
  return rows.map((row) => {
    let metadata: { method?: unknown; status?: unknown } = {};
    try {
      metadata = JSON.parse(row.metadata_json) as typeof metadata;
    } catch {
      metadata = {};
    }
    return {
      at: row.timestamp,
      status: row.status,
      method: typeof metadata.method === 'string' ? metadata.method : null,
      path: row.target_path,
      httpStatus: typeof metadata.status === 'number' ? metadata.status : null,
    };
  });
}

export function createAgentCredentialVerifier(file: string): (secret: string) => AgentCredentialCheck {
  let loadedFrom = '';
  let bySha = new Map<string, AgentCredentialRecord>();
  return (secret) => {
    let stamp = 'missing';
    try {
      const stat = fs.statSync(file);
      stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    } catch {}
    if (stamp !== loadedFrom) {
      bySha = new Map(
        stamp === 'missing' ? [] : readFile(file).credentials.map((record) => [record.sha256, record] as const),
      );
      loadedFrom = stamp;
    }
    if (!CREDENTIAL_PATTERN.test(secret)) return { kind: 'unknown' };
    const record = bySha.get(digest(secret));
    if (!record) return { kind: 'unknown' };
    return record.revokedAt
      ? { kind: 'revoked', identity: identityOf(record) }
      : { kind: 'valid', identity: identityOf(record) };
  };
}
