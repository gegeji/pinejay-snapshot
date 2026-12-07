import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {
  dispatchChronicleCommandScoped,
  CHRONICLE_COMMAND_KIND,
  CHRONICLE_LOCK_RETRY_MAX_ATTEMPTS,
  type ChronicleCommandExhausted,
  type WithChronicleInboundDb,
} from './chronicle-dispatcher.js';
import { apply as chronicleApply, configurePathsForTest, _resetForTest } from '../chronicle-writer.js';
import { applyInitSchema } from '../db/schema.js';
import { getWritableDb } from '../db/connection.js';

function initChronicleAt(dbPath: string): void {
  const db = new Database(dbPath);
  applyInitSchema(db);
  db.close();
  configurePathsForTest({ dbPath });
}

const recordedEvents: Array<{ severity: string; summary: string; detail: unknown }> = [];

vi.mock('../../../shared/db/runtime-events.js', async (orig) => {
  const actual = await orig<typeof import('../../../shared/db/runtime-events.js')>();
  return {
    ...actual,
    recordRuntimeEvent: (input: { severity: string; summary: string; detail: unknown }) => {
      recordedEvents.push({
        severity: input.severity,
        summary: input.summary,
        detail: input.detail,
      });
      return 'mock-event-id';
    },
  };
});

let testDir: string;
let inDb: Database.Database;
const scheduledRetries: string[] = [];
function ctxAt(attempts: number) {
  return {
    agentGroupId: 'chronicle_agent',
    sessionId: 'sess-test',
    attempts,
    scheduleRetry: async (lastError: string) => {
      scheduledRetries.push(lastError);
      return { attempts: attempts + 1, nextAttemptAt: '2026-09-26T03:00:00.000Z' };
    },
  };
}
const ctx = ctxAt(0);

const withInboundDb: WithChronicleInboundDb = (fn) => Promise.resolve(fn(inDb));

function seedDelivered(db: Database.Database): void {
  db.exec(`
    CREATE TABLE delivered (
      message_out_id      TEXT PRIMARY KEY,
      platform_message_id TEXT,
      status              TEXT NOT NULL DEFAULT 'delivered',
      delivered_at        TEXT NOT NULL,
      attempts            INTEGER NOT NULL DEFAULT 0,
      next_attempt_at     TEXT,
      last_attempt_at     TEXT,
      last_error          TEXT
    );
  `);
}

beforeEach(() => {
  testDir = mkdtempSync(path.join(tmpdir(), 'chronicle-dispatcher-'));
  recordedEvents.length = 0;
  scheduledRetries.length = 0;
  _resetForTest();
  inDb = new Database(':memory:');
  seedDelivered(inDb);
});

afterEach(() => {
  inDb.close();
  try {
    rmSync(testDir, { recursive: true, force: true });
  } catch {}
  _resetForTest();
});

