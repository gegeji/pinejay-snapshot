import type Database from 'better-sqlite3';

import type { DeliveryAddress } from './channels/adapter.js';

export const LIVE_TEST_LOGICAL_CHANNEL_ID = 'qa_generic_test_channel';

export function injectAcknowledgementTimeoutMs(runTimeoutMs: number): number {
  return Math.min(runTimeoutMs, 60_000);
}

export function hasInjectReplyPayload(text: string, verifiedFileByteLengths: readonly number[]): boolean {
  return text.trim().length > 0 || verifiedFileByteLengths.some((bytes) => Number.isFinite(bytes) && bytes > 0);
}

export interface LiveTestReceiver {
  logicalChannelId: string;
  logicalChannelName: string;
  agentGroupId: string;
  address: DeliveryAddress;
}

type ReceiverRow = {
  logicalChannelId: string;
  logicalChannelName: string;
  agentGroupId: string;
  archivedAt: string | null;
  channelType: string;
  platformId: string;
  threadId: string | null;
};

export function resolveLiveTestReceiver(db: Pick<Database.Database, 'prepare'>): LiveTestReceiver {
  const row = db
    .prepare(
      `SELECT lc.id AS logicalChannelId,
              lc.name AS logicalChannelName,
              lc.agent_group_id AS agentGroupId,
              ag.archived_at AS archivedAt,
              b.channel_type AS channelType,
              b.platform_id AS platformId,
              b.thread_id AS threadId
         FROM logical_channels lc
         JOIN logical_channel_bindings b
           ON b.logical_channel_id = lc.id
          AND b.role = 'primary'
         JOIN agent_groups ag
           ON ag.id = lc.agent_group_id
        WHERE lc.id = ?
        LIMIT 1`,
    )
    .get(LIVE_TEST_LOGICAL_CHANNEL_ID) as ReceiverRow | undefined;

  if (!row) {
    throw new Error(`live test receiver ${LIVE_TEST_LOGICAL_CHANNEL_ID} is not registered with a primary binding`);
  }
  if (row.archivedAt !== null) {
    throw new Error(`live test receiver ${LIVE_TEST_LOGICAL_CHANNEL_ID} is archived`);
  }
  if (row.channelType !== 'telegram') {
    throw new Error(`live test receiver ${LIVE_TEST_LOGICAL_CHANNEL_ID} must use Telegram, got ${row.channelType}`);
  }
  if (!row.platformId || !row.threadId) {
    throw new Error(`live test receiver ${LIVE_TEST_LOGICAL_CHANNEL_ID} must bind a Telegram topic`);
  }

  return {
    logicalChannelId: row.logicalChannelId,
    logicalChannelName: row.logicalChannelName,
    agentGroupId: row.agentGroupId,
    address: {
      channelType: row.channelType,
      platformId: row.platformId,
      threadId: row.threadId,
    },
  };
}

export function isReplyToInjectedInbound(inReplyTo: string | null, inboundMessageId: string): boolean {
  return inReplyTo === inboundMessageId || (inReplyTo !== null && inReplyTo.startsWith(`${inboundMessageId}:`));
}

export function replyAddressForInjectTest(
  live: boolean,
  captureAddress: DeliveryAddress,
  receiver: LiveTestReceiver | null,
): DeliveryAddress {
  if (!live) return captureAddress;
  if (!receiver) throw new Error('live inject-test requires a resolved test receiver');
  return receiver.address;
}
