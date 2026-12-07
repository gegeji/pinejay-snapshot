import type { DeliveryPolicy } from '../../shared/contracts/delivery-policy.js';
import { normalizeOptions } from '../../shared/channels/ask-question.js';
import { getDb, hasTable } from '../../shared/db/connection.js';
import { createPendingQuestion, getPendingApproval, getPendingQuestion } from '../../shared/db/sessions.js';
import { log } from '../../shared/log.js';
import { TEST_DELIVERY_CAPTURE_CHANNEL } from '../delivery/test-delivery-capture.js';

const ASK_QUESTION_CONTENT_TYPE = 'ask_question';

export const interactiveDeliveryPolicy: DeliveryPolicy = {
  componentId: 'core:interactive',
  afterContentParsed: async (input) => ({ decision: 'continue', ...input }),
  async afterDestinationAuthorized(input) {
    const { message, session } = input;
    const content = message.content;
    if (
      content.type === ASK_QUESTION_CONTENT_TYPE &&
      content.questionId &&
      message.channel_type !== TEST_DELIVERY_CAPTURE_CHANNEL &&
      hasTable(getDb(), 'pending_questions') &&
      !getPendingApproval(String(content.questionId))
    ) {
      const title = content.title as string | undefined;
      const rawOptions = content.options as unknown;
      if (!title || !Array.isArray(rawOptions)) {
        log.error('ask_question missing required title/options — not persisting', {
          questionId: content.questionId,
        });
      } else {
        const existingQuestion = getPendingQuestion(String(content.questionId));
        if (!existingQuestion) {
          createPendingQuestion({
            question_id: String(content.questionId),
            session_id: session.id,
            message_out_id: message.id,
            platform_id: message.platform_id,
            channel_type: message.channel_type,
            thread_id: message.thread_id,
            title,
            options: normalizeOptions(rawOptions as never),
            created_at: new Date().toISOString(),
          });
          log.info('Pending question created', { questionId: content.questionId, sessionId: session.id });
        } else if (existingQuestion.message_out_id === message.id && existingQuestion.session_id === session.id) {
          log.info('Pending question already exists for retry', {
            questionId: content.questionId,
            sessionId: session.id,
          });
        } else {
          throw new Error(`pending question id collision: ${content.questionId}`);
        }
      }
    }
    return { decision: 'continue', ...input };
  },
  beforeChannelSend: async (input) => ({ decision: 'continue', ...input }),
  completeAttempt: async () => {},
};