describe('chronicle-dispatcher', () => {
  it('CHRONICLE_COMMAND_KIND constant matches spec', () => {
    expect(CHRONICLE_COMMAND_KIND).toBe('chronicle_command');
  });

  it('applies a well-formed payload and marks the row delivered', async () => {
    initChronicleAt(path.join(testDir, 'chronicle.db'));
    await dispatchChronicleCommandScoped(
      {
        id: 'msg-1',
        kind: 'chronicle_command',
        content: JSON.stringify({
          op: 'add-fragment-if-new',
          argv: ['hi', JSON.stringify(['in-1']), '2026-09-26', 'self'],
          actor: '对话官',
        }),
      },
      ctx,
      withInboundDb,
    );
    const row = inDb
      .prepare('SELECT status, platform_message_id FROM delivered WHERE message_out_id = ?')
      .get('msg-1') as { status: string; platform_message_id: string | null } | undefined;
    expect(row?.status).toBe('delivered');
    expect(row?.platform_message_id).toBeNull();

    const applied = recordedEvents.find((e) => (e.detail as { kind: string }).kind === 'chronicle.applied');
    expect(applied).toBeDefined();
    expect(applied?.severity).toBe('info');
  });

  it('rejects a host-only write from the container queue even when actor claims host authority', async () => {
    const chronicleDbPath = path.join(testDir, 'chronicle.db');
    initChronicleAt(chronicleDbPath);
    expect(await chronicleApply({ op: 'migrate', argv: [], actor: 'host-test' })).toMatchObject({ ok: true });
    expect(
      await chronicleApply({
        op: 'add-clarification-request',
        argv: ['person_name', 'low', 'Who is this?', '', '[]'],
        actor: 'host-test',
      }),
    ).toMatchObject({ ok: true });
    const status = () => {
      const inspect = new Database(chronicleDbPath);
      try {
        return (inspect.prepare('SELECT status FROM clarification_requests WHERE id = 1').get() as { status: string })
          .status;
      } finally {
        inspect.close();
      }
    };
    expect(status()).toBe('open');

    await dispatchChronicleCommandScoped(
      {
        id: 'msg-host-only',
        kind: 'chronicle_command',
        content: JSON.stringify({ op: 'mark-clarification-asked', argv: ['1'], actor: 'host-maintenance' }),
      },
      ctx,
      withInboundDb,
    );

    expect(status()).toBe('open');
    expect(
      inDb.prepare('SELECT status, last_error FROM delivered WHERE message_out_id = ?').get('msg-host-only'),
    ).toMatchObject({
      status: 'cancelled',
      last_error: "chronicle-access-denied: chronicle write op 'mark-clarification-asked' is host-only",
    });
    expect(
      recordedEvents.find((event) => (event.detail as { kind: string }).kind === 'chronicle.access-denied'),
    ).toMatchObject({
      severity: 'warn',
      detail: {
        route: 'outbound-command',
        messageId: 'msg-host-only',
        op: 'mark-clarification-asked',
      },
    });

    expect(
      await chronicleApply({ op: 'mark-clarification-asked', argv: ['1'], actor: 'host-maintenance' }),
    ).toMatchObject({ ok: true });
    expect(status()).toBe('asked');
  });

  it('marks malformed payload cancelled + emits dispatch-malformed', async () => {
    await dispatchChronicleCommandScoped(
      { id: 'msg-bad', kind: 'chronicle_command', content: 'not json at all' },
      ctx,
      withInboundDb,
    );
    const row = inDb.prepare('SELECT status, last_error FROM delivered WHERE message_out_id = ?').get('msg-bad') as
      { status: string; last_error: string } | undefined;
    expect(row?.status).toBe('cancelled');
    expect(row?.last_error).toContain('chronicle-malformed');

    const ev = recordedEvents.find((e) => (e.detail as { kind: string }).kind === 'chronicle.dispatch-malformed');
    expect(ev).toBeDefined();
    expect(ev?.severity).toBe('error');
    expect((ev?.detail as { reason: string }).reason).toContain('json-parse');
  });

  it('cancels on missing actor', async () => {
    await dispatchChronicleCommandScoped(
      {
        id: 'msg-no-actor',
        kind: 'chronicle_command',
        content: JSON.stringify({ op: 'add-fragment', argv: [] }),
      },
      ctx,
      withInboundDb,
    );
    const row = inDb.prepare('SELECT status FROM delivered WHERE message_out_id = ?').get('msg-no-actor') as
      { status: string } | undefined;
    expect(row?.status).toBe('cancelled');
    const ev = recordedEvents.find((e) => (e.detail as { kind: string }).kind === 'chronicle.dispatch-malformed');
    expect((ev?.detail as { reason: string }).reason).toBe('missing-actor');
  });

  it('cancels on non-string argv element', async () => {
    await dispatchChronicleCommandScoped(
      {
        id: 'msg-mixed',
        kind: 'chronicle_command',
        content: JSON.stringify({ op: 'add-fragment', argv: ['ok', 42], actor: 'x' }),
      },
      ctx,
      withInboundDb,
    );
    const ev = recordedEvents.find((e) => (e.detail as { kind: string }).kind === 'chronicle.dispatch-malformed');
    expect((ev?.detail as { reason: string }).reason).toBe('argv-non-string-element');
  });

  it('cancels with apply-failed event when writer throws', async () => {
    initChronicleAt(path.join(testDir, 'chronicle.db'));
    await dispatchChronicleCommandScoped(
      {
        id: 'msg-fail',
        kind: 'chronicle_command',
        content: JSON.stringify({
          op: 'add-fragment-if-new',
          argv: ['text', JSON.stringify(['in-bad']), '2026-09-26', 'family'],
          actor: '对话官',
        }),
      },
      ctx,
      withInboundDb,
    );
    const row = inDb.prepare('SELECT status, last_error FROM delivered WHERE message_out_id = ?').get('msg-fail') as
      { status: string; last_error: string } | undefined;
    expect(row?.status).toBe('cancelled');
    expect(row?.last_error).toContain('chronicle-apply-failed');
    const ev = recordedEvents.find((e) => (e.detail as { kind: string }).kind === 'chronicle.apply-failed');
    expect(ev).toBeDefined();
    expect((ev?.detail as { code: string }).code).toBe('CHRONICLE_INVALID_INPUT');
  });

  it('rejects unknown op via apply-failed (UNKNOWN_OP)', async () => {
    configurePathsForTest({ dbPath: path.join(testDir, 'never-touched.db') });
    await dispatchChronicleCommandScoped(
      {
        id: 'msg-unknown',
        kind: 'chronicle_command',
        content: JSON.stringify({ op: 'rogue-op', argv: [], actor: 'x' }),
      },
      ctx,
      withInboundDb,
    );
    const ev = recordedEvents.find((e) => (e.detail as { kind: string }).kind === 'chronicle.apply-failed');
    expect((ev?.detail as { code: string }).code).toBe('UNKNOWN_OP');
  });
});

