import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  group: null as { channel_type: string; platform_id: string } | null,
  mode: 'none' as string | undefined,
  throws: false,
}));
vi.mock('../../shared/db/messaging-groups.js', () => ({ getMessagingGroup: () => state.group }));
vi.mock('../../shared/channels/channel-registry.js', () => ({
  getChannelAdapter: () => ({
    streamingMode: () => {
      if (state.throws) throw new Error('malformed platform id');
      return state.mode;
    },
  }),
}));

import { sessionGetsPreview } from './preview-eligibility.js';

describe('sessionGetsPreview', () => {
  beforeEach(() => {
    state.group = { channel_type: 'telegram', platform_id: 'telegram:1001' };
    state.mode = 'draft';
    state.throws = false;
  });

  it('opens for a conversation whose channel shows a draft', () => {
    expect(sessionGetsPreview({ messaging_group_id: 'mg', thread_id: null })).toBe(true);
  });

  it('stays closed for none, a missing group or a session without a conversation', () => {
    state.mode = 'none';
    expect(sessionGetsPreview({ messaging_group_id: 'mg', thread_id: null })).toBe(false);
    state.mode = 'draft';
    state.group = null;
    expect(sessionGetsPreview({ messaging_group_id: 'mg', thread_id: null })).toBe(false);
    expect(sessionGetsPreview({ messaging_group_id: null, thread_id: null })).toBe(false);
  });

  it('returns false instead of throwing when the channel cannot parse the id', () => {
    state.throws = true;
    expect(sessionGetsPreview({ messaging_group_id: 'mg', thread_id: 'telegram:%%' })).toBe(false);
  });
});
