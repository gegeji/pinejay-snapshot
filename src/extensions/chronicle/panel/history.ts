import type { HostSessionQueries } from '../../../shared/contracts/host-capabilities.js';
import { CHRONICLE_WEB_AGENT_ID, CHRONICLE_WEB_PLATFORM_ID } from '../web/bootstrap.js';
import { getMessagingGroupByPlatform } from '../../../shared/db/messaging-groups.js';
import { findSessionForAgent } from '../../../shared/db/sessions.js';

export interface HistoryRow {
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
}

export function reconstructConversation(threadId: string, chatTurns: HostSessionQueries['chatTurns']): HistoryRow[] {
  const mg = getMessagingGroupByPlatform('web', CHRONICLE_WEB_PLATFORM_ID);
  if (!mg) return [];
  const session = findSessionForAgent(CHRONICLE_WEB_AGENT_ID, mg.id, threadId);
  if (!session) return [];
  return chatTurns(CHRONICLE_WEB_AGENT_ID, session.id).map((turn) => ({
    role: turn.role,
    content: turn.text,
    timestamp: turn.timestamp,
  }));
}