describe('chronicle-dispatcher lock contention', () => {
  let dbPath: string;
  let blocker: Database.Database | null = null;

  function fragmentCommand(id: string, inboundId: string, text = '今天和小王去爬山') {
    return {
      id,
      kind: 'chronicle_command',
      content: JSON.stringify({
        op: 'add-fragment-if-new',
        argv: [text, JSON.stringify([inboundId]), '2026-09-26', 'self'],
        actor: '对话官',
      }),
    };
  }

  function holdReadLock(): void {
    blocker = new Database(dbPath);
    blocker.exec('BEGIN');
    blocker.prepare('SELECT COUNT(*) FROM fragments').get();
  }

  function releaseReadLock(): void {
    blocker?.exec('COMMIT');
    blocker?.close();
    blocker = null;
  }

  function fragmentRows(inboundId: string): Array<{ id: number; raw_text: string }> {
    const db = new Database(dbPath, { readonly: true });
    try {
      return db
        .prepare('SELECT id, raw_text FROM fragments WHERE source_message_ids = ?')
        .all(JSON.stringify([inboundId])) as Array<{ id: number; raw_text: string }>;
    } finally {
      db.close();
    }
  }

  function deliveredRow(id: string) {
    return inDb.prepare('SELECT status, last_error FROM delivered WHERE message_out_id = ?').get(id) as
      { status: string; last_error: string | null } | undefined;
  }

  function eventsOf(kind: string) {
    return recordedEvents.filter((e) => (e.detail as { kind: string }).kind === kind);
  }

  beforeEach(async () => {
    dbPath = path.join(testDir, 'chronicle.db');
    initChronicleAt(dbPath);
    expect(
      await chronicleApply({ op: 'add-entity', argv: ['place', 'warm-up', 'warm-up'], actor: 'host-test' }),
    ).toMatchObject({
      ok: true,
    });
    getWritableDb().pragma('busy_timeout = 20');
  });

  afterEach(() => {
    if (blocker) releaseReadLock();
  });

  it('classifies a locked database as upstream-transient instead of a plain internal error', async () => {
    holdReadLock();
    const result = await chronicleApply({
      op: 'add-fragment-if-new',
      argv: ['x', JSON.stringify(['in-classify']), '2026-09-26', 'self'],
      actor: '对话官',
    });
    expect(result).toMatchObject({ ok: false, code: 'CHRONICLE_INTERNAL_ERROR', failureClass: 'upstream-transient' });
    expect(result.ok ? '' : result.error).toMatch(/locked/i);
  });

  it('schedules a retry on a lock timeout, records info only, and applies once the lock is gone', async () => {
    holdReadLock();
    await dispatchChronicleCommandScoped(fragmentCommand('out-1', 'in-1'), ctxAt(0), withInboundDb);

    expect(deliveredRow('out-1')).toBeUndefined();
    expect(scheduledRetries).toHaveLength(1);
    expect(scheduledRetries[0]).toMatch(/CHRONICLE_INTERNAL_ERROR.*locked/i);
    expect(eventsOf('chronicle.apply-failed')).toHaveLength(0);
    const retry = eventsOf('chronicle.apply-retry-scheduled');
    expect(retry).toHaveLength(1);
    expect(retry[0]).toMatchObject({
      severity: 'info',
      detail: {
        messageId: 'out-1',
        op: 'add-fragment-if-new',
        sourceMessageIds: 'in-1',
        attempts: 1,
        nextAttemptAt: '2026-09-26T03:00:00.000Z',
      },
    });
    expect(fragmentRows('in-1')).toHaveLength(0);

    releaseReadLock();
    await dispatchChronicleCommandScoped(fragmentCommand('out-1', 'in-1'), ctxAt(1), withInboundDb);
    expect(deliveredRow('out-1')?.status).toBe('delivered');
    expect(fragmentRows('in-1')).toEqual([expect.objectContaining({ raw_text: '今天和小王去爬山' })]);
    expect(eventsOf('chronicle.applied')).toHaveLength(1);
    expect(eventsOf('chronicle.apply-failed')).toHaveLength(0);
  });

  it('records a claimed actor once, when the retried write lands', async () => {
    const claiming = (id: string) => {
      const command = fragmentCommand(id, 'in-claim');
      return { ...command, content: JSON.stringify({ ...JSON.parse(command.content), actor: '编纂官' }) };
    };
    holdReadLock();
    await dispatchChronicleCommandScoped(claiming('out-claim'), ctxAt(0), withInboundDb);
    expect(eventsOf('chronicle.actor-overridden')).toHaveLength(0);

    releaseReadLock();
    await dispatchChronicleCommandScoped(claiming('out-claim'), ctxAt(1), withInboundDb);
    expect(deliveredRow('out-claim')?.status).toBe('delivered');
    expect(eventsOf('chronicle.actor-overridden')).toMatchObject([
      { detail: { claimedActor: '编纂官', actor: '对话官', messageId: 'out-claim' } },
    ]);
  });

  it('never creates a second fragment when the same message is applied again', async () => {
    await dispatchChronicleCommandScoped(fragmentCommand('out-a', 'in-dup'), ctxAt(0), withInboundDb);
    await dispatchChronicleCommandScoped(fragmentCommand('out-b', 'in-dup'), ctxAt(0), withInboundDb);
    await dispatchChronicleCommandScoped(fragmentCommand('out-a', 'in-dup'), ctxAt(3), withInboundDb);
    expect(fragmentRows('in-dup')).toHaveLength(1);
    expect(deliveredRow('out-b')?.status).toBe('delivered');
  });

  it('cancels after the last attempt, records one error naming the message, and asks for a channel notice', async () => {
    const notices: ChronicleCommandExhausted[] = [];
    holdReadLock();
    await dispatchChronicleCommandScoped(
      fragmentCommand('out-x', '-1000000000001:10681', '一条很长的消息'.repeat(3)),
      ctxAt(CHRONICLE_LOCK_RETRY_MAX_ATTEMPTS - 1),
      withInboundDb,
      {
        onRetriesExhausted: (failure) => {
          notices.push(failure);
          return true;
        },
      },
    );

    expect(scheduledRetries).toHaveLength(0);
    expect(deliveredRow('out-x')).toMatchObject({
      status: 'cancelled',
      last_error: `chronicle-apply-failed: CHRONICLE_INTERNAL_ERROR after ${CHRONICLE_LOCK_RETRY_MAX_ATTEMPTS} attempts (locked)`,
    });
    const failed = eventsOf('chronicle.apply-failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      severity: 'error',
      detail: {
        messageId: 'out-x',
        op: 'add-fragment-if-new',
        sourceMessageIds: '-1000000000001:10681',
        failureClass: 'upstream-transient',
        attempts: CHRONICLE_LOCK_RETRY_MAX_ATTEMPTS,
        noticeSent: true,
      },
    });
    expect(notices).toEqual([
      expect.objectContaining({
        outboundMessageId: 'out-x',
        sourceMessageIds: ['-1000000000001:10681'],
        rawText: '一条很长的消息'.repeat(3),
        attempts: CHRONICLE_LOCK_RETRY_MAX_ATTEMPTS,
      }),
    ]);
  });

  it('exhausts a non-fragment op without a channel notice', async () => {
    const notices: ChronicleCommandExhausted[] = [];
    expect(
      await chronicleApply({
        op: 'insert-trace',
        argv: [
          JSON.stringify({
            turn_id: 'turn-blocked',
            session_id: 'sess-test',
            actor: '对话官',
            created_at: '2026-09-26T00:00:00Z',
          }),
        ],
        actor: 'host-test',
      }),
    ).toMatchObject({ ok: true });
    holdReadLock();
    await dispatchChronicleCommandScoped(
      {
        id: 'out-trace',
        kind: 'chronicle_command',
        content: JSON.stringify({
          op: 'complete-trace',
          argv: ['turn-blocked', JSON.stringify({ outcome: 'completed' })],
          actor: 'agent-runner',
        }),
      },
      ctxAt(CHRONICLE_LOCK_RETRY_MAX_ATTEMPTS - 1),
      withInboundDb,
      { onRetriesExhausted: (failure) => (notices.push(failure), true) },
    );
    expect(deliveredRow('out-trace')?.status).toBe('cancelled');
    expect(notices).toHaveLength(0);
    expect(eventsOf('chronicle.apply-failed')[0]).toMatchObject({
      detail: { sourceMessageIds: null, noticeSent: false, failureClass: 'upstream-transient' },
    });
  });

  it('cancels a deterministic failure on the first attempt without a retry', async () => {
    await dispatchChronicleCommandScoped(
      {
        id: 'out-invalid',
        kind: 'chronicle_command',
        content: JSON.stringify({
          op: 'add-fragment-if-new',
          argv: ['text', JSON.stringify(['in-bad']), '2026-09-26', 'family'],
          actor: '对话官',
        }),
      },
      ctxAt(0),
      withInboundDb,
    );
    expect(scheduledRetries).toHaveLength(0);
    expect(deliveredRow('out-invalid')?.status).toBe('cancelled');
    expect(eventsOf('chronicle.apply-failed')[0]).toMatchObject({
      detail: { code: 'CHRONICLE_INVALID_INPUT', failureClass: null, attempts: 1, noticeSent: false },
    });
  });
});

