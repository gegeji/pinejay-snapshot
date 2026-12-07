import { getDb } from './connection.js';

export function getAgentGroupImageTag(agentGroupId: string): string | null {
  const row = getDb().prepare('SELECT image_tag FROM agent_group_images WHERE agent_group_id = ?').get(agentGroupId) as
    { image_tag: string } | undefined;
  return row?.image_tag ?? null;
}

export function getAllAgentGroupImageTags(): Array<{ agent_group_id: string; image_tag: string }> {
  return getDb().prepare('SELECT agent_group_id, image_tag FROM agent_group_images').all() as Array<{
    agent_group_id: string;
    image_tag: string;
  }>;
}

export function setAgentGroupImageTag(agentGroupId: string, imageTag: string): void {
  getDb()
    .prepare(
      `INSERT INTO agent_group_images (agent_group_id, image_tag, built_at) VALUES (?, ?, ?)
       ON CONFLICT(agent_group_id) DO UPDATE SET image_tag = excluded.image_tag, built_at = excluded.built_at`,
    )
    .run(agentGroupId, imageTag, new Date().toISOString());
}

export function clearAgentGroupImageTag(agentGroupId: string): void {
  getDb().prepare('DELETE FROM agent_group_images WHERE agent_group_id = ?').run(agentGroupId);
}
