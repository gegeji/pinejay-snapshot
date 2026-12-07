import type { DeliveryPolicy, DeliveryPolicyStageInput } from '../../shared/contracts/delivery-policy.js';
import { noticeContentWithExpandableQuote } from '../../shared/notifications/plain-notice.js';
import { readingPlainValue } from '../../shared/util/reading-navigation.js';
import { SOUL_AGENT_GROUP_ID } from './instruction-fragment.js';

const pass = async ({ message, state }: DeliveryPolicyStageInput) => ({
  decision: 'continue' as const,
  message,
  state,
});

export function withCollapsedBasis(content: Record<string, unknown>): Record<string, unknown> {
  const { body, basis, text } = content;
  if (typeof body !== 'string' || typeof basis !== 'string' || typeof text !== 'string') return content;
  if (content.operation !== undefined || content.files !== undefined || content.reading_rich_html !== undefined) {
    return content;
  }
  const { body: _body, basis: _basis, ...rest } = content;
  return {
    ...rest,
    ...noticeContentWithExpandableQuote({
      body: readingPlainValue(body),
      quote: readingPlainValue(basis),
      fallback: readingPlainValue(text),
    }),
  };
}

export const soulDeliveryPolicy: DeliveryPolicy = {
  componentId: 'soul',
  async afterContentParsed({ message, session, state }) {
    if (session.agent_group_id !== SOUL_AGENT_GROUP_ID) return { decision: 'continue', message, state };
    return {
      decision: 'continue',
      message: { ...message, content: { ...withCollapsedBasis(message.content), link_preview: false } },
      state,
    };
  },
  afterDestinationAuthorized: pass,
  beforeChannelSend: pass,
  async completeAttempt() {},
};
