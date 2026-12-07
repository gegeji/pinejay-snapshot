import { getDb } from '../../shared/db/connection.js';

export interface PendingChannelApproval {
  messaging_group_id: string;
  agent_group_id: string;
  original_message: string;
  approver_user_id: string;
  created_at: string;
  title: string;
  question: string;
  options_json: string;
}

export function createPendingChannelApproval(row: PendingChannelApproval): void {
  getDb()
    .prepare(
      `INSERT INTO pending_channel_approvals (
         messaging_group_id, agent_group_id, original_message,
         approver_user_id, created_at, title, question, options_json
       )
       VALUES (
         @messaging_group_id, @agent_group_id, @original_message,
         @approver_user_id, @created_at, @title, @question, @options_json
       )`,
    )
    .run(row);
}

export function getPendingChannelApproval(messagingGroupId: string): PendingChannelApproval | undefined {
  return getDb()
    .prepare('SELECT * FROM pending_channel_approvals WHERE messaging_group_id = ?')
    .get(messagingGroupId) as PendingChannelApproval | undefined;
}

export function hasInFlightChannelApproval(messagingGroupId: string): boolean {
  const row = getDb()
    .prepare('SELECT 1 AS x FROM pending_channel_approvals WHERE messaging_group_id = ?')
    .get(messagingGroupId) as { x: number } | undefined;
  return row !== undefined;
}

export function deletePendingChannelApproval(messagingGroupId: string): void {
  getDb().prepare('DELETE FROM pending_channel_approvals WHERE messaging_group_id = ?').run(messagingGroupId);
}
