import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../shared/config.js', async () => {
  const actual = await vi.importActual('../../../shared/config.js');
  return { ...actual, DATA_DIR: `/tmp/nanoclaw-trace-emit-wake-${process.pid}` };
});
vi.mock('../../../core/container/container-runner.js', async () => {
  const actual = await vi.importActual<typeof import('../../../core/container/container-runner.js')>(
    '../../../core/container/container-runner.js',
  );
  return { ...actual, wakeContainer: vi.fn(async () => true) };
});

import { applyInitSchema } from '../db/schema.js';
import { useChronicleDbAt } from '../db/connection.js';
import { defineHostExtension } from '../../../shared/contracts/host-extension.js';
import { closeDb } from '../../../shared/db/index.js';
import { createAgentGroup } from '../../../shared/db/agent-groups.js';
import { getSession } from '../../../shared/db/sessions.js';
import { composeHostExtensions } from '../../../core/extension-runtime/compose.js';
import { createHostCapabilities } from '../../../shared/extension-host/host-capabilities.js';
import { installHostHooks } from '../../../core/extension-runtime/hooks/host-hooks.js';
import { _testOnly_resetWakeHooks, requestWake } from '../../../core/container/request-wake.js';
import { openInboundDb, writeSessionMessage } from '../../../core/session/session-manager.js';
import type { Session } from '../../../shared/types.js';
import {
  chronicleGroundingHook,
  chronicleTraceObserver,
  _resetPendingTraceStartsForTest,
  deriveActor,
  emitTraceBeforeWake,
  extractGroundingQuery,
} from './chronicle-trace-emit.js';
import { configurePathsForTest, _flushForTest, _resetForTest } from '../chronicle-writer.js';
import { getWritableDb } from '../db/connection.js';
import { dispatchChronicleCommandScoped, type WithChronicleInboundDb } from './chronicle-dispatcher.js';
import { sweepChronicleTraces } from './trace-sweep.js';
import { initMigratedTestDb } from '../../../shared/db/__tests__/migrated-test-db.js';

function makeInboundDb(dir: string): Database.Database {
  const dbPath = path.join(dir, 'inbound.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = DELETE');
  db.exec(`
    CREATE TABLE messages_in (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      platform_id TEXT,
      channel_type TEXT,
      thread_id TEXT,
      content TEXT NOT NULL DEFAULT '',
      process_after TEXT,
      recurrence TEXT,
      series_id TEXT,
      trigger INTEGER NOT NULL DEFAULT 1,
      turn_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_messages_in_turn_id ON messages_in(turn_id);
  `);
  return db;
}

function insertRow(db: Database.Database, id: string, kind: string = 'chat'): string {
  db.prepare(
    `INSERT INTO messages_in (id, seq, kind, timestamp, status, content, series_id)
     VALUES (?, 2, ?, ?, 'pending', '{}', ?)`,
  ).run(id, kind, new Date().toISOString(), id);
  return id;
}

function initChronicleDb(dir: string): string {
  const dbPath = path.join(dir, 'chronicle.db');
  const db = new Database(dbPath);
  try {
    applyInitSchema(db);
  } finally {
    db.close();
  }
  return dbPath;
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-trace-emit-test-'));
  _resetForTest();
  _resetPendingTraceStartsForTest();
});

afterEach(() => {
  if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true });
  fs.rmSync(`/tmp/nanoclaw-trace-emit-wake-${process.pid}`, { recursive: true, force: true });
  _resetForTest();
});

async function configureAndFlush(dbPath: string): Promise<void> {
  configurePathsForTest({ dbPath });
  await _flushForTest();
}

describe('deriveActor', () => {
  it('returns 对话官 for kind=chat', () => {
    expect(deriveActor('chat', null)).toBe('对话官');
  });

  it('returns 对话官 for kind=chat-sdk', () => {
    expect(deriveActor('chat-sdk', null)).toBe('对话官');
  });

  it('returns 对话官 for kind=chat regardless of recurrence', () => {
    expect(deriveActor('chat', '0 */2 * * *')).toBe('对话官');
  });

  it('returns 编纂官-cron-2h for kind=task + 2h cron', () => {
    expect(deriveActor('task', '0 */2 * * *')).toBe('编纂官-cron-2h');
  });

  it('returns 编纂官-clarification-daily for kind=task + 21:30 cron', () => {
    expect(deriveActor('task', '30 21 * * *')).toBe('编纂官-clarification-daily');
  });

  it('returns 编纂官 for kind=task with unknown recurrence', () => {
    expect(deriveActor('task', '0 10 * * 0')).toBe('编纂官');
  });

  it('returns 编纂官 for kind=task with null recurrence', () => {
    expect(deriveActor('task', null)).toBe('编纂官');
  });

  it('returns system for unknown kind', () => {
    expect(deriveActor('review-trigger', null)).toBe('system');
    expect(deriveActor(null, null)).toBe('system');
  });
});

