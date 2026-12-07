import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getDb } from '../db/connection.js';
import {
  GROUP_CONFIG_SCHEMA_VERSION,
  type GroupConfigRevisionRow,
  getGroupConfigHead,
  getGroupConfigRevision,
  getGroupConfigRevisionByOperation,
  getNextRevisionNumber,
  insertGroupConfigRevision,
  setCurrentRevision,
} from '../db/group-config-revisions.js';
import { canonicalJsonIgnoringUndefined } from '../util/canonical-json.js';

import { type ContainerConfig, normalizeStoredGroupConfig } from './group-config-contract.js';
import { parseRuntimeRoutesConfig } from './runtime-routes.js';
import { materializeSessionInputs, validateSessionInputs } from './session-inputs.js';

export type GroupConfigConflictReason = 'stale-revision' | 'operation-payload-mismatch';

export class GroupConfigConflictError extends Error {
  constructor(
    readonly reason: GroupConfigConflictReason,
    message: string,
  ) {
    super(message);
    this.name = 'GroupConfigConflictError';
  }
}

export function hashGroupConfig(config: ContainerConfig): string {
  return crypto.createHash('sha256').update(canonicalJsonIgnoringUndefined(config)).digest('hex');
}

export interface CurrentGroupConfig {
  revisionId: string;
  revisionNumber: number;
  config: ContainerConfig;
  savedAt: string;
  savedBy: string;
}

export function getCurrentGroupConfig(agentGroupId: string): CurrentGroupConfig | null {
  const head = getGroupConfigHead(agentGroupId);
  if (!head) return null;
  const revision = getGroupConfigRevision(head.current_revision_id);
  if (!revision) throw new Error(`Current configuration revision is missing for ${agentGroupId}`);
  if (revision.schema_version !== GROUP_CONFIG_SCHEMA_VERSION) {
    throw new Error(
      `Configuration revision ${revision.id} has schema ${revision.schema_version}, expected ${GROUP_CONFIG_SCHEMA_VERSION}`,
    );
  }
  return {
    revisionId: revision.id,
    revisionNumber: revision.revision_number,
    config: normalizeStoredGroupConfig(JSON.parse(revision.config_json) as Partial<ContainerConfig>),
    savedAt: revision.created_at,
    savedBy: revision.actor,
  };
}

export function getCurrentGroupConfigRevisionId(agentGroupId: string): string | null {
  return getGroupConfigHead(agentGroupId)?.current_revision_id ?? null;
}

export interface WriteGroupConfigInput {
  agentGroupId: string;
  config: Partial<ContainerConfig>;
  actor: string;
  source: string;
  reason?: string;
  operationId: string;
  expectedRevisionId: string | null;
  alsoInTransaction?: (config: ContainerConfig) => void;
}

export interface WriteGroupConfigResult {
  outcome: 'created' | 'replayed';
  revision: GroupConfigRevisionRow;
}

export function writeGroupConfig(input: WriteGroupConfigInput): WriteGroupConfigResult {
  const { agentGroupId, operationId } = input;
  const config = normalizeStoredGroupConfig(input.config);
  if (config.runtimeRoutes !== undefined) config.runtimeRoutes = parseRuntimeRoutesConfig(config.runtimeRoutes);

  const group = getDb().prepare('SELECT id, folder FROM agent_groups WHERE id = ?').get(agentGroupId) as
    { id: string; folder: string } | undefined;
  if (!group) throw new Error(`Unknown agent group: ${agentGroupId}`);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pinejay-group-config-'));
  try {
    validateSessionInputs(materializeSessionInputs({ group, config, directory }));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }

  const configJson = JSON.stringify(config);
  const configSha256 = hashGroupConfig(config);
  const now = new Date().toISOString();
  const run = getDb().transaction((): WriteGroupConfigResult => {
    const replayed = getGroupConfigRevisionByOperation(agentGroupId, operationId);
    if (replayed) {
      if (replayed.config_sha256 !== configSha256) {
        throw new GroupConfigConflictError(
          'operation-payload-mismatch',
          `operation ${operationId} already created revision ${replayed.id} with a different payload`,
        );
      }
      return { outcome: 'replayed', revision: replayed };
    }
    const current = getCurrentGroupConfigRevisionId(agentGroupId);
    if (current !== (input.expectedRevisionId ?? null)) {
      throw new GroupConfigConflictError(
        'stale-revision',
        `current revision is ${String(current)}, caller expected ${String(input.expectedRevisionId)}`,
      );
    }
    const revision: GroupConfigRevisionRow = {
      id: crypto.randomUUID(),
      agent_group_id: agentGroupId,
      revision_number: getNextRevisionNumber(agentGroupId),
      config_json: configJson,
      config_sha256: configSha256,
      schema_version: GROUP_CONFIG_SCHEMA_VERSION,
      actor: input.actor,
      source: input.source,
      reason: input.reason ?? null,
      operation_id: operationId,
      created_at: now,
    };
    insertGroupConfigRevision(revision);
    setCurrentRevision(agentGroupId, revision.id, now);
    input.alsoInTransaction?.(config);
    return { outcome: 'created', revision };
  });
  return run.immediate();
}

export function getGroupConfigRevisionInfo(agentGroupId: string): {
  id: string | null;
  number: number | null;
  savedAt: string | null;
  savedBy: string | null;
} {
  const current = getCurrentGroupConfig(agentGroupId);
  return current
    ? { id: current.revisionId, number: current.revisionNumber, savedAt: current.savedAt, savedBy: current.savedBy }
    : { id: null, number: null, savedAt: null, savedBy: null };
}
