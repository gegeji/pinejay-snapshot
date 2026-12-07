import Database from 'better-sqlite3';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../shared/log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual<typeof import('../../shared/config.js')>('../../shared/config.js');
  return {
    ...actual,
    DATA_DIR: '/tmp/nanoclaw-test-delivery-no-adapter',
    GROUPS_DIR: '/tmp/nanoclaw-test-delivery-no-adapter/groups',
  };
});

const TEST_DIR = '/tmp/nanoclaw-test-delivery-no-adapter';

import { closeDb, createAgentGroup, createMessagingGroup } from '../../shared/db/index.js';
import { getDeliveryStates } from '../../shared/db/session-db.js';
import * as runtimeEventsModule from '../../shared/db/runtime-events.js';
import { registerChannelAdapter, resetChannelRegistryForTest } from '../../shared/channels/channel-registry.js';
import { builtInHostExtensions } from '../../extensions/index.js';
import { composeHostExtensions } from '../extension-runtime/compose.js';
import { composeDeliveryPolicy } from '../extension-runtime/hooks/delivery-policies.js';
import { inboundDbPath, outboundDbPath, resolveSession } from '../session/session-manager.js';
import { createChannelRegistryDeliveryAdapter } from './delivery-adapter.js';
import { deliverSessionMessages, setDeliveryAdapter } from './delivery.js';
import { log } from '../../shared/log.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

function policyWithout(disabled: string[]) {
  const registrations = composeHostExtensions(builtInHostExtensions, { disabled, recordEvent: () => 'event' });
  return composeDeliveryPolicy(registrations, { recordRuntimeEvent: runtimeEventsModule.recordRuntimeEvent });
}

function seed(): void {
  const created_at = new Date().toISOString();
  createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent-1', created_at });
  createAgentGroup({ id: 'ag-2', name: 'Peer', folder: 'agent-2', created_at });
  createMessagingGroup({
    id: 'mg-web',
    channel_type: 'web',
    platform_id: 'chronicle-panel',
    name: 'Chronicle panel',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at,
  });
}

function queue(sessionId: string, id: string, channelType: string, platformId: string): void {
  const db = new Database(outboundDbPath('ag-1', sessionId));
  db.prepare(
    `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
     VALUES (?, datetime('now'), 'chat', ?, ?, ?)`,
  ).run(id, platformId, channelType, JSON.stringify({ text: 'hello' }));
  db.close();
}

function stateOf(sessionId: string, id: string) {
  const db = new Database(inboundDbPath('ag-1', sessionId));
  try {
    return getDeliveryStates(db).get(id);
  } finally {
    db.close();
  }
}

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();
  resetChannelRegistryForTest();
  setDeliveryAdapter(createChannelRegistryDeliveryAdapter({ rehearsal: false }));
  vi.mocked(log.warn).mockClear();
});

afterEach(() => {
  setDeliveryAdapter(null);
  closeDb();
});

describe('outbound rows with no channel adapter', () => {
  it('cancels a web row once with one event, and later drains leave it alone', async () => {
    seed();
    const { session } = resolveSession('ag-1', 'mg-web', null, 'shared');
    queue(session.id, 'out-web', 'web', 'chronicle-panel');
    const recordSpy = vi.spyOn(runtimeEventsModule, 'recordRuntimeEvent').mockReturnValue('evt');
    const policy = policyWithout(['chronicle']);
    try {
      await deliverSessionMessages(session, policy);
      expect(stateOf(session.id, 'out-web')).toMatchObject({ status: 'cancelled', next_attempt_at: null });
      expect(stateOf(session.id, 'out-web')?.last_error).toMatch(/^permanent: .*No adapter for channel type web/);
      const cancelled = recordSpy.mock.calls.filter((call) => call[0].detail.kind === 'delivery.permanent-cancelled');
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]![0].detail).toMatchObject({
        kind: 'delivery.permanent-cancelled',
        messageId: 'out-web',
        reason: 'no-channel-adapter',
        errorClass: 'ConfigError',
        attempts: 1,
      });

      recordSpy.mockClear();
      vi.mocked(log.warn).mockClear();
      await deliverSessionMessages(session, policy);
      await deliverSessionMessages(session, policy);
      expect(recordSpy).not.toHaveBeenCalled();
      expect(log.warn).not.toHaveBeenCalled();
      expect(stateOf(session.id, 'out-web')).toMatchObject({ status: 'cancelled' });
    } finally {
      recordSpy.mockRestore();
    }
  });

  it('keeps retrying a row on a registered channel whose adapter is not active', async () => {
    seed();
    createMessagingGroup({
      id: 'mg-tg',
      channel_type: 'telegram',
      platform_id: 'telegram:1',
      name: 'Chat',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: new Date().toISOString(),
    });
    registerChannelAdapter('telegram', { factory: () => null });
    const { session } = resolveSession('ag-1', 'mg-tg', null, 'shared');
    queue(session.id, 'out-tg', 'telegram', 'telegram:1');
    const recordSpy = vi.spyOn(runtimeEventsModule, 'recordRuntimeEvent').mockReturnValue('evt');
    try {
      await deliverSessionMessages(session, policyWithout([]));
      const state = stateOf(session.id, 'out-tg');
      expect(state?.status).not.toBe('cancelled');
      expect(state?.next_attempt_at).not.toBeNull();
      expect(recordSpy.mock.calls.some((call) => call[0].detail.kind === 'delivery.permanent-cancelled')).toBe(false);
    } finally {
      recordSpy.mockRestore();
    }
  });

  it('cancels a row to another agent at its first attempt when agent-to-agent is disabled', async () => {
    seed();
    const { session } = resolveSession('ag-1', 'mg-web', null, 'shared');
    queue(session.id, 'out-agent', 'agent', 'ag-2');
    const recordSpy = vi.spyOn(runtimeEventsModule, 'recordRuntimeEvent').mockReturnValue('evt');
    try {
      await deliverSessionMessages(session, policyWithout(['agent-to-agent']));
      expect(stateOf(session.id, 'out-agent')).toMatchObject({ status: 'cancelled', next_attempt_at: null });
      const cancelled = recordSpy.mock.calls.filter((call) => call[0].detail.kind === 'delivery.permanent-cancelled');
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]![0].detail).toMatchObject({
        messageId: 'out-agent',
        reason: 'unknown-messaging-group',
        attempts: 1,
      });
      recordSpy.mockClear();
      await deliverSessionMessages(session, policyWithout(['agent-to-agent']));
      expect(recordSpy).not.toHaveBeenCalled();
    } finally {
      recordSpy.mockRestore();
    }
  });
});
