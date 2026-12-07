import { getRunningSessions, getSession } from '../../shared/db/sessions.js';
import type { Session } from '../../shared/types.js';

const requested = new Set<string>();

export function requestPromptDelivery(sessionId: string): void {
  requested.add(sessionId);
}

export function selectActivePollSessions(isDraining: (sessionId: string) => boolean): Session[] {
  const sessions = [...getRunningSessions()];
  if (requested.size === 0) return sessions;
  const seen = new Set(sessions.map((session) => session.id));
  for (const sessionId of [...requested]) {
    if (isDraining(sessionId)) continue;
    requested.delete(sessionId);
    if (seen.has(sessionId)) continue;
    const session = getSession(sessionId);
    if (session?.status !== 'active') continue;
    seen.add(sessionId);
    sessions.push(session);
  }
  return sessions;
}
