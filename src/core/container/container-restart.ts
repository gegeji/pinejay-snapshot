import { isContainerRunning, killContainer, wakeContainer } from './container-runner.js';
import { getSession, getSessionsByAgentGroup } from '../../shared/db/sessions.js';
import { log } from '../../shared/log.js';
import { writeSessionMessage } from '../session/session-manager.js';

export function restartAgentGroupContainers(agentGroupId: string, reason: string, wakeMessage?: string): number {
  const sessions = getSessionsByAgentGroup(agentGroupId).filter(
    (s) => s.status === 'active' && isContainerRunning(s.id),
  );

  for (const session of sessions) restartSessionContainer(agentGroupId, session.id, reason, wakeMessage);

  if (sessions.length > 0) {
    log.info('Restarting agent group containers', { agentGroupId, reason, count: sessions.length });
  }
  return sessions.length;
}

export function restartSessionContainer(
  agentGroupId: string,
  sessionId: string,
  reason: string,
  wakeMessage?: string,
): void {
  if (wakeMessage) {
    writeSessionMessage(agentGroupId, sessionId, {
      id: `restart-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      platformId: agentGroupId,
      channelType: 'agent',
      threadId: null,
      content: JSON.stringify({
        text: wakeMessage,
        sender: 'system',
        senderId: 'system',
      }),
      onWake: 1,
    });
  }
  if (wakeMessage) respawnSessionContainer(sessionId, reason);
  else killContainer(sessionId, reason, undefined);
}

export function respawnSessionContainer(sessionId: string, reason: string): void {
  killContainer(sessionId, reason, () => {
    const s = getSession(sessionId);
    if (s) wakeContainer(s);
  });
}
