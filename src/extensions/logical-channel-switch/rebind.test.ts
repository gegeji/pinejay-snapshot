import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb } from '../../shared/db/index.js';
import { createAgentGroup } from '../../shared/db/agent-groups.js';
import {
  createLogicalChannelBinding,
  getLogicalChannelBinding,
  getPrimaryLogicalChannelBinding,
  upsertLogicalChannel,
} from '../../shared/db/logical-channels.js';
import { applyRebind, backupEndpoints, planRebind, replayBackup, type BindingEndpoint } from './rebind.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const DM_NO_THREAD: BindingEndpoint = { channelType: 'telegram', platformId: 'telegram:100', threadId: null };
const DM_SELF_THREAD: BindingEndpoint = {
  channelType: 'telegram',
  platformId: 'telegram:100',
  threadId: 'telegram:100',
};
const ADMIN_TOPIC: BindingEndpoint = { channelType: 'telegram', platformId: 'telegram:-200', threadId: '77' };
const GENERAL: BindingEndpoint = { channelType: 'telegram', platformId: 'telegram:-200', threadId: 'telegram:-200' };

function seedChannel(id: string, agentGroupId: string): void {
  createAgentGroup({
    id: agentGroupId,
    name: agentGroupId,
    folder: agentGroupId,
    created_at: '',
  });
  upsertLogicalChannel({ id, name: id, kind: 'front', agent_group_id: agentGroupId, created_at: '' });
}

function bind(channel: string, endpoint: BindingEndpoint, role: 'primary' | 'secondary', createdAt: string): void {
  createLogicalChannelBinding({
    id: `lcb-${channel}-${endpoint.threadId ?? 'none'}`,
    logical_channel_id: channel,
    channel_type: endpoint.channelType,
    platform_id: endpoint.platformId,
    thread_id: endpoint.threadId,
    role,
    created_at: createdAt,
  });
}

function bindingOf(endpoint: BindingEndpoint) {
  return getLogicalChannelBinding(endpoint.channelType, endpoint.platformId, endpoint.threadId);
}

beforeEach(() => {
  initMigratedTestDb();
  seedChannel('admin', 'admin_agent');
  seedChannel('soul', 'soul_agent');
  bind('admin', DM_NO_THREAD, 'primary', '2026-01-01T00:00:00.000Z');
  bind('admin', DM_SELF_THREAD, 'primary', '2026-01-01T00:00:00.000Z');
  bind('soul', GENERAL, 'primary', '2026-01-01T00:00:00.000Z');
});

afterEach(() => closeDb());

describe('rebinding endpoints with a backup', () => {
  it('previews without writing', () => {
    const result = planRebind({
      logicalChannelId: 'soul',
      role: 'secondary',
      endpoints: [DM_NO_THREAD, DM_SELF_THREAD],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.steps.map((s) => s.action)).toEqual(['move', 'move']);
    expect(bindingOf(DM_NO_THREAD)?.logical_channel_id).toBe('admin');
  });

  it('moves the admin channel to its topic as the newest primary, then the private chat to Soul', () => {
    const admin = planRebind({ logicalChannelId: 'admin', role: 'primary', endpoints: [ADMIN_TOPIC] });
    if (!admin.ok) throw new Error(admin.error);
    applyRebind(admin.plan, new Date('2026-02-01T00:00:00.000Z'));
    expect(getPrimaryLogicalChannelBinding('admin')?.thread_id).toBe('77');

    const dm = planRebind({ logicalChannelId: 'soul', role: 'secondary', endpoints: [DM_NO_THREAD, DM_SELF_THREAD] });
    if (!dm.ok) throw new Error(dm.error);
    applyRebind(dm.plan, new Date('2026-02-01T00:01:00.000Z'));
    expect(bindingOf(DM_NO_THREAD)).toMatchObject({ logical_channel_id: 'soul', role: 'secondary' });
    expect(bindingOf(DM_SELF_THREAD)).toMatchObject({ logical_channel_id: 'soul', role: 'secondary' });
    expect(getPrimaryLogicalChannelBinding('soul')?.thread_id).toBe('telegram:-200');
    expect(getPrimaryLogicalChannelBinding('admin')?.thread_id).toBe('77');
  });

  it('replays a backup to exactly the rows that were there', () => {
    const endpoints = [DM_NO_THREAD, DM_SELF_THREAD, ADMIN_TOPIC];
    const before = endpoints.map(bindingOf);
    const backup = backupEndpoints(endpoints);
    const result = planRebind({
      logicalChannelId: 'soul',
      role: 'secondary',
      endpoints: [DM_NO_THREAD, DM_SELF_THREAD],
    });
    if (!result.ok) throw new Error(result.error);
    applyRebind(result.plan);
    const admin = planRebind({ logicalChannelId: 'admin', role: 'primary', endpoints: [ADMIN_TOPIC] });
    if (!admin.ok) throw new Error(admin.error);
    applyRebind(admin.plan);
    replayBackup(JSON.parse(JSON.stringify(backup)));
    expect(endpoints.map(bindingOf)).toEqual(before);
  });

  it('refuses a plan the database no longer matches', () => {
    const result = planRebind({ logicalChannelId: 'soul', role: 'secondary', endpoints: [DM_NO_THREAD] });
    if (!result.ok) throw new Error(result.error);
    const other = planRebind({ logicalChannelId: 'admin', role: 'secondary', endpoints: [DM_NO_THREAD] });
    if (!other.ok) throw new Error(other.error);
    applyRebind(other.plan);
    expect(() => applyRebind(result.plan)).toThrow(/changed since the preview/);
  });

  it('refuses a second topic for the same channel in one group, an unknown channel and duplicates', () => {
    expect(planRebind({ logicalChannelId: 'soul', role: 'primary', endpoints: [ADMIN_TOPIC] }).ok).toBe(false);
    expect(planRebind({ logicalChannelId: 'nope', role: 'primary', endpoints: [ADMIN_TOPIC] }).ok).toBe(false);
    expect(planRebind({ logicalChannelId: 'admin', role: 'primary', endpoints: [ADMIN_TOPIC, ADMIN_TOPIC] }).ok).toBe(
      false,
    );
  });
});
