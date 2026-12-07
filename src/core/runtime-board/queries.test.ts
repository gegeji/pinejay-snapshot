import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { seedGroupConfig } from '../../shared/groups-host/group-config-test-support.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, getDb } from '../../shared/db/connection.js';
import * as agentGroupsModule from '../../shared/db/agent-groups.js';
import { createAgentGroup } from '../../shared/db/agent-groups.js';
import { insertNmemAuditReport } from '../../shared/db/nmem-audit-reports.js';
import { beginNmemAuditSubmission, finishNmemAuditSubmission } from '../../shared/db/nmem-audit-submissions.js';
import { _testOnly_resetEventWriteFailureWindows, recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { ensureSchema } from '../../shared/db/session-db.js';
import { createSession } from '../../shared/db/sessions.js';
import { InvalidQueryError as HttpInvalidQueryError } from './http-errors.js';
import {
  InvalidQueryError,
  queryRuntimeBoardEventChain,
  queryRuntimeBoardEvents,
  queryRuntimeBoardSessionDrawer,
  queryRuntimeBoardTaskSeries,
  querySessionConversation,
  querySessionLogs,
  querySessionTranscript,
} from './queries.js';
import { UsageSeriesQueryError } from './usage-ledger.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

it('shares the query error constructor with usage validation across the public re-export', () => {
  expect(InvalidQueryError).toBe(HttpInvalidQueryError);
  const error = new UsageSeriesQueryError('invalid usage query', 'usage_from_invalid');
  expect(error).toBeInstanceOf(InvalidQueryError);
  expect(error.name).toBe('InvalidQueryError');
  expect(error.message).toBe('invalid usage query');
});

beforeEach(() => {
  initMigratedTestDb();
  _testOnly_resetEventWriteFailureWindows();
});

afterEach(() => {
  closeDb();
});

let sampleEventCounter = 0;

function recordSampleEvent(overrides: Partial<{ severity: string; kind: string; sessionId: string }> = {}): string {
  const severity = (overrides.severity ?? 'warn') as 'info' | 'warn' | 'error' | 'critical';
  const kind = overrides.kind ?? 'observability.event-write-failed';
  const sessionId = overrides.sessionId ?? null;
  const originalKind = `sample-${sampleEventCounter++}`;
  if (kind === 'observability.event-write-failed') {
    return recordRuntimeEvent({
      severity,
      summary: 'sample',
      sessionId,
      detail: { kind: 'observability.event-write-failed', originalKind, error: 'x' },
    });
  }
  if (kind === 'container.killed') {
    return recordRuntimeEvent({
      severity,
      summary: 'sample kill',
      sessionId,
      detail: { kind: 'container.killed', reason: 'manual', ageMs: 0, incarnationId: 'test' },
    });
  }
  return recordRuntimeEvent({
    severity,
    summary: 'fallback',
    sessionId,
    detail: { kind: 'observability.event-write-failed', originalKind, error: 'x' },
  });
}

describe('queryRuntimeBoardEvents', () => {
  it('parses severities filter and rejects unknown values', () => {
    recordSampleEvent({ severity: 'info' });
    recordSampleEvent({ severity: 'warn' });
    recordSampleEvent({ severity: 'critical' });

    const warnOnly = queryRuntimeBoardEvents(new URLSearchParams('severities=warn'));
    expect(warnOnly.events.every((e) => e.severity === 'warn')).toBe(true);
    expect(warnOnly.events).toHaveLength(1);

    const subset = queryRuntimeBoardEvents(new URLSearchParams('severities=warn,critical'));
    expect(subset.events.map((e) => e.severity).sort()).toEqual(['critical', 'warn']);

    expect(() => queryRuntimeBoardEvents(new URLSearchParams('severities=warn,nope'))).toThrow(InvalidQueryError);
  });

  it('parses since filter and rejects non-ISO values', () => {
    recordSampleEvent();
    const future = new Date(Date.now() + 60_000).toISOString();
    const filtered = queryRuntimeBoardEvents(new URLSearchParams(`since=${encodeURIComponent(future)}`));
    expect(filtered.events).toHaveLength(0);

    expect(() => queryRuntimeBoardEvents(new URLSearchParams('since=not-an-iso'))).toThrow(InvalidQueryError);
  });

  it('parses kinds filter and supports area.* prefix', () => {
    recordSampleEvent({ kind: 'container.killed' });
    recordSampleEvent({ kind: 'observability.event-write-failed' });

    const containerOnly = queryRuntimeBoardEvents(new URLSearchParams('kinds=container.*'));
    expect(containerOnly.events.every((e) => e.kind.startsWith('container.'))).toBe(true);
    expect(containerOnly.events).toHaveLength(1);
  });

  it('filters by sessionId', () => {
    recordSampleEvent({ sessionId: 'sess-A' });
    recordSampleEvent({ sessionId: 'sess-B' });
    recordSampleEvent({});

    const onlyA = queryRuntimeBoardEvents(new URLSearchParams('sessionId=sess-A'));
    expect(onlyA.events.every((e) => e.sessionId === 'sess-A')).toBe(true);
    expect(onlyA.events).toHaveLength(1);
  });

  it('clamps limit and computes hasMore + nextSince', () => {
    for (let i = 0; i < 5; i++) recordSampleEvent();
    const limited = queryRuntimeBoardEvents(new URLSearchParams('limit=3'));
    expect(limited.events).toHaveLength(3);
    expect(limited.hasMore).toBe(true);
    expect(limited.nextSince).toBe(limited.events[limited.events.length - 1].occurredAt);

    const unlimited = queryRuntimeBoardEvents(new URLSearchParams('limit=100'));
    expect(unlimited.hasMore).toBe(false);
  });

  it('count=1 returns the exact matching total however small the page is', () => {
    for (let i = 0; i < 7; i++) recordSampleEvent({ severity: 'error' });
    for (let i = 0; i < 4; i++) recordSampleEvent({ severity: 'warn' });
    recordSampleEvent({ severity: 'critical' });

    const counted = queryRuntimeBoardEvents(new URLSearchParams('severities=error,critical&limit=1&count=1'));
    expect(counted.events).toHaveLength(1);
    expect(counted.hasMore).toBe(true);
    expect(counted.total).toBe(8);

    const future = new Date(Date.now() + 60_000).toISOString();
    const empty = queryRuntimeBoardEvents(new URLSearchParams(`count=1&since=${encodeURIComponent(future)}`));
    expect(empty.total).toBe(0);

    expect(queryRuntimeBoardEvents(new URLSearchParams('severities=error')).total).toBeUndefined();
    expect(() => queryRuntimeBoardEvents(new URLSearchParams('count=yes'))).toThrow(InvalidQueryError);
  });

  it('rejects invalid limit values', () => {
    expect(() => queryRuntimeBoardEvents(new URLSearchParams('limit=0'))).toThrow(InvalidQueryError);
    expect(() => queryRuntimeBoardEvents(new URLSearchParams('limit=-1'))).toThrow(InvalidQueryError);
    expect(() => queryRuntimeBoardEvents(new URLSearchParams('limit=abc'))).toThrow(InvalidQueryError);
    expect(() => queryRuntimeBoardEvents(new URLSearchParams('limit=1.5'))).toThrow(InvalidQueryError);
  });
});

describe('queryRuntimeBoardEventChain', () => {
  it('returns the start event + its causation chain ASC by occurredAt', () => {
    const e1 = recordRuntimeEvent({
      severity: 'warn',
      summary: 'root',
      occurredAt: '2026-05-16T12:00:00.000Z',
      detail: { kind: 'observability.event-write-failed', originalKind: 'r', error: 'x' },
    });
    const e2 = recordRuntimeEvent({
      severity: 'warn',
      summary: 'child',
      causationId: e1,
      occurredAt: '2026-05-16T12:00:01.000Z',
      detail: { kind: 'observability.event-write-failed', originalKind: 'c', error: 'y' },
    });

    const chain = queryRuntimeBoardEventChain(e2);
    expect(chain.events.map((e) => e.id)).toEqual([e1, e2]);
  });

  it('returns [self] when there is no causation parent', () => {
    const id = recordSampleEvent();
    const chain = queryRuntimeBoardEventChain(id);
    expect(chain.events).toHaveLength(1);
    expect(chain.events[0].id).toBe(id);
  });

  it('throws InvalidQueryError on empty eventId', () => {
    expect(() => queryRuntimeBoardEventChain('')).toThrow(InvalidQueryError);
  });
});

describe('queryRuntimeBoardTaskSeries', () => {
  it('requires seriesId param', () => {
    expect(() => queryRuntimeBoardTaskSeries(new URLSearchParams(''))).toThrow(InvalidQueryError);
    expect(() => queryRuntimeBoardTaskSeries(new URLSearchParams('seriesId='))).toThrow(InvalidQueryError);
  });

  it('rejects invalid limit', () => {
    expect(() => queryRuntimeBoardTaskSeries(new URLSearchParams('seriesId=s&limit=0'))).toThrow(InvalidQueryError);
  });

  it('returns empty runs when no active sessions exist', () => {
    const result = queryRuntimeBoardTaskSeries(new URLSearchParams('seriesId=any'));
    expect(result).toEqual({ runs: [], hasMore: false, readErrors: [] });
  });

  it('projects the latest submission, attempt count, report outcome and primary issue for each run', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'queries-task-series-'));
    try {
      seedSession('sess-series');
      const inboundPath = join(tmp, 'inbound.db');
      ensureSchema(inboundPath, 'inbound');
      const inbound = new Database(inboundPath);
      const insertTask = inbound.prepare(
        `INSERT INTO messages_in (
           id, seq, kind, timestamp, status, tries, trigger, content, series_id
         ) VALUES (?, NULL, 'task', ?, 'done', 0, 1, ?, 'series-audit')`,
      );
      insertTask.run('task-report', '2026-07-15T10:02:00.000Z', JSON.stringify({ text: 'audit with report' }));
      insertTask.run('task-rejected', '2026-07-15T10:01:00.000Z', JSON.stringify({ text: 'rejected audit' }));
      inbound.close();

      beginNmemAuditSubmission({
        messageOutId: 'submission-old',
        sourceSessionId: 'sess-series',
        sourceAgentGroupId: 'ag-detail',
        sourceTaskId: 'task-report',
        report: {},
      });
      finishNmemAuditSubmission('submission-old', {
        status: 'rejected',
        stage: 'validation',
        errorCode: 'NMEM_AUDIT_INVALID_REPORT',
        validationErrors: ['旧提交缺少冻结证据'],
      });
      getDb()
        .prepare('UPDATE nmem_audit_submissions SET received_at = ? WHERE message_out_id = ?')
        .run('2026-07-15T10:00:00.000Z', 'submission-old');

      const report = insertNmemAuditReport({
        sourceTaskId: 'task-report',
        sourceSeriesId: 'series-audit',
        sourceSessionId: 'sess-series',
        report: findingsAuditReport(),
      }).report;
      beginNmemAuditSubmission({
        messageOutId: 'submission-accepted',
        sourceSessionId: 'sess-series',
        sourceAgentGroupId: 'ag-detail',
        sourceTaskId: 'task-report',
        report: findingsAuditReport(),
      });
      finishNmemAuditSubmission('submission-accepted', {
        status: 'accepted',
        stage: 'persisted',
        acceptedReportId: report.id,
      });
      getDb()
        .prepare('UPDATE nmem_audit_submissions SET received_at = ? WHERE message_out_id = ?')
        .run('2026-07-15T10:03:00.000Z', 'submission-accepted');

      beginNmemAuditSubmission({
        messageOutId: 'submission-rejected',
        sourceSessionId: 'sess-series',
        sourceAgentGroupId: 'ag-detail',
        sourceTaskId: 'task-rejected',
        report: {},
      });
      finishNmemAuditSubmission('submission-rejected', {
        status: 'rejected',
        stage: 'validation',
        errorCode: 'NMEM_AUDIT_INVALID_REPORT',
        validationErrors: ['报告缺少 counterevidence_search 阶段'],
      });

      const result = queryRuntimeBoardTaskSeries(new URLSearchParams('seriesId=series-audit'), {
        inboundPathFor: () => inboundPath,
      });

      expect(result.runs).toHaveLength(2);
      expect(result.runs[0]).toMatchObject({
        id: 'task-report',
        audit_submission_status: 'accepted',
        audit_submission_count: 2,
        audit_submission_error: null,
        audit_submission_error_code: null,
        audit_outcome: 'findings',
        audit_severity: 'high',
        primary_issue: '状态倒置',
      });
      expect(result.runs[1]).toMatchObject({
        id: 'task-rejected',
        audit_submission_status: 'rejected',
        audit_submission_count: 1,
        audit_submission_error: '报告缺少 counterevidence_search 阶段',
        audit_submission_error_code: 'NMEM_AUDIT_INVALID_REPORT',
        audit_outcome: null,
        audit_severity: null,
        primary_issue: '报告缺少 counterevidence_search 阶段',
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('still surfaces runs recorded in a since-closed session (series ids are re-seeded into a successor session)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'queries-task-series-closed-'));
    try {
      seedSession('sess-closed');
      getDb().prepare("UPDATE sessions SET status = 'closed' WHERE id = ?").run('sess-closed');

      const inboundPath = join(tmp, 'inbound.db');
      ensureSchema(inboundPath, 'inbound');
      const inbound = new Database(inboundPath);
      inbound
        .prepare(
          `INSERT INTO messages_in (
             id, seq, kind, timestamp, status, tries, trigger, content, series_id
           ) VALUES (?, NULL, 'task', ?, 'done', 0, 1, ?, 'series-legacy')`,
        )
        .run('task-legacy', '2026-07-15T10:00:00.000Z', JSON.stringify({ text: 'ran before the cutover' }));
      inbound.close();

      const result = queryRuntimeBoardTaskSeries(new URLSearchParams('seriesId=series-legacy'), {
        inboundPathFor: () => inboundPath,
      });

      expect(result.readErrors).toEqual([]);
      expect(result.runs.map((run) => run.id)).toEqual(['task-legacy']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('pages the newest runs even when older runs carry a far-future process_after', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'queries-task-series-reschedule-'));
    try {
      seedSession('sess-reschedule');
      const inboundPath = join(tmp, 'inbound.db');
      ensureSchema(inboundPath, 'inbound');
      const inbound = new Database(inboundPath);
      const insertTask = inbound.prepare(
        `INSERT INTO messages_in (
           id, seq, kind, timestamp, status, process_after, tries, trigger, content, series_id
         ) VALUES (?, NULL, 'task', ?, 'done', ?, 0, 1, ?, 'series-reschedule')`,
      );
      insertTask.run('old-a', '2026-07-01T09:00:00.000Z', '2026-12-01T00:00:00.000Z', '{}');
      insertTask.run('old-b', '2026-07-01T10:00:00.000Z', '2026-12-02T00:00:00.000Z', '{}');
      insertTask.run('new-a', '2026-07-20T09:00:00.000Z', null, '{}');
      insertTask.run('new-b', '2026-07-20T10:00:00.000Z', null, '{}');
      inbound.close();

      const result = queryRuntimeBoardTaskSeries(new URLSearchParams('seriesId=series-reschedule&limit=2'), {
        inboundPathFor: () => inboundPath,
      });

      expect(result.runs.map((run) => run.id)).toEqual(['new-b', 'new-a']);
      expect(result.hasMore).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resolves agent groups once and skips the SQLite open for sessions with no inbound.db (N+1 regression)', () => {
    const sessionCount = 5;
    for (let i = 0; i < sessionCount; i += 1) {
      createAgentGroup({
        id: `ag-n1-${i}`,
        name: `n+1 group ${i}`,
        folder: `groups/n1-${i}`,
        created_at: '2026-06-10T00:00:00.000Z',
      });
      createSession({
        id: `sess-n1-${i}`,
        agent_group_id: `ag-n1-${i}`,
        messaging_group_id: null,
        thread_id: null,
        status: 'active',
        container_status: 'running',
        last_active: null,
        created_at: '2026-06-10T00:00:00.000Z',
      });
    }

    const getAgentGroupSpy = vi.spyOn(agentGroupsModule, 'getAgentGroup');
    const existsSyncSpy = vi.spyOn(fs, 'existsSync');

    const result = queryRuntimeBoardTaskSeries(new URLSearchParams('seriesId=series-n1'), {
      inboundPathFor: (agentGroupId, sessionId) => `/nonexistent/${agentGroupId}/${sessionId}/inbound.db`,
    });

    expect(result.runs).toEqual([]);
    expect(result.readErrors).toEqual([]);
    expect(getAgentGroupSpy).not.toHaveBeenCalled();
    const nonexistentChecks = existsSyncSpy.mock.calls.filter(([p]) => String(p).includes('/nonexistent/'));
    expect(nonexistentChecks).toHaveLength(sessionCount);

    getAgentGroupSpy.mockRestore();
    existsSyncSpy.mockRestore();
  });
});

function findingsAuditReport() {
  return {
    schema_version: 1,
    outcome: 'findings',
    severity: 'high',
    title: '记忆状态核查',
    scope: '目标主题',
    trigger: '历史结论可能覆盖新决定',
    executive_conclusion: '发现旧路线仍被当作现行路线。',
    current_state: '新路线已经生效。',
    trace: [
      {
        index: 1,
        phase: 'memory_inspection',
        tool: 'memory_search',
        query: '旧路线',
        source_refs: [{ type: 'memory', id: 'mem-old' }],
      },
      {
        index: 2,
        phase: 'source_reconstruction',
        tool: 'thread_fetch_messages',
        query: '新决定',
        source_refs: [{ type: 'thread', id: 'thread-new' }],
      },
      {
        index: 3,
        phase: 'counterevidence_search',
        tool: 'thread_search',
        query: '是否重新启用旧路线',
        source_refs: [{ type: 'thread', id: 'thread-new' }],
      },
    ],
    material: [
      {
        source_type: 'memory',
        source_ref: 'mem-old',
        captured_at: '2026-07-15T01:00:00Z',
        source_hash: 'hash-1',
        excerpt: '旧路线仍被标记为当前。',
      },
      {
        source_type: 'thread',
        source_ref: 'thread-new',
        captured_at: '2026-07-15T01:01:00Z',
        source_hash: 'hash-2',
        excerpt: '新决定明确否决旧路线。',
      },
    ],
    findings: [
      {
        title: '状态倒置',
        current_state: '旧路线仍为当前',
        finding: '更晚决定没有覆盖旧记忆状态。',
        evidence_refs: ['mem-old', 'thread-new'],
      },
    ],
    counterevidence: { searched: ['重新启用旧路线'], result: '未找到重新启用证据' },
    rationale: '完整核对记忆、原始会话与反证。',
  };
}

function seedSession(id = 'sess-detail-1'): void {
  createAgentGroup({
    id: 'ag-detail',
    name: 'detail group',
    folder: 'groups/detail',
    created_at: '2026-06-10T00:00:00.000Z',
  });
  createSession({
    id,
    agent_group_id: 'ag-detail',
    messaging_group_id: null,
    thread_id: null,
    status: 'active',
    container_status: 'running',
    last_active: null,
    created_at: '2026-06-10T00:00:00.000Z',
  });
  seedGroupConfig('ag-detail', {
    runtimeRoutes: {
      defaultRoute: 'primary',
      routes: { primary: { channel: 'codex-oauth', model: 'gpt-test' } },
    },
  });
}

describe('queryRuntimeBoardSessionDrawer recentInbound messages', () => {
  let tmp: string;
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('lists chat inbound only, counts due task runs among the turns, and returns no tasks or events', () => {
    tmp = mkdtempSync(join(tmpdir(), 'queries-drawer-'));
    seedSession();
    const inboundPath = join(tmp, 'inbound.db');
    ensureSchema(inboundPath, 'inbound');
    const db = new Database(inboundPath);
    const insert = db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, trigger, content)
       VALUES (?, ?, ?, ?, 'done', 0, 1, ?)`,
    );
    insert.run('m1', 41, 'chat', '2026-06-10T10:00:00.000Z', JSON.stringify({ text: 'hi' }));
    insert.run('m2', 42, 'chat-sdk', '2026-06-10T10:01:00.000Z', JSON.stringify({ text: 'again' }));
    insert.run('t1', 43, 'task', '2026-06-10T10:02:00.000Z', JSON.stringify({ text: 'a task' }));
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, process_after, tries, trigger, content)
       VALUES ('t2', 44, 'task', '2026-06-10T10:03:00.000Z', 'pending', '2999-01-01T00:00:00.000Z', 0, 1, '{}')`,
    ).run();
    db.prepare(`UPDATE messages_in SET status = 'failed' WHERE id = 't1'`).run();
    db.close();

    const res = queryRuntimeBoardSessionDrawer('sess-detail-1', {
      inboundPathFor: () => inboundPath,
      outboundPathFor: () => join(tmp, 'missing-outbound.db'),
    });
    expect(res.recentInbound.map((m) => m.id)).toEqual(['m2', 'm1']);
    expect(res.recentInbound[0]).toMatchObject({ seq: 42, kind: 'chat-sdk', status: 'done' });
    expect(res).not.toHaveProperty('tasks');
    expect(res).not.toHaveProperty('events');
    expect(res.session).toMatchObject({
      conversationTurnCount: 3,
      todayTurnCount: 0,
      scheduledTurnCount: 1,
      todayScheduledTurnCount: 0,
      sessionName: 'detail group',
      topicName: null,
    });
  });

  it('keeps replies bound to the visible inbound window when unbound technical rows fill the tail', () => {
    tmp = mkdtempSync(join(tmpdir(), 'queries-drawer-outbound-'));
    seedSession();
    const inboundPath = join(tmp, 'inbound.db');
    const outboundPath = join(tmp, 'outbound.db');
    ensureSchema(inboundPath, 'inbound');
    ensureSchema(outboundPath, 'outbound');
    const inboundDb = new Database(inboundPath);
    inboundDb
      .prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, trigger, content)
         VALUES ('visible-inbound', 1, 'chat', '2026-06-10T10:00:00.000Z', 'done', 0, 1, '{}')`,
      )
      .run();
    inboundDb.close();
    const outboundDb = new Database(outboundPath);
    outboundDb
      .prepare(
        `INSERT INTO container_state (id, current_tool, tool_declared_timeout_ms, tool_started_at, updated_at)
         VALUES (1, 'calendar.create_event', 30000, '2026-06-10T10:00:00.000Z', '2026-06-10T10:00:00.000Z')`,
      )
      .run();
    outboundDb
      .prepare(
        `INSERT INTO messages_out (id, seq, timestamp, kind, content, in_reply_to)
         VALUES ('visible-reply', 1, '2026-06-10T10:00:01.000Z', 'chat', '{"text":"reply"}', 'visible-inbound')`,
      )
      .run();
    const insertInternal = outboundDb.prepare(
      `INSERT INTO messages_out (id, seq, timestamp, kind, content, in_reply_to)
       VALUES (?, ?, ?, 'chronicle_command', '{}', NULL)`,
    );
    for (let index = 0; index < 105; index += 1) {
      insertInternal.run(
        `internal-${index}`,
        index + 2,
        `2026-06-10T10:01:${String(index % 60).padStart(2, '0')}.000Z`,
      );
    }
    outboundDb.close();

    const res = queryRuntimeBoardSessionDrawer('sess-detail-1', {
      inboundPathFor: () => inboundPath,
      outboundPathFor: () => outboundPath,
    });

    expect(res.recentOutbound.some((row) => row.id === 'visible-reply')).toBe(true);
    expect(res.recentOutbound.filter((row) => row.in_reply_to === null)).toHaveLength(100);
    expect(res.currentTool).toEqual({
      tool: 'calendar.create_event',
      startedAt: '2026-06-10T10:00:00.000Z',
      declaredTimeoutMs: 30000,
    });
  });

  it('uses the named Runtime Route for header metadata', () => {
    tmp = mkdtempSync(join(tmpdir(), 'queries-drawer-provider-'));
    seedSession();
    seedGroupConfig('ag-detail', {
      runtimeRoutes: {
        defaultRoute: 'primary',
        routes: {
          primary: { channel: 'codex-oauth', model: 'gpt-authoritative' },
          'claude-session': {
            channel: 'claude-oauth',
            model: 'claude-model-authoritative',
          },
        },
      },
    });
    const inboundPath = join(tmp, 'inbound.db');
    const outboundPath = join(tmp, 'outbound.db');
    ensureSchema(inboundPath, 'inbound');
    ensureSchema(outboundPath, 'outbound');

    const groupResolved = queryRuntimeBoardSessionDrawer('sess-detail-1', {
      inboundPathFor: () => inboundPath,
      outboundPathFor: () => outboundPath,
    });
    expect(groupResolved.session).toMatchObject({ agentProvider: 'codex', model: 'gpt-authoritative' });

    getDb().prepare("UPDATE sessions SET runtime_route_id = 'claude-session' WHERE id = 'sess-detail-1'").run();
    const sessionPinned = queryRuntimeBoardSessionDrawer('sess-detail-1', {
      inboundPathFor: () => inboundPath,
      outboundPathFor: () => outboundPath,
    });
    expect(sessionPinned.session).toMatchObject({ agentProvider: 'claude', model: 'claude-model-authoritative' });
  });
});

describe('querySessionConversation', () => {
  it('reads only this page of Host turn evidence and keeps the ledger available when a reader fails', () => {
    tmp = mkdtempSync(join(tmpdir(), 'queries-conversation-evidence-'));
    seedSession();
    const inboundPath = join(tmp, 'inbound.db');
    const outboundPath = join(tmp, 'outbound.db');
    ensureSchema(inboundPath, 'inbound');
    ensureSchema(outboundPath, 'outbound');
    const db = new Database(inboundPath);
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, trigger, content, turn_id)
      VALUES (?, ?, 'chat', ?, 'done', 0, 1, '{}', ?)`,
    ).run('i1', 1, '2026-10-13T14:00:00Z', 'host-1');
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, trigger, content, turn_id)
      VALUES (?, ?, 'chat', ?, 'done', 0, 1, '{}', ?)`,
    ).run('i2', 2, '2026-10-13T15:00:00Z', 'host-2');
    db.close();
    const read = vi.fn(() => [{ turnId: 'host-2', messageId: 'i2', modelId: 'claude', tools: [] }]);
    const options = {
      inboundPathFor: () => inboundPath,
      outboundPathFor: () => outboundPath,
      sessionEvidenceReaders: [
        {
          name: 'failed',
          read: () => {
            throw new Error('trace unavailable');
          },
        },
        { name: 'good', read },
      ],
    };
    const page = querySessionConversation('sess-detail-1', new URLSearchParams('limit=1'), options);
    expect(read).toHaveBeenCalledWith('sess-detail-1', ['host-2']);
    expect(page.inbound[0]).toMatchObject({ id: 'i2', turn_id: 'host-2', turnEvidence: { modelId: 'claude' } });
    expect(page.readErrors).toEqual([
      {
        source: 'central',
        message: 'failed: trace unavailable',
        failure: {
          code: 'session_conversation_read_failed',
          message: { key: 'productError.sessionConversationReadFailed', params: {} },
        },
      },
    ]);
    expect(page.hasMore).toBe(true);
    const older = querySessionConversation(
      'sess-detail-1',
      new URLSearchParams({ limit: '1', cursor: page.nextCursor! }),
      options,
    );
    expect(read).toHaveBeenLastCalledWith('sess-detail-1', ['host-1']);
    expect(older.inbound[0].turnEvidence).toBeUndefined();
  });
  let tmp: string;
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('pages the human ledger independently and returns bound delivery evidence', () => {
    tmp = mkdtempSync(join(tmpdir(), 'queries-conversation-'));
    seedSession();
    const inboundPath = join(tmp, 'inbound.db');
    const outboundPath = join(tmp, 'outbound.db');
    ensureSchema(inboundPath, 'inbound');
    ensureSchema(outboundPath, 'outbound');
    const inboundDb = new Database(inboundPath);
    const insertInbound = inboundDb.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, trigger, channel_type, content)
       VALUES (?, ?, 'chat', ?, 'done', 0, 1, 'telegram', ?)`,
    );
    for (let index = 1; index <= 3; index += 1) {
      insertInbound.run(
        `in-${index}`,
        index,
        `2026-06-10T10:0${index}:00.000Z`,
        JSON.stringify({ text: `question-${index}` }),
      );
    }
    inboundDb
      .prepare(
        `INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at)
         VALUES ('out-3', 'tg-3', 'delivered', '2026-06-10T10:03:02.000Z')`,
      )
      .run();
    inboundDb.close();

    const outboundDb = new Database(outboundPath);
    outboundDb
      .prepare(
        `INSERT INTO messages_out (id, seq, in_reply_to, timestamp, kind, channel_type, content)
         VALUES ('out-3', 3, 'in-3', '2026-06-10T10:03:01.000Z', 'chat', 'telegram', '{"text":"answer-3"}')`,
      )
      .run();
    outboundDb
      .prepare(
        `INSERT INTO processing_ack (message_id, status, status_changed)
         VALUES ('in-3', 'completed', '2026-06-10T10:03:02.000Z')`,
      )
      .run();
    outboundDb.close();

    const options = { inboundPathFor: () => inboundPath, outboundPathFor: () => outboundPath };
    const recent = querySessionConversation('sess-detail-1', new URLSearchParams('limit=2'), options);
    expect(recent.inbound.map((row) => row.id)).toEqual(['in-3', 'in-2']);
    expect(recent.hasMore).toBe(true);
    expect(recent.nextCursor).not.toBeNull();
    expect(recent.outbound[0]).toMatchObject({ id: 'out-3', delivery_status: 'delivered' });
    expect(recent.processing[0]).toMatchObject({ message_id: 'in-3', status: 'completed' });

    const older = querySessionConversation(
      'sess-detail-1',
      new URLSearchParams(`limit=2&cursor=${encodeURIComponent(recent.nextCursor!)}`),
      options,
    );
    expect(older.inbound.map((row) => row.id)).toEqual(['in-1']);
    expect(older.hasMore).toBe(false);
    expect(older.nextCursor).toBeNull();
  });

  it('rejects malformed conversation cursors instead of treating them as transcript cursors', () => {
    expect(() => querySessionConversation('sess-detail-1', new URLSearchParams('cursor=not-a-cursor'))).toThrow(
      InvalidQueryError,
    );
  });

  it('paginates proactive outbound chat without repeating legacy unbound rows on every page', () => {
    tmp = mkdtempSync(join(tmpdir(), 'queries-conversation-proactive-'));
    seedSession();
    const inboundPath = join(tmp, 'inbound.db');
    const outboundPath = join(tmp, 'outbound.db');
    ensureSchema(inboundPath, 'inbound');
    ensureSchema(outboundPath, 'outbound');
    const outboundDb = new Database(outboundPath);
    const insert = outboundDb.prepare(
      `INSERT INTO messages_out (id, seq, in_reply_to, timestamp, kind, content)
       VALUES (?, ?, NULL, ?, ?, ?)`,
    );
    for (let index = 1; index <= 3; index += 1) {
      insert.run(
        `proactive-${index}`,
        index,
        `2026-06-10T10:0${index}:00.000Z`,
        'chat',
        JSON.stringify({ text: `proactive-${index}` }),
      );
    }
    insert.run('internal-latest', 4, '2026-06-10T10:04:00.000Z', 'chronicle_command', '{}');
    outboundDb.close();

    const options = { inboundPathFor: () => inboundPath, outboundPathFor: () => outboundPath };
    const recent = querySessionConversation('sess-detail-1', new URLSearchParams('limit=2'), options);
    expect(recent.inbound).toEqual([]);
    expect(recent.outbound.map((row) => row.id)).toEqual(['proactive-3', 'proactive-2']);
    expect(recent.outbound.some((row) => row.id === 'internal-latest')).toBe(false);
    expect(recent.hasMore).toBe(true);

    const older = querySessionConversation(
      'sess-detail-1',
      new URLSearchParams(`limit=2&cursor=${encodeURIComponent(recent.nextCursor!)}`),
      options,
    );
    expect(older.outbound.map((row) => row.id)).toEqual(['proactive-1']);
    expect(older.outbound.map((row) => row.id)).not.toEqual(
      expect.arrayContaining(recent.outbound.map((row) => row.id)),
    );
    expect(older.hasMore).toBe(false);
  });

  it('caps bound outbound fan-out per inbound and avoids loading oversized JSON content', () => {
    tmp = mkdtempSync(join(tmpdir(), 'queries-conversation-fanout-'));
    seedSession();
    const inboundPath = join(tmp, 'inbound.db');
    const outboundPath = join(tmp, 'outbound.db');
    ensureSchema(inboundPath, 'inbound');
    ensureSchema(outboundPath, 'outbound');
    const inboundDb = new Database(inboundPath);
    inboundDb
      .prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, trigger, content)
         VALUES ('fanout-in', 1, 'chat', '2026-06-10T10:00:00.000Z', 'done', 0, 1, '{}')`,
      )
      .run();
    inboundDb.close();
    const outboundDb = new Database(outboundPath);
    const insert = outboundDb.prepare(
      `INSERT INTO messages_out (id, seq, in_reply_to, timestamp, kind, content)
       VALUES (?, ?, 'fanout-in', ?, 'chat', ?)`,
    );
    for (let index = 1; index <= 30; index += 1) {
      insert.run(
        `fanout-${String(index).padStart(2, '0')}`,
        index,
        `2026-06-10T10:00:${String(index).padStart(2, '0')}.000Z`,
        index === 30 ? JSON.stringify({ text: 'x'.repeat(300_000) }) : JSON.stringify({ text: `reply-${index}` }),
      );
    }
    outboundDb.close();

    const result = querySessionConversation('sess-detail-1', new URLSearchParams('limit=1'), {
      inboundPathFor: () => inboundPath,
      outboundPathFor: () => outboundPath,
    });
    expect(result.outbound).toHaveLength(25);
    expect(result.outboundTruncated).toBe(true);
    expect(result.outbound[0]).toMatchObject({ id: 'fanout-30', content: '', content_truncated: 1 });

    const drawer = queryRuntimeBoardSessionDrawer('sess-detail-1', {
      inboundPathFor: () => inboundPath,
      outboundPathFor: () => outboundPath,
    });
    expect(drawer.recentOutbound).toHaveLength(25);
    expect(drawer.outboundTruncated).toBe(true);
  });

  it('caps total bound outbound rows across many visible inbound messages', () => {
    tmp = mkdtempSync(join(tmpdir(), 'queries-conversation-total-cap-'));
    seedSession();
    const inboundPath = join(tmp, 'inbound.db');
    const outboundPath = join(tmp, 'outbound.db');
    ensureSchema(inboundPath, 'inbound');
    ensureSchema(outboundPath, 'outbound');
    const inboundDb = new Database(inboundPath);
    const insertInbound = inboundDb.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, trigger, content)
       VALUES (?, ?, 'chat', ?, 'done', 0, 1, '{}')`,
    );
    const outboundDb = new Database(outboundPath);
    const insertOutbound = outboundDb.prepare(
      `INSERT INTO messages_out (id, seq, in_reply_to, timestamp, kind, content)
       VALUES (?, ?, ?, ?, 'chat', '{}')`,
    );
    let outboundSeq = 1;
    for (let inboundIndex = 1; inboundIndex <= 21; inboundIndex += 1) {
      const inboundId = `total-in-${inboundIndex}`;
      insertInbound.run(inboundId, inboundIndex, `2026-06-10T10:${String(inboundIndex).padStart(2, '0')}:00.000Z`);
      for (let replyIndex = 1; replyIndex <= 25; replyIndex += 1) {
        insertOutbound.run(
          `total-out-${inboundIndex}-${replyIndex}`,
          outboundSeq++,
          inboundId,
          `2026-06-10T10:${String(inboundIndex).padStart(2, '0')}:${String(replyIndex).padStart(2, '0')}.000Z`,
        );
      }
    }
    inboundDb.close();
    outboundDb.close();

    const result = querySessionConversation('sess-detail-1', new URLSearchParams('limit=30'), {
      inboundPathFor: () => inboundPath,
      outboundPathFor: () => outboundPath,
    });
    expect(result.outbound).toHaveLength(500);
    expect(result.outboundTruncated).toBe(true);
  });
});

