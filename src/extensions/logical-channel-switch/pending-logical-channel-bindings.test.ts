import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { closeDb, createMessagingGroup } from '../../shared/db/index.js';
import {
  createPendingLogicalChannelBinding,
  deletePendingLogicalChannelBindingsForEndpoint,
  getPendingLogicalChannelBinding,
  hasInFlightLogicalChannelBinding,
} from './pending-logical-channel-bindings.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

function makeRow(overrides: Partial<Parameters<typeof createPendingLogicalChannelBinding>[0]> = {}) {
  return {
    id: 'p-1',
    channel_type: 'wechat',
    platform_id: 'wechat:bob',
    thread_id: null,
    messaging_group_id: 'mg-1',
    original_message: '{}',
    options_json: '{}',
    approver_user_id: 'wechat:alice',
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

describe('deletePendingLogicalChannelBindingsForEndpoint', () => {
  beforeEach(() => {
    initMigratedTestDb();
    createMessagingGroup({
      id: 'mg-1',
      channel_type: 'wechat',
      platform_id: 'wechat:users',
      name: 'Test Group',
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: new Date().toISOString(),
    });
  });
  afterEach(() => closeDb());

  it('removes rows matching (channel_type, platform_id, thread_id IS NULL)', () => {
    createPendingLogicalChannelBinding(makeRow({ id: 'p-1' }));
    createPendingLogicalChannelBinding(makeRow({ id: 'p-2', platform_id: 'wechat:other' }));

    deletePendingLogicalChannelBindingsForEndpoint('wechat', 'wechat:bob', null);

    expect(getPendingLogicalChannelBinding('p-1')).toBeUndefined();
    expect(getPendingLogicalChannelBinding('p-2')).toBeDefined();
    expect(hasInFlightLogicalChannelBinding('wechat', 'wechat:bob', null)).toBe(false);
  });

  it('removes rows matching a non-null thread_id and leaves null-thread rows alone', () => {
    createPendingLogicalChannelBinding(makeRow({ id: 'p-null', thread_id: null }));
    createPendingLogicalChannelBinding(makeRow({ id: 'p-tid', thread_id: 'telegram:-1001:42' }));

    deletePendingLogicalChannelBindingsForEndpoint('wechat', 'wechat:bob', 'telegram:-1001:42');

    expect(getPendingLogicalChannelBinding('p-null')).toBeDefined();
    expect(getPendingLogicalChannelBinding('p-tid')).toBeUndefined();
  });

  it('is a no-op when no rows match', () => {
    createPendingLogicalChannelBinding(makeRow({ id: 'p-1' }));

    deletePendingLogicalChannelBindingsForEndpoint('wechat', 'wechat:nobody', null);

    expect(getPendingLogicalChannelBinding('p-1')).toBeDefined();
  });
});
