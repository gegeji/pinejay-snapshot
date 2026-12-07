import { getDb, hasTable } from '../../shared/db/connection.js';
import { log } from '../../shared/log.js';
import { writeOutboundDirect } from '../session/session-manager.js';
import type { MessagingGroup, Session } from '../../shared/types.js';

export function enqueueApprovalCardForRetry(opts: {
  session: Pick<Session, 'id' | 'agent_group_id'>;
  messagingGroup: MessagingGroup;
  threadId: string | null;
  approvalId: string;
  cardPayload: string;
}): void {
  if (hasTable(getDb(), 'agent_destinations')) {
    const existing = getDb()
      .prepare(
        `SELECT 1 FROM agent_destinations WHERE agent_group_id = ? AND target_type = 'channel' AND target_id = ? LIMIT 1`,
      )
      .get(opts.session.agent_group_id, opts.messagingGroup.id);
    if (!existing) {
      getDb()
        .prepare(
          `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
           VALUES (?, ?, 'channel', ?, ?)`,
        )
        .run(opts.session.agent_group_id, 'approval-card', opts.messagingGroup.id, new Date().toISOString());
    }
  }
  writeOutboundDirect(opts.session.agent_group_id, opts.session.id, {
    id: `approval-card-${opts.approvalId}`,
    kind: 'chat-sdk',
    platformId: opts.messagingGroup.platform_id,
    channelType: opts.messagingGroup.channel_type,
    threadId: opts.threadId,
    content: opts.cardPayload,
  });
  log.info('Approval card queued for durable retry', {
    approvalId: opts.approvalId,
    channelType: opts.messagingGroup.channel_type,
    platformId: opts.messagingGroup.platform_id,
  });
}
