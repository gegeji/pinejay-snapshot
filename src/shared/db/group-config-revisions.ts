import { getDb } from './connection.js';

export const GROUP_CONFIG_SCHEMA_VERSION = 2;

export interface GroupConfigRevisionRow {
  id: string;
  agent_group_id: string;
  revision_number: number;
  config_json: string;
  config_sha256: string;
  schema_version: number;
  actor: string;
  source: string;
  reason: string | null;
  operation_id: string;
  created_at: string;
}

export interface GroupConfigHeadRow {
  agent_group_id: string;
  current_revision_id: string;
  updated_at: string;
}

export function getGroupConfigHead(agentGroupId: string): GroupConfigHeadRow | undefined {
  return getDb().prepare('SELECT * FROM group_config_heads WHERE agent_group_id = ?').get(agentGroupId) as
    GroupConfigHeadRow | undefined;
}

export function getGroupConfigRevision(id: string): GroupConfigRevisionRow | undefined {
  return getDb().prepare('SELECT * FROM group_config_revisions WHERE id = ?').get(id) as
    GroupConfigRevisionRow | undefined;
}

export function getGroupConfigRevisionByOperation(
  agentGroupId: string,
  operationId: string,
): GroupConfigRevisionRow | undefined {
  return getDb()
    .prepare('SELECT * FROM group_config_revisions WHERE agent_group_id = ? AND operation_id = ?')
    .get(agentGroupId, operationId) as GroupConfigRevisionRow | undefined;
}

export function listGroupConfigRevisions(agentGroupId: string): GroupConfigRevisionRow[] {
  return getDb()
    .prepare('SELECT * FROM group_config_revisions WHERE agent_group_id = ? ORDER BY revision_number')
    .all(agentGroupId) as GroupConfigRevisionRow[];
}

export function getNextRevisionNumber(agentGroupId: string): number {
  return (
    getDb()
      .prepare('SELECT COALESCE(MAX(revision_number), 0) + 1 AS n FROM group_config_revisions WHERE agent_group_id = ?')
      .get(agentGroupId) as { n: number }
  ).n;
}

export function insertGroupConfigRevision(row: GroupConfigRevisionRow): void {
  getDb()
    .prepare(
      `INSERT INTO group_config_revisions
         (id, agent_group_id, revision_number, config_json, config_sha256, schema_version, actor, source, reason, operation_id, created_at)
       VALUES (@id, @agent_group_id, @revision_number, @config_json, @config_sha256, @schema_version, @actor, @source, @reason, @operation_id, @created_at)`,
    )
    .run(row);
}

export function setCurrentRevision(agentGroupId: string, revisionId: string, now: string): void {
  getDb()
    .prepare(
      `INSERT INTO group_config_heads (agent_group_id, current_revision_id, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(agent_group_id) DO UPDATE SET current_revision_id = excluded.current_revision_id, updated_at = excluded.updated_at`,
    )
    .run(agentGroupId, revisionId, now);
}
