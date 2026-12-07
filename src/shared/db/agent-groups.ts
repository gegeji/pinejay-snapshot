import type { AgentGroup } from '../types.js';
import { getDb } from './connection.js';

export const DEFAULT_CURATOR_ARCHIVE_AFTER_DAYS = 90;

export function createAgentGroup(group: AgentGroup): void {
  getDb()
    .prepare(
      `INSERT INTO agent_groups (id, name, folder, created_at, curator_drop_age_days)
       VALUES (@id, @name, @folder, @created_at, @curator_drop_age_days)`,
    )
    .run({ ...group, curator_drop_age_days: group.curator_drop_age_days ?? DEFAULT_CURATOR_ARCHIVE_AFTER_DAYS });
}

export function getAgentGroup(id: string): AgentGroup | undefined {
  return getDb().prepare('SELECT * FROM agent_groups WHERE id = ?').get(id) as AgentGroup | undefined;
}

export function getAgentGroupByFolder(folder: string): AgentGroup | undefined {
  return getDb().prepare('SELECT * FROM agent_groups WHERE folder = ?').get(folder) as AgentGroup | undefined;
}

export function getAllAgentGroups(): AgentGroup[] {
  return getDb().prepare('SELECT * FROM agent_groups ORDER BY name').all() as AgentGroup[];
}

export function updateAgentGroup(id: string, updates: Partial<Pick<AgentGroup, 'name'>>): void {
  const fields: string[] = [];
  const values: Record<string, unknown> = { id };

  for (const [key, value] of Object.entries(updates)) {
    if (value !== undefined) {
      fields.push(`${key} = @${key}`);
      values[key] = value;
    }
  }
  if (fields.length === 0) return;

  getDb()
    .prepare(`UPDATE agent_groups SET ${fields.join(', ')} WHERE id = @id`)
    .run(values);
}

export function deleteAgentGroup(id: string): void {
  getDb().prepare('DELETE FROM agent_groups WHERE id = ?').run(id);
}

export const AGENT_GROUP_DIRECT_REFERRERS = [
  'sessions',
  'logical_channels',
  'messaging_group_agents',
  'agent_destinations',
  'user_roles',
  'agent_group_members',
  'pending_sender_approvals',
  'pending_approvals',
  'pending_channel_approvals',
  'learning_activities',
  'learning_handoffs',
] as const;

export function deleteAgentGroupCascade(id: string): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare(
      `DELETE FROM learning_evidence
       WHERE activity_id IN (SELECT id FROM learning_activities WHERE agent_group_id = ?)
          OR course_key IN (SELECT id FROM logical_channels WHERE agent_group_id = ?)
          OR course_key = ?`,
    ).run(id, id, `agent:${id}`);
    db.prepare('DELETE FROM learning_handoffs WHERE agent_group_id = ?').run(id);
    db.prepare('DELETE FROM learning_activities WHERE agent_group_id = ?').run(id);
    db.prepare(
      `DELETE FROM learning_frontiers
       WHERE course_key IN (SELECT id FROM logical_channels WHERE agent_group_id = ?)
          OR course_key = ?`,
    ).run(id, `agent:${id}`);
    db.prepare(
      'DELETE FROM pending_questions WHERE session_id IN (SELECT id FROM sessions WHERE agent_group_id = ?)',
    ).run(id);
    db.prepare(
      'DELETE FROM pending_approvals WHERE session_id IN (SELECT id FROM sessions WHERE agent_group_id = ?) OR agent_group_id = ?',
    ).run(id, id);
    db.prepare('DELETE FROM sessions WHERE agent_group_id = ?').run(id);
    db.prepare(
      'DELETE FROM logical_channel_bindings WHERE logical_channel_id IN (SELECT id FROM logical_channels WHERE agent_group_id = ?)',
    ).run(id);
    db.prepare('DELETE FROM logical_channels WHERE agent_group_id = ?').run(id);
    db.prepare('DELETE FROM messaging_group_agents WHERE agent_group_id = ?').run(id);
    db.prepare('DELETE FROM agent_destinations WHERE agent_group_id = ?').run(id);
    db.prepare("DELETE FROM agent_destinations WHERE target_type = 'agent' AND target_id = ?").run(id);
    db.prepare('DELETE FROM user_roles WHERE agent_group_id = ?').run(id);
    db.prepare('DELETE FROM agent_group_members WHERE agent_group_id = ?').run(id);
    db.prepare('DELETE FROM pending_sender_approvals WHERE agent_group_id = ?').run(id);
    db.prepare('DELETE FROM pending_channel_approvals WHERE agent_group_id = ?').run(id);
    db.prepare('DELETE FROM agent_groups WHERE id = ?').run(id);
  })();
}

