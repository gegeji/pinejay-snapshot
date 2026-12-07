import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getDb } from '../../shared/db/connection.js';
import {
  getLogicalChannel,
  getMessagingGroupByPlatform,
  getPrimaryLogicalChannelBinding,
  upsertLogicalChannel,
} from '../../shared/db/index.js';
import type { HostExtensionCapabilities } from '../../shared/contracts/host-capabilities.js';
import type { RecordRuntimeEventInput } from '../../shared/db/runtime-events.js';
import { log } from '../../shared/log.js';
import { noticeContent } from '../../shared/notifications/plain-notice.js';
import type { ReviewDelivery } from './review-publish.js';
import { HERMES_AGENT_GROUP_ID } from './review-service.js';

export const REVIEW_CHANNEL_ID = 'soul';
export const REVIEW_AGENT_GROUP_ID = 'soul_agent';
export const ADOPTABLE_TEMPLATE_CHANNEL_ID = 'qa_generic_soul';

export function ensureReviewChannel(now: Date): void {
  if (!getAgentGroup(REVIEW_AGENT_GROUP_ID)) return;
  if (!getLogicalChannel(REVIEW_CHANNEL_ID)) {
    upsertLogicalChannel({
      id: REVIEW_CHANNEL_ID,
      name: 'soul',
      kind: 'front',
      agent_group_id: REVIEW_AGENT_GROUP_ID,
      created_at: now.toISOString(),
    });
    log.info('hermes review: created the soul logical channel');
  }
  const db = getDb();
  const topic = db
    .prepare(
      `SELECT id, thread_id FROM logical_channel_bindings
        WHERE logical_channel_id = ? AND channel_type = 'telegram' AND role = 'primary'
          AND thread_id IS NOT NULL AND thread_id != platform_id
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
    )
    .get(ADOPTABLE_TEMPLATE_CHANNEL_ID) as { id: string; thread_id: string } | undefined;
  if (!topic) return;
  const demoted = db.transaction(() => {
    const changes = db
      .prepare(
        `UPDATE logical_channel_bindings
            SET role = 'secondary'
          WHERE logical_channel_id = ? AND role = 'primary'`,
      )
      .run(REVIEW_CHANNEL_ID).changes;
    db.prepare(`UPDATE logical_channel_bindings SET logical_channel_id = ? WHERE id = ?`).run(
      REVIEW_CHANNEL_ID,
      topic.id,
    );
    return changes;
  })();
  log.info('hermes review: made the soul topic the review channel primary binding', {
    from: ADOPTABLE_TEMPLATE_CHANNEL_ID,
    to: REVIEW_CHANNEL_ID,
    bindingId: topic.id,
    threadId: topic.thread_id,
    demotedPrimaries: demoted,
  });
}

export function createReviewDelivery(
  capabilities: Pick<HostExtensionCapabilities, 'sessions' | 'messages'>,
): ReviewDelivery {
  return {
    send({ messageId, text, keyboard }) {
      const binding = getPrimaryLogicalChannelBinding(REVIEW_CHANNEL_ID);
      if (!binding) return null;
      const messagingGroup = getMessagingGroupByPlatform(binding.channel_type, binding.platform_id);
      if (!messagingGroup) return null;
      const { sessionId } = capabilities.sessions.resolve(REVIEW_AGENT_GROUP_ID, {
        kind: 'logical-channel',
        logicalChannelId: REVIEW_CHANNEL_ID,
        messagingGroupId: messagingGroup.id,
        threadId: binding.thread_id,
      });
      capabilities.messages.send(REVIEW_AGENT_GROUP_ID, sessionId, {
        id: messageId,
        kind: 'chat',
        platformId: binding.platform_id,
        channelType: binding.channel_type,
        threadId: binding.thread_id,
        content: JSON.stringify({ ...noticeContent(text), inline_keyboard: keyboard }),
      });
      return messageId;
    },
  };
}

export function createSoulHandOffDelivery(input: {
  readonly direct: ReviewDelivery;
  readonly soulEnabled: () => boolean;
  readonly wakesOn: () => boolean;
  readonly recordEvent: (event: RecordRuntimeEventInput) => void;
}): ReviewDelivery {
  return {
    send(message) {
      if (!input.soulEnabled() || !input.wakesOn()) return input.direct.send(message);
      input.recordEvent({
        severity: 'info',
        summary: 'Hermes review item handed to Soul',
        agentGroupId: HERMES_AGENT_GROUP_ID,
        detail: {
          kind: 'hermes.review-handed',
          item: message.messageId.replace(/^hermes-review:/, ''),
          text: message.text,
        },
      });
      return message.messageId;
    },
  };
}
