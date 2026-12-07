import { getChannelAdapter } from '../../shared/channels/channel-registry.js';
import {
  getMessagingGroup,
  getMessagingGroupByPlatform,
  createMessagingGroup,
} from '../../shared/db/messaging-groups.js';
import { log } from '../../shared/log.js';
import type { MessagingGroup, User } from '../../shared/types.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { getUser } from './db/users.js';
import { getUserDm, upsertUserDm } from './db/user-dms.js';

export async function ensureUserDm(
  userId: string,
  { privacySafeLogs = false }: { privacySafeLogs?: boolean } = {},
): Promise<MessagingGroup | null> {
  const user = getUser(userId);
  if (!user) {
    log.warn('ensureUserDm: user not found', privacySafeLogs ? undefined : { userId });
    return null;
  }

  const { channelType, handle } = parseUserId(user);
  if (!channelType || !handle) {
    log.warn('ensureUserDm: user id not namespaced', privacySafeLogs ? undefined : { userId });
    return null;
  }

  const cached = getUserDm(userId, channelType);
  if (cached) {
    const mg = getMessagingGroup(cached.messaging_group_id);
    if (mg) return mg;
    log.warn(
      'ensureUserDm: cached row references missing messaging_group, re-resolving',
      privacySafeLogs ? { channelType } : { userId, messagingGroupId: cached.messaging_group_id },
    );
  }

  const dmPlatformId = await resolveDmPlatformId(channelType, handle, userId, privacySafeLogs);
  if (!dmPlatformId) return null;

  const now = new Date().toISOString();
  let mg = getMessagingGroupByPlatform(channelType, dmPlatformId);
  if (!mg) {
    const mgId = newId('mg');
    mg = {
      id: mgId,
      channel_type: channelType,
      platform_id: dmPlatformId,
      name: user.display_name,
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now,
    };
    createMessagingGroup(mg);
    log.info(
      'ensureUserDm: created DM messaging_group',
      privacySafeLogs ? { channelType } : { userId, channelType, messagingGroupId: mgId },
    );
  }

  upsertUserDm({
    user_id: userId,
    channel_type: channelType,
    messaging_group_id: mg.id,
    resolved_at: now,
  });

  return mg;
}

async function resolveDmPlatformId(
  channelType: string,
  handle: string,
  userId: string,
  privacySafeLogs: boolean,
): Promise<string | null> {
  const adapter = getChannelAdapter(channelType);
  if (!adapter) {
    log.warn('ensureUserDm: no adapter for channel', privacySafeLogs ? { channelType } : { channelType, userId });
    return null;
  }
  if (!adapter.openDM) {
    return handle;
  }
  try {
    return await adapter.openDM(handle);
  } catch (err) {
    log.error(
      'ensureUserDm: adapter.openDM failed',
      privacySafeLogs ? { channelType } : { channelType, handle, userId, err },
    );
    return null;
  }
}

function parseUserId(user: User): { channelType: string; handle: string } | { channelType: null; handle: null } {
  const idx = user.id.indexOf(':');
  if (idx < 0) return { channelType: null, handle: null };
  const prefix = user.id.slice(0, idx);
  const handle = user.id.slice(idx + 1);
  if (!prefix || !handle) return { channelType: null, handle: null };
  if (!getChannelAdapter(prefix) && user.kind && getChannelAdapter(user.kind)) {
    return { channelType: user.kind, handle: user.id };
  }
  return { channelType: prefix, handle };
}
