import { getSession } from '../../../shared/db/sessions.js';
import { CHRONICLE_CHECK_ASSISTANT_GROUP_ID, checkAssistantThreadRequest } from '../db/access-policy.js';

export function checkAssistantSessionRequest(sessionId: string): number | null {
  try {
    const session = getSession(sessionId);
    if (!session || session.agent_group_id !== CHRONICLE_CHECK_ASSISTANT_GROUP_ID || session.status !== 'active')
      return null;
    return checkAssistantThreadRequest(session.thread_id);
  } catch {
    return null;
  }
}
