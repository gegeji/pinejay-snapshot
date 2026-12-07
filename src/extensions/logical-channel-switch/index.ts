import { randomUUID } from 'node:crypto';
import {
  getAllLogicalChannels,
  getLogicalChannel,
  getLogicalChannelBinding,
  logicalChannelHasDifferentTelegramTopicBinding,
  upsertLogicalChannelBinding,
} from '../../shared/db/logical-channels.js';
import { isOwner } from '../../core/permissions/db/user-roles.js';
import { deletePendingLogicalChannelBindingsForEndpoint } from './pending-logical-channel-bindings.js';
import { resolveChannelSelector, type SelectableChannel } from './selector.js';

export type SwitchOpts = {
  channelType: string;
  platformId: string;
  threadId: string | null;
  selector: string;
  requestingUserId: string;
};

export type SwitchableChannel = SelectableChannel & {
  agentGroupId: string;
  createdAt: string;
  isCurrent: boolean;
};

export type SwitchResult =
  | { ok: true; previous: string | null; current: string; unchanged: boolean }
  | { ok: false; error: 'not_owner' | 'policy_blocked' }
  | { ok: false; error: 'logical_channel_not_found'; suggestions: SwitchableChannel[]; total: number }
  | { ok: false; error: 'ambiguous'; candidates: SwitchableChannel[] }
  | { ok: false; error: 'index_out_of_range'; index: number; total: number };

export function switchLogicalChannel(opts: SwitchOpts): SwitchResult {
  if (!isOwner(opts.requestingUserId)) {
    return { ok: false, error: 'not_owner' };
  }

  const channels = listSwitchableChannels(opts.requestingUserId, opts);
  const resolution = resolveChannelSelector(opts.selector, channels);
  switch (resolution.kind) {
    case 'ambiguous':
      return { ok: false, error: 'ambiguous', candidates: resolution.candidates };
    case 'index_out_of_range':
      return { ok: false, error: 'index_out_of_range', index: resolution.index, total: resolution.total };
    case 'not_found':
      return {
        ok: false,
        error: 'logical_channel_not_found',
        suggestions: resolution.suggestions,
        total: channels.length,
      };
    case 'match':
      break;
  }
  const target = resolution.channel;

  if (
    opts.threadId !== null &&
    logicalChannelHasDifferentTelegramTopicBinding(target.id, opts.channelType, opts.platformId, opts.threadId)
  ) {
    return { ok: false, error: 'policy_blocked' };
  }

  const existing = getLogicalChannelBinding(opts.channelType, opts.platformId, opts.threadId);
  const previousChannel = existing ? getLogicalChannel(existing.logical_channel_id) : undefined;

  try {
    upsertLogicalChannelBinding({
      id: existing?.id ?? `lcb-${randomUUID()}`,
      logical_channel_id: target.id,
      channel_type: opts.channelType,
      platform_id: opts.platformId,
      thread_id: opts.threadId,
      role: 'primary',
      created_at: existing?.created_at ?? new Date().toISOString(),
    });
  } catch (err) {
    if (err instanceof Error && 'code' in err && (err as { code: unknown }).code === 'SQLITE_CONSTRAINT') {
      return { ok: false, error: 'logical_channel_not_found', suggestions: [], total: channels.length };
    }
    throw err;
  }

  deletePendingLogicalChannelBindingsForEndpoint(opts.channelType, opts.platformId, opts.threadId);

  return {
    ok: true,
    previous: previousChannel?.name ?? null,
    current: target.name,
    unchanged: previousChannel?.id === target.id,
  };
}

export function listSwitchableChannels(
  requestingUserId: string,
  endpoint: { channelType: string; platformId: string; threadId: string | null },
): SwitchableChannel[] {
  if (!isOwner(requestingUserId)) return [];

  const currentBinding = getLogicalChannelBinding(endpoint.channelType, endpoint.platformId, endpoint.threadId);
  const currentLcId = currentBinding?.logical_channel_id ?? null;

  return getAllLogicalChannels()
    .filter((c) => c.kind === 'front')
    .map((c, i) => ({
      index: i + 1,
      name: c.name,
      id: c.id,
      agentGroupId: c.agent_group_id,
      createdAt: c.created_at,
      isCurrent: c.id === currentLcId,
    }));
}
