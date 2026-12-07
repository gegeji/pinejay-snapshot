import { randomUUID } from 'crypto';

import {
  type OutboundFile,
  type PlatformCallReceiptController,
  type PreviewContent,
  type PreviewOutcome,
  type PreviewResult,
  type PreviewTarget,
  type StreamingMode,
} from '../../shared/channels/adapter.js';
import { getChannelAdapter, isChannelRegistered } from '../../shared/channels/channel-registry.js';
import { contentDisablesLinkPreviews, deliverWithLinkPreviews } from '../../shared/channels/link-previews.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { log } from '../../shared/log.js';
import { PermanentDeliveryError } from './delivery-errors.js';

export interface ChannelDeliveryAdapter {
  deliver(
    channelType: string,
    platformId: string,
    threadId: string | null,
    kind: string,
    content: string,
    files?: OutboundFile[],
    receiptController?: PlatformCallReceiptController,
  ): Promise<string | undefined>;
  setTyping?(channelType: string, platformId: string, threadId: string | null): Promise<void>;
  streamingMode?(channelType: string, platformId: string, threadId: string | null): StreamingMode;
  updatePreview?(
    channelType: string,
    target: PreviewTarget,
    content: PreviewContent,
    signal?: AbortSignal,
  ): Promise<PreviewResult>;
  closePreview?(channelType: string, target: PreviewTarget, outcome: PreviewOutcome): Promise<void>;
}

let deliveryAdapter: ChannelDeliveryAdapter | null = null;

export function getDeliveryAdapter(): ChannelDeliveryAdapter | null {
  return deliveryAdapter;
}

export function setDeliveryAdapter(adapter: ChannelDeliveryAdapter | null): void {
  deliveryAdapter = adapter;
}

export function createChannelRegistryDeliveryAdapter(options: { rehearsal: boolean }): ChannelDeliveryAdapter {
  const { rehearsal } = options;
  return {
    async deliver(channelType, platformId, threadId, kind, content, files, receiptController) {
      if (rehearsal) {
        const platformMsgId = `rehearsal:${randomUUID()}`;
        recordRuntimeEvent({
          severity: 'info',
          summary: 'Rehearsal send captured instead of delivered',
          detail: { kind: 'delivery.test-captured', messageId: platformMsgId, channelType },
        });
        log.info('Rehearsal send captured', { channelType, platformId, kind, platformMsgId });
        return platformMsgId;
      }
      const adapter = getChannelAdapter(channelType);
      if (!adapter) {
        if (isChannelRegistered(channelType)) throw new Error(`No adapter for channel type ${channelType}`);
        throw new PermanentDeliveryError(`No adapter for channel type ${channelType}`, {
          reason: 'no-channel-adapter',
          throwSite: 'src/core/delivery/delivery-adapter.ts:createChannelRegistryDeliveryAdapter',
          errorClass: 'ConfigError',
        });
      }
      const parsed: unknown = JSON.parse(content);
      return deliverWithLinkPreviews(contentDisablesLinkPreviews(parsed), () =>
        adapter.deliver(platformId, threadId, { kind, content: parsed, files }, receiptController),
      );
    },
    async setTyping(channelType, platformId, threadId) {
      if (rehearsal) return;
      const adapter = getChannelAdapter(channelType);
      await adapter?.setTyping?.(platformId, threadId);
    },
    streamingMode(channelType, platformId, threadId) {
      if (rehearsal) return 'none';
      return getChannelAdapter(channelType)?.streamingMode?.(platformId, threadId) ?? 'none';
    },
    async updatePreview(channelType, target, content, signal) {
      const adapter = getChannelAdapter(channelType);
      if (!adapter?.updatePreview) return { ok: false, permanent: true, reason: 'channel has no preview' };
      return adapter.updatePreview(target, content, signal);
    },
    async closePreview(channelType, target, outcome) {
      await getChannelAdapter(channelType)?.closePreview?.(target, outcome);
    },
  };
}