describe('emitTraceBeforeWake — turn_id stamp', () => {
  it('writes turn_id to the messages_in row', () => {
    const chronicleDbPath = initChronicleDb(tmpDir);
    const inDb = makeInboundDb(tmpDir);
    const messageId = insertRow(inDb, 'msg-001', 'chat');

    const turnId = emitTraceBeforeWake(
      { inDb, chronicleDbPath },
      {
        sessionId: 'sess-001',
        messageId,
        actor: '对话官',
        groundingQuery: 'hello world',
      },
    );

    const row = inDb.prepare('SELECT turn_id FROM messages_in WHERE id = ?').get(messageId) as
      { turn_id: string } | undefined;
    inDb.close();

    expect(row).toBeDefined();
    expect(row!.turn_id).toBe(turnId);
    expect(row!.turn_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });

  it('returns a unique turn_id on each call', () => {
    const chronicleDbPath = initChronicleDb(tmpDir);
    const inDb = makeInboundDb(tmpDir);
    const id1 = insertRow(inDb, 'msg-002', 'chat');
    const id2 = insertRow(inDb, 'msg-003', 'chat');

    const t1 = emitTraceBeforeWake(
      { inDb, chronicleDbPath },
      { sessionId: 'sess-001', messageId: id1, actor: '对话官', groundingQuery: 'q1' },
    );
    const t2 = emitTraceBeforeWake(
      { inDb, chronicleDbPath },
      { sessionId: 'sess-001', messageId: id2, actor: '对话官', groundingQuery: 'q2' },
    );

    inDb.close();
    expect(t1).not.toBe(t2);
  });

  it('does not throw when messageId is missing from messages_in', () => {
    const chronicleDbPath = initChronicleDb(tmpDir);
    const inDb = makeInboundDb(tmpDir);

    expect(() =>
      emitTraceBeforeWake(
        { inDb, chronicleDbPath },
        { sessionId: 'sess-x', messageId: 'does-not-exist', actor: 'system', groundingQuery: '' },
      ),
    ).not.toThrow();

    inDb.close();
  });
});

describe('emitTraceBeforeWake — chronicle.db insert-trace', () => {
  it('inserts an in_flight trace row with correct turn_id and actor', async () => {
    const chronicleDbPath = initChronicleDb(tmpDir);
    const inDb = makeInboundDb(tmpDir);
    const messageId = insertRow(inDb, 'msg-010', 'chat');

    const turnId = emitTraceBeforeWake(
      { inDb, chronicleDbPath },
      {
        sessionId: 'sess-chronicle',
        messageId,
        actor: '对话官',
        groundingQuery: '最近发生了什么',
      },
    );
    await configureAndFlush(chronicleDbPath);

    inDb.close();

    const cDb = new Database(chronicleDbPath, { readonly: true });
    const trace = cDb.prepare('SELECT * FROM agent_traces WHERE turn_id = ?').get(turnId) as
      Record<string, unknown> | undefined;
    cDb.close();

    expect(trace).toBeDefined();
    expect(trace!['turn_id']).toBe(turnId);
    expect(trace!['actor']).toBe('对话官');
    expect(trace!['session_id']).toBe('sess-chronicle');
    expect(trace!['message_id_in']).toBe(messageId);
    expect(trace!['grounding_query']).toBe('最近发生了什么');
    expect(trace!['outcome']).toBe('in_flight');
  });

  it('inserts trace with 编纂官 actor for task kind', async () => {
    const chronicleDbPath = initChronicleDb(tmpDir);
    const inDb = makeInboundDb(tmpDir);
    const messageId = insertRow(inDb, 'msg-020', 'task');

    const turnId = emitTraceBeforeWake(
      { inDb, chronicleDbPath },
      {
        sessionId: 'sess-compiler',
        messageId,
        actor: '编纂官-cron-2h',
        groundingQuery: '',
      },
    );
    await configureAndFlush(chronicleDbPath);

    inDb.close();

    const cDb = new Database(chronicleDbPath, { readonly: true });
    const trace = cDb.prepare('SELECT actor, outcome FROM agent_traces WHERE turn_id = ?').get(turnId) as
      Record<string, unknown> | undefined;
    cDb.close();

    expect(trace).toBeDefined();
    expect(trace!['actor']).toBe('编纂官-cron-2h');
    expect(trace!['outcome']).toBe('in_flight');
  });

  it('populates grounding_entity_ids and grounding_payload from new params', async () => {
    const chronicleDbPath = initChronicleDb(tmpDir);
    const inDb = makeInboundDb(tmpDir);
    const messageId = insertRow(inDb, 'msg-grounding-1', 'chat');

    const turnId = emitTraceBeforeWake(
      { inDb, chronicleDbPath },
      {
        sessionId: 'sess-grd',
        messageId,
        actor: '对话官',
        groundingQuery: '阿公昨天去医院了',
        groundingEntityIds: [16],
        groundingPayload: '<grounded_facts>{"entities":[{"id":16,"canonical_name":"示例午"}]}</grounded_facts>',
      },
    );
    await configureAndFlush(chronicleDbPath);
    inDb.close();

    const cDb = new Database(chronicleDbPath, { readonly: true });
    const trace = cDb
      .prepare(
        'SELECT grounding_entity_ids, grounding_payload, grounding_payload_bytes FROM agent_traces WHERE turn_id = ?',
      )
      .get(turnId) as { grounding_entity_ids: string; grounding_payload: string; grounding_payload_bytes: number };
    cDb.close();

    expect(JSON.parse(trace.grounding_entity_ids)).toEqual([16]);
    expect(trace.grounding_payload).toContain('示例午');
    expect(trace.grounding_payload_bytes).toBe(Buffer.byteLength(trace.grounding_payload, 'utf8'));
  });

  it('returns a turn_id even when chronicle-db.sh fails (bad chronicleDbPath dir)', async () => {
    const inDb = makeInboundDb(tmpDir);
    const messageId = insertRow(inDb, 'msg-030', 'chat');

    let turnId: string | undefined;
    expect(() => {
      turnId = emitTraceBeforeWake(
        {
          inDb,
          chronicleDbPath: path.join(tmpDir, 'no-such-dir', 'chronicle.db'),
        },
        { sessionId: 'sess-err', messageId, actor: 'system', groundingQuery: '' },
      );
    }).not.toThrow();

    configurePathsForTest({ dbPath: path.join(tmpDir, 'no-such-dir', 'chronicle.db') });
    await _flushForTest();

    inDb.close();
    expect(turnId).toBeDefined();
    expect(typeof turnId).toBe('string');
  });
});

describe('extractGroundingQuery', () => {
  it('returns prompt field for task content', () => {
    const content = { prompt: '你是 chronicle 编纂官。执行 RECORDING.md 流程。', script: null };
    expect(extractGroundingQuery(content, 'task')).toBe('你是 chronicle 编纂官。执行 RECORDING.md 流程。');
  });

  it('returns text field for chat content', () => {
    const content = { text: '老王说 KDD 在济州岛', sender: 'owner' };
    expect(extractGroundingQuery(content, 'chat-sdk')).toBe('老王说 KDD 在济州岛');
  });

  it('returns empty string when content has neither field', () => {
    expect(extractGroundingQuery({}, 'task')).toBe('');
    expect(extractGroundingQuery({}, 'chat-sdk')).toBe('');
  });

  it('prefers prompt over text for task kind (defensive)', () => {
    const content = { prompt: 'cron prompt', text: 'leftover' };
    expect(extractGroundingQuery(content, 'task')).toBe('cron prompt');
  });

  it('falls back to text if task content lacks prompt', () => {
    const content = { text: 'manual task body' };
    expect(extractGroundingQuery(content, 'task')).toBe('manual task body');
  });
});

describe('chronicle grounding hook and trace observer through the wake layer', () => {
  const sessions: Record<string, Session> = {};

  beforeEach(() => {
    initMigratedTestDb();
    for (const group of ['chronicle_agent', 'chronicle_compiler', 'other_agent']) {
      createAgentGroup({ id: group, name: group, folder: group, created_at: '2026-10-30' });
      const { sessionId } = createHostCapabilities().sessions.resolve(group, { kind: 'backend' });
      sessions[group] = getSession(sessionId)!;
    }
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'chronicle',
          setup(api) {
            api.on(
              'before_wake',
              chronicleGroundingHook(() => path.join(tmpDir, 'chronicle.db')),
            );
            api.on('wake', chronicleTraceObserver);
          },
        }),
      ],
      { recordEvent: () => 'e' },
    );
    installHostHooks(() => 'e', runtime);
  });

  afterEach(() => {
    _testOnly_resetWakeHooks();
    closeDb();
  });

  function writeRow(group: string, id: string, kind: string, content: object, recurrence: string | null = null) {
    writeSessionMessage(group, sessions[group].id, {
      id,
      kind,
      timestamp: new Date().toISOString(),
      content: JSON.stringify(content),
      recurrence,
    });
  }

  function stamped(group: string, id: string) {
    const db = openInboundDb(group, sessions[group].id);
    try {
      return db.prepare('SELECT turn_id FROM messages_in WHERE id = ?').get(id) as { turn_id: string | null };
    } finally {
      db.close();
    }
  }

  function traces(dbPath: string) {
    const db = new Database(dbPath, { readonly: true });
    try {
      return db
        .prepare('SELECT turn_id, message_id_in, actor, grounding_query FROM agent_traces ORDER BY id')
        .all() as Array<{
        turn_id: string;
        message_id_in: string;
        actor: string;
        grounding_query: string;
      }>;
    } finally {
      db.close();
    }
  }

  it('stamps the turn id, traces the routed message once, and does not trace it again on a later wake', async () => {
    const chronicleDbPath = initChronicleDb(tmpDir);
    useChronicleDbAt(chronicleDbPath);
    writeRow('chronicle_agent', 'msg-c', 'chat', { text: 'what happened this month' });

    await requestWake(sessions.chronicle_agent, 'inbound', {
      messageId: 'msg-c',
      turnText: () => 'what happened this month',
    });
    await requestWake(sessions.chronicle_agent, 'sweep');
    await configureAndFlush(chronicleDbPath);

    const turnId = stamped('chronicle_agent', 'msg-c').turn_id;
    expect(turnId).toMatch(/^[0-9a-f-]{36}$/);
    expect(traces(chronicleDbPath)).toEqual([
      { turn_id: turnId, message_id_in: 'msg-c', actor: '对话官', grounding_query: 'what happened this month' },
    ]);
  });

  it('traces a compiler cron task woken by the sweep with the actor of its schedule and its prompt', async () => {
    const chronicleDbPath = initChronicleDb(tmpDir);
    useChronicleDbAt(chronicleDbPath);
    writeRow('chronicle_compiler', 'task-c', 'task', { prompt: 'cron compile' }, '0 */2 * * *');

    await requestWake(sessions.chronicle_compiler, 'sweep');
    await configureAndFlush(chronicleDbPath);

    expect(traces(chronicleDbPath)).toEqual([
      expect.objectContaining({ message_id_in: 'task-c', actor: '编纂官-cron-2h', grounding_query: 'cron compile' }),
    ]);
  });

  it('gives another group a turn id but opens no trace for it', async () => {
    const chronicleDbPath = initChronicleDb(tmpDir);
    useChronicleDbAt(chronicleDbPath);
    writeRow('other_agent', 'msg-o', 'chat', { text: 'hello' });

    await requestWake(sessions.other_agent, 'inbound', { messageId: 'msg-o' });
    await configureAndFlush(chronicleDbPath);

    expect(stamped('other_agent', 'msg-o').turn_id).toBeTruthy();
    expect(traces(chronicleDbPath)).toEqual([]);
  });
});

