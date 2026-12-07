import type { Session } from '../../shared/types.js';

export function sessionNameOf(session: Session, logicalChannelName: string | undefined, agentName: string): string {
  return logicalChannelName || agentName || session.id.slice(0, 12);
}

export function topicNameOf(session: Session, titleOf: (threadId: string) => string | undefined): string | null {
  return (session.thread_id ? titleOf(session.thread_id) : undefined) || null;
}

export function channelTypeOf(session: Session, messagingGroupChannelType?: string | null): string | null {
  const tid = session.thread_id;
  if (tid?.includes(':')) {
    const prefix = tid.split(':')[0];
    if (prefix && prefix !== 'mg') return prefix;
  }
  return messagingGroupChannelType || null;
}
