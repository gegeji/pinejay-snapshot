import { getDb, hasTable } from '../../shared/db/connection.js';
import { deletePendingQuestion, getPendingQuestion, getSession } from '../../shared/db/sessions.js';
import type { ResponseDisposition, ResponseHandler, ResponsePayload } from '../../shared/contracts/response-handler.js';
import { log } from '../../shared/log.js';
import type { HostAgentCapabilities } from '../../shared/contracts/host-capabilities.js';

const handleInteractiveResponse =
  (notify: HostAgentCapabilities['notify']) =>
  async (payload: ResponsePayload): Promise<ResponseDisposition> => {
    if (!hasTable(getDb(), 'pending_questions')) return 'unclaimed';

    const pq = getPendingQuestion(payload.questionId);
    if (!pq) return 'unclaimed';

    const session = getSession(pq.session_id);
    if (!session) {
      log.warn('Session not found for pending question', { questionId: payload.questionId, sessionId: pq.session_id });
      deletePendingQuestion(payload.questionId);
      return 'acknowledge';
    }

    await notify(
      session.agent_group_id,
      session.id,
      {
        id: `qr-${payload.questionId}-${Date.now()}`,
        kind: 'system',
        route: { platformId: pq.platform_id, channelType: pq.channel_type, threadId: pq.thread_id },
        content: JSON.stringify({
          type: 'question_response',
          questionId: payload.questionId,
          selectedOption: payload.value,
          userId: payload.userId ?? '',
        }),
      },
      {
        onWritten: () => {
          deletePendingQuestion(payload.questionId);
          log.info('Question response routed', {
            questionId: payload.questionId,
            selectedOption: payload.value,
            sessionId: session.id,
          });
        },
      },
    );
    return 'acknowledge';
  };

export function createInteractiveResponseHandler(notify: HostAgentCapabilities['notify']): ResponseHandler {
  return handleInteractiveResponse(notify);
}