export interface AgentGroupDependencies {
  boundChannels: number;
  sessions: number;
  activeSessions: number;
  lastActive: string | null;
  destinationsOutbound: number;
  destinationsInbound: number;
  members: number;
  scopedRoles: number;
  logicalChannels: number;
  pendingSenderApprovals: number;
}

function countOne(sql: string, param: string): number {
  const row = getDb().prepare(sql).get(param) as { c: number } | undefined;
  return row?.c ?? 0;
}

export function getAgentGroupDependencies(id: string): AgentGroupDependencies {
  const db = getDb();
  const lastActiveRow = db.prepare('SELECT MAX(last_active) AS ts FROM sessions WHERE agent_group_id = ?').get(id) as
    { ts: string | null } | undefined;
  return {
    boundChannels: countOne('SELECT COUNT(*) AS c FROM messaging_group_agents WHERE agent_group_id = ?', id),
    sessions: countOne('SELECT COUNT(*) AS c FROM sessions WHERE agent_group_id = ?', id),
    activeSessions: countOne("SELECT COUNT(*) AS c FROM sessions WHERE agent_group_id = ? AND status = 'active'", id),
    lastActive: lastActiveRow?.ts ?? null,
    destinationsOutbound: countOne('SELECT COUNT(*) AS c FROM agent_destinations WHERE agent_group_id = ?', id),
    destinationsInbound: countOne(
      "SELECT COUNT(*) AS c FROM agent_destinations WHERE target_type = 'agent' AND target_id = ?",
      id,
    ),
    members: countOne('SELECT COUNT(*) AS c FROM agent_group_members WHERE agent_group_id = ?', id),
    scopedRoles: countOne('SELECT COUNT(*) AS c FROM user_roles WHERE agent_group_id = ?', id),
    logicalChannels: countOne('SELECT COUNT(*) AS c FROM logical_channels WHERE agent_group_id = ?', id),
    pendingSenderApprovals: countOne('SELECT COUNT(*) AS c FROM pending_sender_approvals WHERE agent_group_id = ?', id),
  };
}

const CONFIG_FLAG_COLUMNS = new Set(['skill_usage_retention_days', 'agently_mail_enabled']);

export interface AgentGroupConfigFlagUpdates {
  skill_usage_retention_days?: number;
  agently_mail_enabled?: number;
}

export function getAgentGroupConfigFlags(
  id: string,
  keys: readonly (keyof AgentGroupConfigFlagUpdates)[],
): AgentGroupConfigFlagUpdates | undefined {
  for (const key of keys) {
    if (!CONFIG_FLAG_COLUMNS.has(key)) throw new Error(`Invalid agent_groups config flag column: ${key}`);
  }
  if (keys.length === 0) return {};
  return getDb()
    .prepare(`SELECT ${keys.join(', ')} FROM agent_groups WHERE id = ?`)
    .get(id) as AgentGroupConfigFlagUpdates | undefined;
}

export function updateAgentGroupConfigFlags(id: string, updates: AgentGroupConfigFlagUpdates): void {
  const fields: string[] = [];
  const values: Record<string, unknown> = { id };

  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) continue;
    if (!CONFIG_FLAG_COLUMNS.has(key)) throw new Error(`Invalid agent_groups config flag column: ${key}`);
    fields.push(`${key} = @${key}`);
    values[key] = value;
  }
  if (fields.length === 0) return;

  getDb()
    .prepare(`UPDATE agent_groups SET ${fields.join(', ')} WHERE id = @id`)
    .run(values);
}

export function setAgentGroupArchived(id: string, archivedAt: string | null): void {
  getDb().prepare('UPDATE agent_groups SET archived_at = ? WHERE id = ?').run(archivedAt, id);
}
