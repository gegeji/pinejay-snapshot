import type { ChannelSendMethod } from '../../shared/contracts/host-hooks.js';
import { log } from '../../shared/log.js';
import { maybeCreateTelegramTtsDelivery } from './telegram.js';

export const telegramVoiceSendMethod: ChannelSendMethod = {
  name: 'telegram voice',
  channelTypes: ['telegram'],
  timeoutMs: null,
  async handle(plan, context) {
    if (plan.method !== 'text') return undefined;
    const content = { ...plan.content };
    if (context.controlsOnFinalPart) delete content.inline_keyboard;
    try {
      const voice = await maybeCreateTelegramTtsDelivery(
        {
          channelType: context.channelType,
          platformId: context.platformId,
          threadId: context.threadId,
          kind: plan.kind,
          content,
          agentGroupId: context.agentGroupId,
          sessionId: context.sessionId,
          messageId: context.messageId,
          inReplyTo: context.inReplyTo ?? null,
        },
        {
          notify: async (text) => {
            try {
              await context.sendNotice(text);
            } catch (err) {
              log.warn('Failed to send TTS notice', { messageId: context.messageId, err });
            }
          },
        },
      );
      if (!voice) return undefined;
      return { method: 'voice', kind: voice.kind, content: voice.content, files: voice.files };
    } catch (err) {
      log.warn('Telegram voice send method failed; falling back to text delivery', {
        messageId: context.messageId,
        sessionId: context.sessionId,
        agentGroupId: context.agentGroupId,
        err,
      });
      return undefined;
    }
  },
};
