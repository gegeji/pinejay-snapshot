import fs from 'node:fs';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodePath = require('path') as typeof import('path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeOs = require('os') as typeof import('os');
  return nodePath.join(nodeOs.tmpdir(), `retrospective-lookup-${process.pid}`);
});

vi.mock('../../shared/config.js', async () => ({
  ...(await vi.importActual<typeof import('../../shared/config.js')>('../../shared/config.js')),
  DATA_DIR: TEST_DIR,
}));

import { closeDb } from '../../shared/db/index.js';
import { outboundDbPath } from '../../core/session/session-manager.js';
import { rowText, withSessionMessageLookup } from './message-lookup.js';
import { inbound, seedGroupAndSession, content, type RowOptions } from './test-helpers.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

function outbound(groupId: string, sessionId: string, seq: number, text: string, options: RowOptions = {}): void {
  const db = new Database(outboundDbPath(groupId, sessionId));
  try {
    db.prepare(
      `INSERT INTO messages_out (id, seq, timestamp, kind, channel_type, content) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      `out-${seq}`,
      seq,
      options.timestamp ?? '2026-09-01T00:00:00.000Z',
      options.kind ?? 'chat',
      options.channel === undefined ? 'telegram' : options.channel,
      content(text, options),
    );
  } finally {
    db.close();
  }
}

const GROUP = 'g-lookup';
const SESSION = 'sess-lookup';

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();
  seedGroupAndSession(GROUP, SESSION);
});

afterEach(() => {
  closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('rowText', () => {
  it.each([
    ['{"text":"你好"}', '你好'],
    ['{"text":""}', ''],
    ['{"text":5}', '{"text":5}'],
    ['{"sender":"a"}', '{"sender":"a"}'],
    ['plain words', 'plain words'],
    ['null', 'null'],
    ['"quoted"', '"quoted"'],
  ])('reads %s as %s', (content, text) => {
    expect(rowText(content)).toBe(text);
  });
});

describe('withSessionMessageLookup', () => {
  it('resolves human chat rows in both directions and nothing the window never showed', () => {
    inbound(GROUP, SESSION, 2, '以后都用简体');
    outbound(GROUP, SESSION, 3, '好的');
    inbound(GROUP, SESSION, 4, 'handoff', { channel: 'agent' });
    inbound(GROUP, SESSION, 6, 'raw body', { raw: true, channel: null });
    inbound(GROUP, SESSION, 8, '{"prompt":"x"}', { raw: true, kind: 'task' });
    outbound(GROUP, SESSION, 9, 'to the other agent', { channel: 'agent' });

    const results = withSessionMessageLookup(GROUP, SESSION, (lookup) =>
      [2, 3, 4, 6, 8, 9, 99].map((seq) => lookup(SESSION, seq)),
    );
    expect(results).toEqual([
      { text: '以后都用简体', fromUser: true },
      { text: '好的', fromUser: false },
      null,
      { text: 'raw body', fromUser: true },
      null,
      null,
      null,
    ]);
    expect(withSessionMessageLookup(GROUP, SESSION, (lookup) => lookup('another-session', 2))).toBeNull();
  });

  it('works before the agent has an outbound database', () => {
    inbound(GROUP, SESSION, 2, 'hi');
    fs.rmSync(outboundDbPath(GROUP, SESSION));
    expect(withSessionMessageLookup(GROUP, SESSION, (lookup) => lookup(SESSION, 2))).toEqual({
      text: 'hi',
      fromUser: true,
    });
  });
});
