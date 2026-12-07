import type { BeforeWakeHook } from '../../shared/contracts/host-hooks.js';
import type {
  InboundInterceptorContext,
  InboundInterceptorResult,
  RouterExtensionContribution,
} from '../../shared/contracts/router-extension.js';
import { getSession } from '../../shared/db/sessions.js';
import { getPrimaryLogicalChannelBinding } from '../../shared/db/logical-channels.js';
import { log } from '../../shared/log.js';
import { tryInterceptUndo } from '../feedback/router-hook.js';
import { undoMostRecentAutoRule } from '../feedback/undo.js';
import { writeOutboundDirect } from '../../core/session/session-manager.js';
import { newId } from '../../shared/contracts/shared/ids.js';

import { feedChatBriefingBlock } from './briefing-lookup.js';
import { getFeedDb } from './db.js';
import { FEED_LOGICAL_CHANNEL_ID } from './delivery-bridge.js';
import { feedsHost, feedsPeerEnabled } from './host-context.js';
import { selectBriefingByMessageRef } from './queries.js';

const FEED_GROUP_ID = 'feed_intel';

const curationRulesPathForInterceptor = (): string => feedsHost.get().install.curationRulesPath();

async function interceptFeedDigestReply(ctx: InboundInterceptorContext): Promise<InboundInterceptorResult> {
  if (ctx.branch !== 'reply-target' || ctx.session.agent_group_id !== FEED_GROUP_ID) return { handled: false };
  const session = ctx.session;

  const userId = ctx.userId ?? 'unknown';

  const intercepted =
    feedsPeerEnabled('feedback') &&
    (await tryInterceptUndo({
      text: ctx.text,
      channel: ctx.event.channelType,
      user_id: userId,
      undo: () =>
        undoMostRecentAutoRule({
          db: getFeedDb(),
          curationRulesPath: curationRulesPathForInterceptor(),
          channel: ctx.event.channelType,
          user_id: userId,
        }),
      ack: (message) => {
        try {
          writeOutboundDirect(session.agent_group_id, session.id, {
            id: newId('undo-ack'),
            kind: 'chat',
            platformId: ctx.deliveryAddress.platformId,
            channelType: ctx.deliveryAddress.channelType,
            threadId: ctx.deliveryAddress.threadId,
            content: JSON.stringify({ text: message }),
          });
        } catch (err) {
          log.error('Undo confirmation write failed; the undo stands and the reply stays claimed', {
            sessionId: session.id,
            userId: ctx.userId,
            channelType: ctx.event.channelType,
            err,
          });
        }
      },
    }));
  if (intercepted) {
    log.info('Undo intercepted at router (feed_intel not woken)', {
      sessionId: session.id,
      userId: ctx.userId,
      channelType: ctx.event.channelType,
    });
    return { handled: true };
  }

  if (!ctx.quotedPlatformMessageId) return { handled: false };
  const briefing = selectBriefingByMessageRef(getFeedDb(), ctx.quotedPlatformMessageId);
  if (!briefing) return { handled: false };

  const feedback = {
    raw_text: ctx.text,
    original_item_ids: briefing.item_ids,
    digest_briefing_id: briefing.id,
    original_message_id: ctx.quotedPlatformMessageId,
    channel: ctx.event.channelType,
    user_id: ctx.userId,
  };

  return {
    handled: true,
    deliverTask: {
      kind: 'feedback_alpha',
      prompt: [
        'A user replied to a feed digest you sent. Run the feedback_alpha branch in CLAUDE.static.md.',
        'If the reply asks about what an item says rather than how to filter the feed, it is a question, not feedback:',
        'answer it from the briefing context, search_feed_briefings and read_feed_item, and do not derive a rule.',
        '',
        'Use the payload fields below verbatim — do not re-derive item_ids or briefing_id.',
        'Exit after one round-trip; this is a fresh ephemeral session.',
        '',
        'Feedback payload:',
        JSON.stringify(feedback),
      ].join('\n'),
      content: feedback,
      turnText: ctx.text,
      logContext: { briefingId: briefing.id, itemCount: briefing.item_ids.length, userId: ctx.userId },
    },
  };
}

export const feedBriefingContextHook: BeforeWakeHook = {
  name: 'briefing-context',
  handle: (_entries, context) => {
    if (context.agentGroupId !== FEED_GROUP_ID || !context.target) return undefined;
    const session = getSession(context.sessionId);
    const binding = getPrimaryLogicalChannelBinding(FEED_LOGICAL_CHANNEL_ID);
    const { target } = context;
    const block = feedChatBriefingBlock(
      getFeedDb(),
      {
        id: target.messageId,
        kind: target.kind,
        content: target.content,
        platform_id: target.route.platformId,
        thread_id: target.route.threadId,
      },
      {
        isFeedChannelSession: session?.logical_channel_id === FEED_LOGICAL_CHANNEL_ID,
        feedTopic: binding ? { platformId: binding.platform_id, threadId: binding.thread_id } : null,
      },
    );
    return block ? [{ label: 'feed-briefing-context', text: block }] : undefined;
  },
};

export const feedsRouterExtensionContribution: RouterExtensionContribution = Object.freeze({
  componentId: 'feeds',
  interceptors: Object.freeze([{ name: 'digest-reply', intercept: interceptFeedDigestReply }]),
});