describe('a turn that starts while chronicle.db is locked', () => {
  const sessions: Record<string, Session> = {};
  let chronicleDbPath: string;
  let blocker: Database.Database | null = null;

  beforeEach(async () => {
    initMigratedTestDb();
    createAgentGroup({
      id: 'chronicle_agent',
      name: 'chronicle_agent',
      folder: 'chronicle_agent',
      created_at: '2026-10-30',
    });
    const { sessionId } = createHostCapabilities().sessions.resolve('chronicle_agent', { kind: 'backend' });
    sessions.chronicle_agent = getSession(sessionId)!;
    chronicleDbPath = initChronicleDb(tmpDir);
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'chronicle',
          setup(api) {
            api.on(
              'before_wake',
              chronicleGroundingHook(() => chronicleDbPath),
            );
            api.on('wake', chronicleTraceObserver);
          },
        }),
      ],
      { recordEvent: () => 'e' },
    );
    installHostHooks(() => 'e', runtime);
    useChronicleDbAt(chronicleDbPath);
    getWritableDb().pragma('busy_timeout = 20');
  });

  afterEach(() => {
    if (blocker) releaseReadLock();
    _testOnly_resetWakeHooks();
    closeDb();
  });

  function holdReadLock(): void {
    blocker = new Database(chronicleDbPath);
    blocker.exec('BEGIN');
    blocker.prepare('SELECT COUNT(*) FROM agent_traces').get();
  }

  function releaseReadLock(): void {
    blocker?.exec('COMMIT');
    blocker?.close();
    blocker = null;
  }

  function traceRows() {
    const db = new Database(chronicleDbPath, { readonly: true });
    try {
      return db
        .prepare(
          'SELECT turn_id, session_id, message_id_in, actor, outcome, grounding_query, model_id FROM agent_traces',
        )
        .all() as Array<Record<string, unknown>>;
    } finally {
      db.close();
    }
  }

  function stampedTurnId(id: string): string {
    const db = openInboundDb('chronicle_agent', sessions.chronicle_agent.id);
    try {
      return (db.prepare('SELECT turn_id FROM messages_in WHERE id = ?').get(id) as { turn_id: string }).turn_id;
    } finally {
      db.close();
    }
  }

  const withInboundDb: WithChronicleInboundDb = async (fn) => {
    const db = openInboundDb('chronicle_agent', sessions.chronicle_agent.id);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };

  function deliveryStatus(id: string): string | undefined {
    const db = openInboundDb('chronicle_agent', sessions.chronicle_agent.id);
    try {
      return (
        db.prepare('SELECT status FROM delivered WHERE message_out_id = ?').get(id) as { status: string } | undefined
      )?.status;
    } finally {
      db.close();
    }
  }

  async function startTurnWhileLocked(): Promise<string> {
    writeSessionMessage('chronicle_agent', sessions.chronicle_agent.id, {
      id: 'msg-locked',
      kind: 'chat',
      timestamp: new Date().toISOString(),
      content: JSON.stringify({ text: 'what happened this month' }),
      recurrence: null,
    });
    holdReadLock();
    await requestWake(sessions.chronicle_agent, 'inbound', {
      messageId: 'msg-locked',
      turnText: () => 'what happened this month',
    });
    await _flushForTest();
    return stampedTurnId('msg-locked');
  }

  async function deliverCompleteTrace(turnId: string, attempts: number, retries: string[]): Promise<void> {
    await dispatchChronicleCommandScoped(
      {
        id: 'out-complete',
        kind: 'chronicle_command',
        content: JSON.stringify({
          op: 'complete-trace',
          argv: [turnId, JSON.stringify({ outcome: 'completed', model_id: 'model-x' })],
          actor: 'agent-runner',
        }),
      },
      {
        agentGroupId: 'chronicle_agent',
        sessionId: sessions.chronicle_agent.id,
        attempts,
        scheduleRetry: async (lastError) => {
          retries.push(lastError);
          return { attempts: attempts + 1, nextAttemptAt: new Date().toISOString() };
        },
      },
      withInboundDb,
    );
  }

  it('records the full trace when the complete-trace arrives after the lock is released', async () => {
    const turnId = await startTurnWhileLocked();
    expect(traceRows()).toEqual([]);
    releaseReadLock();

    const retries: string[] = [];
    await deliverCompleteTrace(turnId, 0, retries);

    expect(retries).toEqual([]);
    expect(deliveryStatus('out-complete')).toBe('delivered');
    expect(traceRows()).toEqual([
      {
        turn_id: turnId,
        session_id: sessions.chronicle_agent.id,
        message_id_in: 'msg-locked',
        actor: '对话官',
        outcome: 'completed',
        grounding_query: 'what happened this month',
        model_id: 'model-x',
      },
    ]);
  });

  it('retries a complete-trace that arrives while the lock is still held and writes the trace once', async () => {
    const turnId = await startTurnWhileLocked();

    const retries: string[] = [];
    await deliverCompleteTrace(turnId, 0, retries);
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatch(/locked/i);
    expect(deliveryStatus('out-complete')).not.toBe('cancelled');
    expect(traceRows()).toEqual([]);

    releaseReadLock();
    await deliverCompleteTrace(turnId, 1, retries);

    expect(retries).toHaveLength(1);
    expect(deliveryStatus('out-complete')).toBe('delivered');
    expect(traceRows()).toEqual([
      expect.objectContaining({ turn_id: turnId, outcome: 'completed', grounding_query: 'what happened this month' }),
    ]);
  });

  it('writes the in-flight trace on the next trace sweep when no complete-trace comes', async () => {
    const turnId = await startTurnWhileLocked();

    await sweepChronicleTraces();
    expect(traceRows()).toEqual([]);

    releaseReadLock();
    await sweepChronicleTraces();
    await sweepChronicleTraces();

    expect(traceRows()).toEqual([
      expect.objectContaining({
        turn_id: turnId,
        message_id_in: 'msg-locked',
        outcome: 'in_flight',
        grounding_query: 'what happened this month',
      }),
    ]);
  });
});