describe('querySessionTranscript', () => {
  let tmp: string;
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('returns session:null for an unknown session without throwing', () => {
    tmp = mkdtempSync(join(tmpdir(), 'queries-transcript-'));
    const res = querySessionTranscript('sess-unknown', new URLSearchParams(''));
    expect(res.session).toBeNull();
    expect(res.items).toEqual([]);
  });

  it('parses rollout files from the session dir and reports skipped reasoning', () => {
    tmp = mkdtempSync(join(tmpdir(), 'queries-transcript-'));
    seedSession();
    const rolloutDir = join(tmp, 'codex', 'sessions', '2026', '06', '10');
    mkdirSync(rolloutDir, { recursive: true });
    writeFileSync(
      join(rolloutDir, 'rollout-x.jsonl'),
      [
        JSON.stringify({
          timestamp: '2026-06-10T10:00:00.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'hello' },
        }),
        JSON.stringify({
          timestamp: '2026-06-10T10:00:01.000Z',
          type: 'response_item',
          payload: { type: 'reasoning', summary: [], encrypted_content: 'xxx' },
        }),
      ].join('\n'),
    );

    const res = querySessionTranscript('sess-detail-1', new URLSearchParams('limit=10'), {
      sessionDirFor: () => tmp,
    });
    expect(res.session).toEqual({ id: 'sess-detail-1', agentGroupId: 'ag-detail' });
    expect(res.items.map((i) => i.kind)).toEqual(['user_message']);
    expect(res.skipped.encryptedReasoning).toBe(1);
    expect(res.nextCursor).toBeNull();
  });

  it('accepts the opaque transcript cursor and rejects malformed cursors', () => {
    tmp = mkdtempSync(join(tmpdir(), 'queries-transcript-'));
    seedSession();
    const rolloutDir = join(tmp, 'codex', 'sessions', '2026', '06', '10');
    mkdirSync(rolloutDir, { recursive: true });
    writeFileSync(
      join(rolloutDir, 'rollout-2026-06-10T10-00-00-x.jsonl'),
      Array.from({ length: 3 }, (_, index) =>
        JSON.stringify({
          timestamp: `2026-06-10T10:00:0${index}.000Z`,
          type: 'event_msg',
          payload: { type: 'user_message', message: `message-${index}` },
        }),
      ).join('\n'),
    );

    const newest = querySessionTranscript('sess-detail-1', new URLSearchParams('limit=2'), {
      sessionDirFor: () => tmp,
    });
    expect(newest.items.map((item) => item.text)).toEqual(['message-1', 'message-2']);
    expect(newest.nextCursor).toEqual(expect.any(String));
    const older = querySessionTranscript(
      'sess-detail-1',
      new URLSearchParams({ limit: '2', cursor: newest.nextCursor ?? '' }),
      { sessionDirFor: () => tmp },
    );
    expect(older.items.map((item) => item.text)).toEqual(['message-0']);
    expect(older.nextCursor).toBeNull();

    expect(() =>
      querySessionTranscript('sess-detail-1', new URLSearchParams('cursor=not-a-cursor'), {
        sessionDirFor: () => tmp,
      }),
    ).toThrow(InvalidQueryError);
  });

  it('rejects an invalid limit', () => {
    tmp = mkdtempSync(join(tmpdir(), 'queries-transcript-'));
    expect(() => querySessionTranscript('s', new URLSearchParams('limit=-1'))).toThrow(InvalidQueryError);
  });
});