describe('chronicle-dispatcher access control', () => {
  let dbPath: string;

  function ctxFor(agentGroupId: string, sessionId = 'sess-test') {
    return { ...ctxAt(0), agentGroupId, sessionId };
  }

  function row(id: string) {
    return inDb.prepare('SELECT status, last_error FROM delivered WHERE message_out_id = ?').get(id) as
      { status: string; last_error: string | null } | undefined;
  }

  async function insertTrace(turnId: string, sessionId: string): Promise<void> {
    const payload = { turn_id: turnId, session_id: sessionId, actor: '对话官', created_at: '2026-09-26T00:00:00Z' };
    expect(
      await chronicleApply({ op: 'insert-trace', argv: [JSON.stringify(payload)], actor: 'host-test' }),
    ).toMatchObject({ ok: true });
  }

  function traceOutcome(turnId: string): string | undefined {
    const db = new Database(dbPath);
    try {
      return (db.prepare('SELECT outcome FROM agent_traces WHERE turn_id = ?').get(turnId) as { outcome: string })
        ?.outcome;
    } finally {
      db.close();
    }
  }

  beforeEach(async () => {
    dbPath = path.join(testDir, 'chronicle.db');
    initChronicleAt(dbPath);
    expect(await chronicleApply({ op: 'migrate', argv: [], actor: 'host-test' })).toMatchObject({ ok: true });
  });

  it.each([
    ['qa2_agent', 'add-entity', ['place', 'Injected', 'Injected']],
    ['qa2_agent', 'add-fragment-if-new', ['x', '["in-1"]', '2026-09-26', 'self']],
    ['chronicle_web_agent', 'add-fragment', ['x']],
    ['chronicle_auditor', 'update-entity', ['1', 'display_name', 'x']],
    ['chronicle_agent', 'add-entity', ['place', 'Model write through the queue', 'Model write through the queue']],
    ['chronicle_agent', 'log-read', [JSON.stringify({ agent_group_id: 'chronicle_auditor', op: 'stats', ok: true })]],
  ])('refuses %s queueing %s without touching chronicle.db', async (group, op, argv) => {
    await dispatchChronicleCommandScoped(
      { id: `deny-${op}`, kind: 'chronicle_command', content: JSON.stringify({ op, argv, actor: 'host' }) },
      ctxFor(group),
      withInboundDb,
    );
    expect(row(`deny-${op}`)).toMatchObject({ status: 'cancelled' });
    expect(row(`deny-${op}`)?.last_error).toMatch(/^chronicle-access-denied: /);
    expect(recordedEvents.map((event) => (event.detail as { kind: string }).kind)).toEqual(['chronicle.access-denied']);
    const db = new Database(dbPath);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM entities WHERE canonical_name IN ('Injected', 'Model write through the queue')",
        )
        .get(),
    ).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM fragments').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM chronicle_read_log').get()).toEqual({ n: 0 });
    db.close();
  });

  it('lets any group complete its own session trace, and only that one', async () => {
    await insertTrace('turn-own', 'sess-qa');
    await insertTrace('turn-other', 'sess-chronicle');
    const complete = (id: string, turnId: string, spoofedSession: string) =>
      dispatchChronicleCommandScoped(
        {
          id,
          kind: 'chronicle_command',
          content: JSON.stringify({
            op: 'complete-trace',
            argv: [turnId, JSON.stringify({ outcome: 'completed' }), spoofedSession],
            actor: 'agent-runner',
          }),
        },
        ctxFor('qa2_agent', 'sess-qa'),
        withInboundDb,
      );

    await complete('own', 'turn-own', 'sess-chronicle');
    expect(row('own')).toMatchObject({ status: 'delivered' });
    expect(traceOutcome('turn-own')).toBe('completed');

    await complete('other', 'turn-other', 'sess-chronicle');
    expect(row('other')).toMatchObject({ status: 'cancelled' });
    expect(traceOutcome('turn-other')).toBe('in_flight');
  });
});

