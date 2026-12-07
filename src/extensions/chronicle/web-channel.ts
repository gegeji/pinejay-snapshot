import { log } from '../../shared/log.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { chronicleSseHub } from './panel/sse-hub.js';
import { CHECK_ASSISTANT_PLATFORM_ID } from './web/bootstrap.js';
import type { ChannelAdapter, ChannelSetup, OutboundMessage } from '../../shared/channels/adapter.js';
import { extractOutboundText } from '../../shared/channels/outbound-text.js';

export const WEB_PLATFORM_ID = 'chronicle-panel';
export { CHECK_ASSISTANT_PLATFORM_ID };
const WEB_PLATFORM_IDS: ReadonlySet<string> = new Set([WEB_PLATFORM_ID, CHECK_ASSISTANT_PLATFORM_ID]);
export const WEB_CHANNEL_TYPE = 'web';

let activeSetup: ChannelSetup | null = null;

export function createWebAdapter(): ChannelAdapter {
  return {
    name: 'web',
    channelType: WEB_CHANNEL_TYPE,
    supportsThreads: true,

    async setup(config: ChannelSetup): Promise<void> {
      activeSetup = config;
      log.info('web channel ready', { platformId: WEB_PLATFORM_ID });
    },

    stopAccepting(): void {
      activeSetup = null;
    },

    async teardown(): Promise<void> {
      activeSetup = null;
    },

    isConnected(): boolean {
      return activeSetup !== null;
    },

    async deliver(platformId, threadId, message: OutboundMessage): Promise<string | undefined> {
      if (!WEB_PLATFORM_IDS.has(platformId) || !threadId) return undefined;
      const text = extractOutboundText(message);
      if (text === null) return undefined;
      chronicleSseHub.broadcast(threadId, { role: 'assistant', content: text });
      return undefined;
    },
  };
}

export async function submitWebMessage(
  threadId: string,
  text: string,
  platformId: string = WEB_PLATFORM_ID,
): Promise<string> {
  if (!activeSetup) throw new Error('web channel not ready');
  const id = newId('web');
  await activeSetup.onInbound(platformId, threadId, {
    id,
    kind: 'chat',
    timestamp: new Date().toISOString(),
    content: {
      text,
      sender: 'web',
      senderId: `web:${platformId}`,
    },
  });
  return id;
}
