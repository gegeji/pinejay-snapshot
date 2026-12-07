import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, createAgentGroup, createMessagingGroup, createMessagingGroupAgent } from '../shared/db/index.js';
import { setMessagingGroupDisabledAt } from '../shared/db/messaging-groups.js';
import { getSessionsByAgentGroup } from '../shared/db/sessions.js';
import { initMigratedTestDb } from '../shared/db/__tests__/migrated-test-db.js';

vi.mock('./container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../shared/config.js', async () => {
  const actual = await vi.importActual('../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-router-disabled-channel' };
});

const TEST_DIR = '/tmp/nanoclaw-test-router-disabled-channel';
const now = () => new Date().toISOString();

function inbound(id: string) {
  return {
    channelType: 'webx',
    platformId: 'panel',
    threadId: 'thread-1',
    message: { id, kind: 'chat' as const, content: JSON.stringify({ text: 'hello', sender: 'web' }), timestamp: now() },
  };
}

describe('router and a disabled messaging group', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    initMigratedTestDb();
    createAgentGroup({
      id: 'panel_agent',
      name: 'Panel',
      folder: 'panel_agent',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-panel',
      channel_type: 'webx',
      platform_id: 'panel',
      name: 'panel',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    createMessagingGroupAgent({
      id: 'mga-panel',
      messaging_group_id: 'mg-panel',
      agent_group_id: 'panel_agent',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'per-thread',
      priority: 0,
      created_at: now(),
    });
  });

  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('routes an enabled channel, drops a disabled one, and routes again after the mark is cleared', async () => {
    const { routeInbound } = await import('./router.js');
    const { wakeContainer } = await import('./container/container-runner.js');
    const wake = wakeContainer as unknown as ReturnType<typeof vi.fn>;

    await routeInbound(inbound('in-1'));
    expect(getSessionsByAgentGroup('panel_agent')).toHaveLength(1);
    expect(wake).toHaveBeenCalledTimes(1);

    setMessagingGroupDisabledAt('mg-panel', now());
    wake.mockClear();
    await routeInbound({ ...inbound('in-2'), threadId: 'thread-2' });
    expect(getSessionsByAgentGroup('panel_agent')).toHaveLength(1);
    expect(wake).not.toHaveBeenCalled();

    setMessagingGroupDisabledAt('mg-panel', null);
    await routeInbound({ ...inbound('in-3'), threadId: 'thread-2' });
    expect(getSessionsByAgentGroup('panel_agent')).toHaveLength(2);
    expect(wake).toHaveBeenCalledTimes(1);
  });
});
