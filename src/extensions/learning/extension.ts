import type { ChannelCallbackContext } from '../../shared/contracts/channel-callback.js';
import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { learningContextHook } from './context.js';
import { courseBoardRoute } from './course-board-route.js';
import { createLearningDeliveryPolicy } from './delivery-policy.js';
import { learningHost, learningInstall } from './host-context.js';
import { handleLearningHandoffTelegramCallback, handleLearningTelegramCallback } from './index.js';

function callbackDeps(ctx: ChannelCallbackContext) {
  return {
    editMessageReplyMarkup: (value: Parameters<ChannelCallbackContext['editMessageReplyMarkup']>[0]) =>
      ctx.editMessageReplyMarkup(value),
    answerCallbackQuery: (value: Parameters<ChannelCallbackContext['answerCallbackQuery']>[0]) =>
      ctx.answerCallbackQuery(value),
  };
}

export const learningHostExtension = defineHostExtension({
  id: 'learning',
  capabilities: ['agent', 'messages', 'sessions', 'logicalChannels'],
  setup(api) {
    learningInstall.set(api.install);
    learningHost.set({
      agent: api.agent,
      messages: api.messages,
      logicalChannels: api.logicalChannels,
      query: api.sessions.query,
    });
    api.on('before_wake', learningContextHook);
    api.registerChannelCallback({
      prefix: 'lui:',
      handle: (ctx) => handleLearningTelegramCallback(ctx.callback, callbackDeps(ctx)),
    });
    api.registerChannelCallback({
      prefix: 'lhn:',
      handle: (ctx) => handleLearningHandoffTelegramCallback(ctx.callback, callbackDeps(ctx)),
    });
    api.addDeliveryPolicyFactory((dependencies) => createLearningDeliveryPolicy(dependencies));
    api.registerBoardRoute(courseBoardRoute);
  },
});