describe('querySessionLogs', () => {
  let tmp: string;
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('returns session-scoped host log lines', () => {
    tmp = mkdtempSync(join(tmpdir(), 'queries-logs-'));
    seedSession();
    writeFileSync(
      join(tmp, 'nanoclaw.log'),
      ['[10:00:00.000] INFO boot', '[10:00:01.000] INFO delivered sessionId="sess-detail-1"'].join('\n'),
    );
    const res = querySessionLogs('sess-detail-1', new URLSearchParams(''), { logDir: tmp });
    expect(res.session).toEqual({ id: 'sess-detail-1', agentGroupId: 'ag-detail' });
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0]).toContain('delivered');
  });

  it('narrows the lines to a window around an instant and rejects invalid window parameters', () => {
    tmp = mkdtempSync(join(tmpdir(), 'queries-logs-'));
    seedSession();
    const local = new Date(2026, 9, 1, 10, 0, 10);
    writeFileSync(
      join(tmp, 'nanoclaw.log'),
      ['[10:00:09.000] INFO near sessionId="sess-detail-1"', '[10:30:00.000] INFO far sessionId="sess-detail-1"'].join(
        '\n',
      ),
    );
    const res = querySessionLogs(
      'sess-detail-1',
      new URLSearchParams({ around: local.toISOString(), windowMs: '30000' }),
      { logDir: tmp },
    );
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0]).toContain('near');
    expect(() => querySessionLogs('sess-detail-1', new URLSearchParams('around=yesterday'), { logDir: tmp })).toThrow(
      InvalidQueryError,
    );
    expect(() =>
      querySessionLogs('sess-detail-1', new URLSearchParams(`around=${local.toISOString()}&windowMs=-5`), {
        logDir: tmp,
      }),
    ).toThrow(InvalidQueryError);
  });

  it('returns session:null for an unknown session', () => {
    tmp = mkdtempSync(join(tmpdir(), 'queries-logs-'));
    const res = querySessionLogs('sess-unknown', new URLSearchParams(''), { logDir: tmp });
    expect(res.session).toBeNull();
    expect(res.lines).toEqual([]);
  });
});
