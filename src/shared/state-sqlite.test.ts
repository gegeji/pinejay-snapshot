import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb } from './db/index.js';
import { createAgentGroup } from './db/agent-groups.js';
import { createLogicalChannel, createLogicalChannelBinding } from './db/logical-channels.js';
import { getDb } from './db/connection.js';
import { SqliteStateAdapter } from './state-sqlite.js';
import { initMigratedTestDb } from './db/__tests__/migrated-test-db.js';

const TEST_DIR = '/tmp/nanoclaw-test-state-sqlite';

function now(): string {
  return new Date().toISOString();
}

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();
});

afterEach(() => {
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('SqliteStateAdapter', () => {
  it('hydrates Chat SDK subscriptions from existing logical-channel Telegram topic bindings on connect', async () => {
    createAgentGroup({
      id: 'qa_book_nexus',
      name: 'QA Book: Nexus',
      folder: 'qa_book_nexus',
      created_at: now(),
    });
    createLogicalChannel({
      id: 'qa_book_nexus',
      name: 'QA Book: Nexus',
      kind: 'front',
      agent_group_id: 'qa_book_nexus',
      created_at: now(),
    });
    createLogicalChannelBinding({
      id: 'lcb-qa-book-nexus-388',
      logical_channel_id: 'qa_book_nexus',
      channel_type: 'telegram',
      platform_id: 'telegram:-1000000000001',
      thread_id: 'telegram:-1000000000001:388',
      role: 'primary',
      created_at: now(),
    });

    const state = new SqliteStateAdapter();
    await state.connect();

    const row = getDb()
      .prepare('SELECT thread_id FROM chat_sdk_subscriptions WHERE thread_id = ?')
      .get('telegram:-1000000000001:388');
    expect(row).toEqual({ thread_id: 'telegram:-1000000000001:388' });
  });
});
