import { requestWake } from '../../core/container/request-wake.js';
import { getSession } from '../db/sessions.js';
import { log } from '../log.js';
import { writeSessionMessage } from '../../core/session/session-manager.js';
import type { Session } from '../types.js';
import { newId } from '../contracts/shared/ids.js';

export interface WriteSystemChatOptions {
  idPrefix: string;
  wake: boolean;
  onWake?: 0 | 1;
}

type SystemChatSession = Pick<Session, 'id' | 'agent_group_id'>;

export function writeSystemChat(session: SystemChatSession, text: string, opts: WriteSystemChatOptions): void {
  const id = newId(opts.idPrefix);
  writeSessionMessage(session.agent_group_id, session.id, {
    id,
    kind: 'chat',
    timestamp: new Date().toISOString(),
    platformId: session.agent_group_id,
    channelType: 'agent',
    threadId: null,
    content: JSON.stringify({ text, sender: 'system', senderId: 'system' }),
    onWake: opts.onWake,
    hostNotice: true,
  });
  if (opts.wake) {
    const fresh = getSession(session.id);
    if (fresh) {
      requestWake(fresh, 'notify', { messageId: id }).catch((err) =>
        log.error('Failed to wake container after notification', { err }),
      );
    }
  }
}
