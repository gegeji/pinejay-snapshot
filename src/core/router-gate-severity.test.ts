import fs from 'fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { closeDb, createAgentGroup, createMessagingGroup, createMessagingGroupAgent } from '../shared/db/index.js';
import { getRuntimeEvents } from '../shared/db/runtime-events.js';
import { initMigratedTestDb } from '../shared/db/__tests__/migrated-test-db.js';

vi.mock('./container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../shared/config.js', async () => {
  const actual = await vi.importActual('../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-router-gate-severity' };
});

const TEST_DIR = '/tmp/nanoclaw-test-router-gate-severity';

function now(): string {
  return new Date().toISOString();
}

describe('router command-gate filter drop severity', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    initMigratedTestDb();
  });

  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('records routing.dropped(gate-filtered, fan-out) at severity info, not warn', async () => {
    const { routeInbound } = await import('./router.js');

    createAgentGroup({
      id: 'qa_agent',
      name: 'QA Agent',
      folder: 'qa_agent',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-qa',
      channel_type: 'telegram',
      platform_id: 'telegram:99001',
      name: 'qa-chat',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    createMessagingGroupAgent({
      id: 'mga-qa',
      messaging_group_id: 'mg-qa',
      agent_group_id: 'qa_agent',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'accumulate',
      session_mode: 'shared',
      priority: 100,
      created_at: now(),
    });

    await routeInbound({
      channelType: 'telegram',
      platformId: 'telegram:99001',
      threadId: null,
      message: {
        id: 'in-1',
        kind: 'chat',
        content: JSON.stringify({ text: '/start' }),
        timestamp: now(),
      },
    });

    const events = getRuntimeEvents({ kinds: ['routing.dropped'] });
    const gateFiltered = events.find((e) => JSON.parse(e.detail_json).reason === 'gate-filtered');
    expect(gateFiltered).toBeDefined();
    expect(gateFiltered!.severity).toBe('info');
  });
});