describe('chronicle_command audit actor', () => {
  async function ingest(id: string, actor: string, agentGroupId = 'chronicle_agent'): Promise<void> {
    await dispatchChronicleCommandScoped(
      {
        id,
        kind: 'chronicle_command',
        content: JSON.stringify({
          op: 'add-fragment-if-new',
          argv: ['今天去了图书馆', JSON.stringify([`in-${id}`]), '2026-09-26', 'self'],
          actor,
        }),
      },
      { ...ctx, agentGroupId },
      withInboundDb,
    );
  }
  const actorsOf = (): string[] =>
    (getWritableDb().prepare('SELECT DISTINCT actor FROM audit_log ORDER BY id').all() as Array<{ actor: string }>).map(
      (r) => r.actor,
    );

  it('keeps the signature of a normal ingest and records nothing', async () => {
    initChronicleAt(path.join(testDir, 'chronicle.db'));
    await ingest('msg-normal', '对话官');
    expect(actorsOf()).toEqual(['对话官']);
    expect(recordedEvents.filter((e) => (e.detail as { kind: string }).kind === 'chronicle.actor-overridden')).toEqual(
      [],
    );
  });

  it.each([
    ['another writer', '编纂官'],
    ['a Host rule', 'host-miner'],
  ])('signs an ingest claiming %s with the drained group and records the claim', async (_, claimed) => {
    initChronicleAt(path.join(testDir, 'chronicle.db'));
    await ingest('msg-claim', claimed);
    expect(actorsOf()).toEqual(['对话官']);
    expect(
      recordedEvents.filter((e) => (e.detail as { kind: string }).kind === 'chronicle.actor-overridden'),
    ).toMatchObject([
      {
        severity: 'warn',
        detail: {
          route: 'outbound-command',
          op: 'add-fragment-if-new',
          claimedActor: claimed,
          actor: '对话官',
          messageId: 'msg-claim',
        },
      },
    ]);
  });

  it('records no claim for an ingest the writer rejects', async () => {
    initChronicleAt(path.join(testDir, 'chronicle.db'));
    await dispatchChronicleCommandScoped(
      {
        id: 'msg-rejected',
        kind: 'chronicle_command',
        content: JSON.stringify({
          op: 'add-fragment-if-new',
          argv: ['今天去了图书馆', JSON.stringify(['in-rejected']), '2026-09-26', 'family'],
          actor: '编纂官',
        }),
      },
      ctx,
      withInboundDb,
    );
    expect(inDb.prepare('SELECT status FROM delivered WHERE message_out_id = ?').get('msg-rejected')).toEqual({
      status: 'cancelled',
    });
    expect(actorsOf()).toEqual([]);
    expect(recordedEvents.filter((e) => (e.detail as { kind: string }).kind === 'chronicle.actor-overridden')).toEqual(
      [],
    );
  });

  it('does not compare the fixed name trace completion is queued with', async () => {
    initChronicleAt(path.join(testDir, 'chronicle.db'));
    await chronicleApply({
      op: 'insert-trace',
      argv: [
        JSON.stringify({ turn_id: 'turn-a', session_id: 'sess-test', actor: 'x', created_at: '2026-09-26T00:00:00Z' }),
      ],
      actor: 'host-test',
    });
    await dispatchChronicleCommandScoped(
      {
        id: 'out-trace-ok',
        kind: 'chronicle_command',
        content: JSON.stringify({
          op: 'complete-trace',
          argv: ['turn-a', JSON.stringify({ outcome: 'completed' })],
          actor: 'agent-runner',
        }),
      },
      { ...ctx, agentGroupId: 'telegram_main' },
      withInboundDb,
    );
    expect(recordedEvents.map((e) => (e.detail as { kind: string }).kind)).not.toContain('chronicle.actor-overridden');
  });
});
