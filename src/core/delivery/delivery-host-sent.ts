import type Database from 'better-sqlite3';

import { recordHostSentMessage } from '../../shared/db/session-db.js';
import { log } from '../../shared/log.js';
import type { Session } from '../../shared/types.js';

export interface DeliveredHostMessage {
  id: string;
  kind: string;
  channel_type: string | null;
  platform_id: string | null;
  thread_id: string | null;
  content: string;
}

export function isUserVisibleHostMessage(msg: Pick<DeliveredHostMessage, 'kind' | 'channel_type'>): boolean {
  return msg.kind !== 'system' && msg.channel_type !== 'agent';
}

export async function recordDeliveredHostMessage(
  session: Session,
  msg: DeliveredHostMessage,
  withInboundDb: (fn: (db: Database.Database) => void) => Promise<void>,
): Promise<void> {
  if (!isUserVisibleHostMessage(msg)) return;
  try {
    await withInboundDb((db) => {
      recordHostSentMessage(db, {
        id: msg.id,
        kind: msg.kind,
        timestamp: new Date().toISOString(),
        channelType: msg.channel_type,
        platformId: msg.platform_id,
        threadId: msg.thread_id,
        content: msg.content,
      });
    });
  } catch (err) {
    log.warn('Failed to record a delivered Host message for the chat export', {
      messageId: msg.id,
      sessionId: session.id,
      agentGroupId: session.agent_group_id,
      err,
    });
  }
}
