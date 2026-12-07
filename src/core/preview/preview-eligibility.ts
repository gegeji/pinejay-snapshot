import { getChannelAdapter } from '../../shared/channels/channel-registry.js';
import { getMessagingGroup } from '../../shared/db/messaging-groups.js';
import { log } from '../../shared/log.js';
import type { Session } from '../../shared/types.js';

export function sessionGetsPreview(session: Pick<Session, 'messaging_group_id' | 'thread_id'>): boolean {
  try {
    if (!session.messaging_group_id) return false;
    const group = getMessagingGroup(session.messaging_group_id);
    if (!group) return false;
    const mode = getChannelAdapter(group.channel_type)?.streamingMode?.(group.platform_id, session.thread_id);
    return mode === 'draft' || mode === 'edit';
  } catch (err) {
    log.debug('Preview eligibility check failed', { err });
    return false;
  }
}
