import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { closeDb } from '../../shared/db/connection.js';
import { createAgentGroup } from '../../shared/db/agent-groups.js';
import { upsertLogicalChannel } from '../../shared/db/logical-channels.js';
import { createMessagingGroup } from '../../shared/db/messaging-groups.js';
import { upsertTopicTitle } from '../../shared/db/telegram-topic-titles.js';
import { insertNmemAuditReport } from '../../shared/db/nmem-audit-reports.js';
import { ensureSchema, migrateDeliveredTable } from '../../shared/db/session-db.js';
import type { AgentGroup, Session } from '../../shared/types.js';
import type { EventView } from './types-v2.js';
import * as snapshotModule from './snapshot-v2.js';
import { _resetSessionReadsForTests, collectRuntimeBoardSnapshotV2, toShellSnapshot } from './snapshot-v2.js';
import { realtimeHub } from './realtime-hub.js';
import {
  SNAPSHOT_CACHE_TTL_MS,
  _peekCachedAtForTests,
  getCachedShellSnapshot,
  getCachedSnapshot,
  getCachedSnapshotBody,
  getCachedSnapshotBodyWithEtag,
  resetSnapshotCacheForTests,
  invalidateSnapshotCache,
} from './snapshot-cache.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

let TMP: string;

function makeSessionPaths(session: Session): {
  inbound: string;
  outbound: string;
  heartbeat: string;
} {
  const dir = path.join(TMP, `${session.agent_group_id}_${session.id}`);
  fs.mkdirSync(dir, { recursive: true });
  return {
    inbound: path.join(dir, 'inbound.db'),
    outbound: path.join(dir, 'outbound.db'),
    heartbeat: path.join(dir, '.heartbeat'),
  };
}

function initInboundWithTasks(
  filePath: string,
  rows: Array<{
    id: string;
    series_id?: string | null;
    status: string;
    process_after?: string | null;
    tries?: number;
    content?: string;
  }>,
): void {
  ensureSchema(filePath, 'inbound');
  const db = new Database(filePath);
  const insert = db.prepare(
    `INSERT INTO messages_in (id, seq, kind, timestamp, status, process_after, recurrence, series_id, tries, trigger, content)
     VALUES (?, NULL, 'task', '2026-05-16T00:00:00.000Z', ?, ?, NULL, ?, ?, 1, ?)`,
  );
  for (const row of rows) {
    insert.run(
      row.id,
      row.status,
      row.process_after ?? null,
      row.series_id ?? null,
      row.tries ?? 0,
      row.content ?? JSON.stringify({ text: `task ${row.id}` }),
    );
  }
  db.close();
}

function initOutboundEmpty(filePath: string): void {
  ensureSchema(filePath, 'outbound');
}

function findingsAuditReport() {
  return {
    schema_version: 1,
    outcome: 'findings',
    severity: 'medium',
    title: '每日记忆治理核查',
    scope: 'active memory governance',
    trigger: 'daily audit',
    executive_conclusion: '发现一项旧记忆仍被错误召回。',
    current_state: '正式报告已形成。',
    trace: [
      {
        index: 1,
        phase: 'memory_inspection',
        tool: 'memory_search',
        query: 'active memory',
        source_refs: [{ type: 'memory', id: 'mem-old' }],
      },
      {
        index: 2,
        phase: 'source_reconstruction',
        tool: 'thread_fetch_messages',
        query: 'thread-current',
        source_refs: [{ type: 'thread', id: 'thread-current' }],
      },
      {
        index: 3,
        phase: 'counterevidence_search',
        tool: 'thread_search',
        query: 'superseded',
        source_refs: [{ type: 'thread', id: 'thread-current' }],
      },
    ],
    material: [
      {
        source_type: 'memory',
        source_ref: 'mem-old',
        captured_at: '2026-07-16T01:00:00Z',
        source_hash: 'hash-old',
        excerpt: '旧路线仍有效',
      },
      {
        source_type: 'thread',
        source_ref: 'thread-current',
        captured_at: '2026-07-16T01:01:00Z',
        source_hash: 'hash-current',
        excerpt: '旧路线已废止',
      },
    ],
    findings: [
      {
        title: '旧路线仍被召回',
        current_state: 'superseded',
        finding: '旧记忆与当前决定冲突。',
        evidence_refs: ['mem-old', 'thread-current'],
      },
    ],
    counterevidence: { searched: ['更晚决定'], result: '没有重新启用证据' },
    rationale: '原始记忆与更晚线程形成直接冲突。',
  };
}

beforeEach(() => {
  TMP = mkdtempSync(join(tmpdir(), 'snapshot-v2-'));
  resetSnapshotCacheForTests();
  _resetSessionReadsForTests();
  initMigratedTestDb();
});

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true });
  resetSnapshotCacheForTests();
  closeDb();
});

describe('collectRuntimeBoardSnapshotV2 — top-level wire shape', () => {
  it('returns the locked 7-field shape (INV-S6.1)', () => {
    const snapshot = collectRuntimeBoardSnapshotV2({
      now: new Date('2026-05-16T12:00:00.000Z'),
      sessions: [],
      agentGroups: [],
      loadEvents: () => [],
    });
    expect(Object.keys(snapshot).sort()).toEqual(
      ['edges', 'entities', 'events', 'generatedAt', 'readErrors', 'schemaVersion', 'summary', 'usage'].sort(),
    );
    expect(snapshot.schemaVersion).toBe(2);
    expect(snapshot.generatedAt).toBe('2026-05-16T12:00:00.000Z');
  });

  it('entities.{agentGroups,sessions,tasks} are deduplicated by id (INV-S6.2)', () => {
    const ag: AgentGroup = {
      id: 'ag-1',
      name: 'Test Group',
      folder: 'test-group',
      created_at: '2026-05-01T00:00:00.000Z',
    };
    const s1: Session = {
      id: 'sess-1',
      agent_group_id: 'ag-1',
      messaging_group_id: 'mg-1',
      thread_id: null,
      status: 'active',
      container_status: 'running',
      last_active: '2026-05-16T00:00:00.000Z',
      created_at: '2026-05-16T00:00:00.000Z',
    };
    const s2: Session = { ...s1, id: 'sess-2' };

    const p1 = makeSessionPaths(s1);
    const p2 = makeSessionPaths(s2);
    initInboundWithTasks(p1.inbound, [
      { id: 't-1', status: 'pending' },
      { id: 't-2', status: 'pending' },
    ]);
    initInboundWithTasks(p2.inbound, [{ id: 't-3', status: 'pending' }]);
    initOutboundEmpty(p1.outbound);
    initOutboundEmpty(p2.outbound);

    const snapshot = collectRuntimeBoardSnapshotV2({
      now: new Date('2026-05-16T12:00:00.000Z'),
      sessions: [s1, s2],
      agentGroups: [ag, ag],
      loadEvents: () => [],
      inboundPathFor: (s) => (s.id === 'sess-1' ? p1.inbound : p2.inbound),
      outboundPathFor: (s) => (s.id === 'sess-1' ? p1.outbound : p2.outbound),
      heartbeatPathFor: (s) => (s.id === 'sess-1' ? p1.heartbeat : p2.heartbeat),
    });

    expect(snapshot.entities.agentGroups.map((g) => g.id)).toEqual(['ag-1']);
    expect(snapshot.entities.sessions.map((s) => s.id).sort()).toEqual(['sess-1', 'sess-2']);
    expect(snapshot.entities.tasks.map((t) => t.id).sort()).toEqual(['t-1', 't-2', 't-3']);
  });

  it('excludes an archived agent group from entities.agentGroups by default, includes it with includeArchivedGroups', () => {
    const activeGroup: AgentGroup = {
      id: 'ag-active',
      name: 'Active Group',
      folder: 'active-group',
      created_at: '2026-05-01T00:00:00.000Z',
    };
    const archivedGroup: AgentGroup = {
      id: 'ag-archived',
      name: 'Archived Group',
      folder: 'archived-group',
      created_at: '2026-05-01T00:00:00.000Z',
      archived_at: '2026-05-10T00:00:00.000Z',
    };
    const s1: Session = {
      id: 'sess-active',
      agent_group_id: 'ag-active',
      messaging_group_id: 'mg-1',
      thread_id: null,
      status: 'active',
      container_status: 'running',
      last_active: '2026-05-16T00:00:00.000Z',
      created_at: '2026-05-16T00:00:00.000Z',
    };
    const s2: Session = { ...s1, id: 'sess-archived', agent_group_id: 'ag-archived' };

    const p1 = makeSessionPaths(s1);
    const p2 = makeSessionPaths(s2);
    initInboundWithTasks(p1.inbound, [{ id: 't-1', status: 'pending' }]);
    initInboundWithTasks(p2.inbound, [{ id: 't-2', status: 'pending' }]);
    initOutboundEmpty(p1.outbound);
    initOutboundEmpty(p2.outbound);

    const buildSnapshot = (includeArchivedGroups?: boolean) =>
      collectRuntimeBoardSnapshotV2({
        now: new Date('2026-05-16T12:00:00.000Z'),
        sessions: [s1, s2],
        agentGroups: [activeGroup, archivedGroup],
        includeArchivedGroups,
        loadEvents: () => [],
        inboundPathFor: (s) => (s.id === 'sess-active' ? p1.inbound : p2.inbound),
        outboundPathFor: (s) => (s.id === 'sess-active' ? p1.outbound : p2.outbound),
        heartbeatPathFor: (s) => (s.id === 'sess-active' ? p1.heartbeat : p2.heartbeat),
      });

    const defaultSnapshot = buildSnapshot();
    expect(defaultSnapshot.entities.agentGroups.map((g) => g.id)).toEqual(['ag-active']);
    expect(defaultSnapshot.entities.sessions.map((s) => s.id).sort()).toEqual(['sess-active', 'sess-archived']);

    const withArchived = buildSnapshot(true);
    expect(withArchived.entities.agentGroups.map((g) => g.id).sort()).toEqual(['ag-active', 'ag-archived']);
    const archivedView = withArchived.entities.agentGroups.find((g) => g.id === 'ag-archived')!;
    expect(archivedView.archived).toBe(true);
    const activeView = withArchived.entities.agentGroups.find((g) => g.id === 'ag-active')!;
    expect(activeView.archived).toBe(false);
  });

  it('projects task_meta for nMem audit cross-lens links', () => {
    const ag: AgentGroup = {
      id: 'talk_agent',
      name: 'Talk',
      folder: 'talk',
      created_at: '2026-07-15T00:00:00Z',
    };
    const session: Session = {
      id: 'sess-audit',
      agent_group_id: 'talk_agent',
      messaging_group_id: 'mg-1',
      thread_id: 'thread-1',
      logical_channel_id: 'talk_review',
      status: 'active',
      container_status: 'idle',
      last_active: null,
      created_at: '2026-07-15T00:00:00Z',
    };
    const paths = makeSessionPaths(session);
    initInboundWithTasks(paths.inbound, [
      {
        id: 'task-audit',
        series_id: 'talk-daily-memory-governance',
        status: 'pending',
        content: JSON.stringify({
          prompt: 'deep audit',
          task_meta: { domain: 'nmem', kind: 'memory-audit', title: '每日记忆深度核查' },
        }),
      },
    ]);
    initOutboundEmpty(paths.outbound);
    const [task] = collectRuntimeBoardSnapshotV2({
      sessions: [session],
      agentGroups: [ag],
      loadEvents: () => [],
      inboundPathFor: () => paths.inbound,
      outboundPathFor: () => paths.outbound,
      heartbeatPathFor: () => paths.heartbeat,
    }).entities.tasks;
    expect(task).toMatchObject({
      prompt: 'deep audit',
      domain: 'nmem',
      kind: 'memory-audit',
      displayTitle: '每日记忆深度核查',
      auditReportId: null,
    });
  });

  it('names a session by its logical channel and gives the topic and channel separately', () => {
    const ag: AgentGroup = {
      id: 'talk_agent',
      name: 'Talk',
      folder: 'talk',
      created_at: '2026-07-15T00:00:00Z',
    };
    createAgentGroup(ag);
    upsertLogicalChannel({
      id: 'daily',
      name: 'Daily digest',
      kind: 'front',
      agent_group_id: 'talk_agent',
      created_at: '2026-07-15T00:00:00Z',
    });
    upsertTopicTitle('telegram:-100:7', 'Synthetic forum topic');
    createMessagingGroup({
      id: 'mg-wechat',
      channel_type: 'wechat',
      platform_id: 'synthetic-wechat',
      name: null,
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: '2026-07-15T00:00:00Z',
    });
    const base: Session = {
      id: 'sess-topic',
      agent_group_id: 'talk_agent',
      messaging_group_id: null,
      thread_id: 'telegram:-100:7',
      logical_channel_id: 'daily',
      status: 'active',
      container_status: 'idle',
      last_active: null,
      created_at: '2026-07-15T00:00:00Z',
    };
    const sessions: Session[] = [
      base,
      { ...base, id: 'sess-wechat', thread_id: null, logical_channel_id: null, messaging_group_id: 'mg-wechat' },
    ];
    const paths = makeSessionPaths(base);
    initInboundWithTasks(paths.inbound, []);
    initOutboundEmpty(paths.outbound);
    const views = collectRuntimeBoardSnapshotV2({
      sessions,
      agentGroups: [ag],
      loadEvents: () => [],
      inboundPathFor: () => paths.inbound,
      outboundPathFor: () => paths.outbound,
      heartbeatPathFor: () => paths.heartbeat,
    }).entities.sessions;
    expect(views.find((view) => view.id === 'sess-topic')).toMatchObject({
      sessionName: 'Daily digest',
      topicName: 'Synthetic forum topic',
      channelType: 'telegram',
    });
    expect(views.find((view) => view.id === 'sess-wechat')).toMatchObject({
      sessionName: 'Talk',
      topicName: null,
      channelType: 'wechat',
    });
  });

  it('recognizes a manual nMem audit from its durable report when task_meta is missing', () => {
    const ag: AgentGroup = {
      id: 'talk_agent',
      name: 'Talk',
      folder: 'talk',
      created_at: '2026-07-16T00:00:00Z',
    };
    const session: Session = {
      id: 'sess-manual-audit',
      agent_group_id: 'talk_agent',
      messaging_group_id: 'mg-1',
      thread_id: 'thread-1',
      logical_channel_id: 'talk_review',
      status: 'active',
      container_status: 'idle',
      last_active: null,
      created_at: '2026-07-16T00:00:00Z',
    };
    const paths = makeSessionPaths(session);
    initInboundWithTasks(paths.inbound, [
      {
        id: 'task-manual-audit',
        series_id: 'task-manual-audit',
        status: 'completed',
        content: JSON.stringify({ prompt: '执行每日 nMem 记忆治理调查' }),
      },
    ]);
    initOutboundEmpty(paths.outbound);
    insertNmemAuditReport({
      sourceTaskId: 'task-manual-audit',
      sourceSeriesId: 'task-manual-audit',
      sourceSessionId: session.id,
      report: findingsAuditReport(),
    });

    const [task] = collectRuntimeBoardSnapshotV2({
      sessions: [session],
      agentGroups: [ag],
      loadEvents: () => [],
      loadNmemGovernanceCases: (taskIds) => {
        expect(taskIds).toContain('task-manual-audit');
        return new Map([
          ['task-manual-audit', { reviewStatus: 'approved' as const, executionStatus: 'applied' as const }],
        ]);
      },
      inboundPathFor: () => paths.inbound,
      outboundPathFor: () => paths.outbound,
      heartbeatPathFor: () => paths.heartbeat,
    }).entities.tasks;

    expect(task).toMatchObject({
      domain: 'nmem',
      kind: 'memory-audit',
      displayTitle: '每日记忆治理核查',
      auditOutcome: 'findings',
      auditSeverity: 'medium',
      auditFindingCount: 1,
      auditPrimaryFinding: '旧路线仍被召回',
      auditGovernanceReviewStatus: 'approved',
      auditGovernanceExecutionStatus: 'applied',
    });
    expect(task.auditReportId).toMatch(/^nmem-audit-/);
  });
});

describe('collectRuntimeBoardSnapshotV2 edge derivation', () => {
  const ag: AgentGroup = {
    id: 'ag-edge',
    name: 'Edge Group',
    folder: 'edge-group',
    created_at: '2026-05-01T00:00:00.000Z',
  };
  const session: Session = {
    id: 'sess-edge',
    agent_group_id: 'ag-edge',
    messaging_group_id: 'mg-edge',
    thread_id: null,
    status: 'active',
    container_status: 'running',
    last_active: '2026-05-16T00:00:00.000Z',
    created_at: '2026-05-16T00:00:00.000Z',
  };

  function setupTasks(rows: Array<{ id: string; series_id?: string | null }>): {
    inbound: string;
    outbound: string;
    heartbeat: string;
  } {
    const paths = makeSessionPaths(session);
    initInboundWithTasks(
      paths.inbound,
      rows.map((r) => ({ id: r.id, status: 'pending', series_id: r.series_id ?? null })),
    );
    initOutboundEmpty(paths.outbound);
    return paths;
  }

  function snapshotWith(events: EventView[], taskRows: Array<{ id: string; series_id?: string | null }>) {
    const paths = setupTasks(taskRows);
    return collectRuntimeBoardSnapshotV2({
      now: new Date('2026-05-16T12:00:00.000Z'),
      sessions: [session],
      agentGroups: [ag],
      loadEvents: () => events,
      inboundPathFor: () => paths.inbound,
      outboundPathFor: () => paths.outbound,
      heartbeatPathFor: () => paths.heartbeat,
    });
  }

  it('event.causationId → caused_by edge', () => {
    const snapshot = snapshotWith(
      [eventFixture('evt-1', { causationId: null }), eventFixture('evt-2', { causationId: 'evt-1' })],
      [],
    );
    expect(snapshot.edges.some((e) => e.rel === 'caused_by' && e.from.id === 'evt-2' && e.to.id === 'evt-1')).toBe(
      true,
    );
  });

  it('event.sessionId / event.taskId → targets edges', () => {
    const snapshot = snapshotWith([eventFixture('evt-3', { sessionId: 'sess-edge', taskId: 't-1' })], [{ id: 't-1' }]);
    expect(
      snapshot.edges.some(
        (e) =>
          e.rel === 'targets' &&
          e.from.kind === 'event' &&
          e.from.id === 'evt-3' &&
          e.to.kind === 'session' &&
          e.to.id === 'sess-edge',
      ),
    ).toBe(true);
    expect(
      snapshot.edges.some(
        (e) => e.rel === 'targets' && e.from.id === 'evt-3' && e.to.kind === 'task' && e.to.id === 't-1',
      ),
    ).toBe(true);
  });

  it('event.agentGroupId without sessionId → targets agent_group', () => {
    const snapshot = snapshotWith([eventFixture('evt-4', { agentGroupId: 'ag-edge', sessionId: null })], []);
    expect(
      snapshot.edges.some(
        (e) => e.rel === 'targets' && e.from.id === 'evt-4' && e.to.kind === 'agent_group' && e.to.id === 'ag-edge',
      ),
    ).toBe(true);
  });

  it('session.agentGroupId → belongs_to agent_group, task.sessionId → belongs_to session', () => {
    const snapshot = snapshotWith([], [{ id: 't-2' }]);
    expect(
      snapshot.edges.some((e) => e.rel === 'belongs_to' && e.from.id === 'sess-edge' && e.to.id === 'ag-edge'),
    ).toBe(true);
    expect(
      snapshot.edges.some(
        (e) => e.rel === 'belongs_to' && e.from.kind === 'task' && e.from.id === 't-2' && e.to.id === 'sess-edge',
      ),
    ).toBe(true);
  });

  it('task.seriesId → spawned_by edges anchor to the earliest task in the series', () => {
    const snapshot = snapshotWith(
      [],
      [
        { id: 't-aaa', series_id: 'series-1' },
        { id: 't-bbb', series_id: 'series-1' },
        { id: 't-ccc', series_id: 'series-1' },
      ],
    );
    const spawnedBy = snapshot.edges.filter((e) => e.rel === 'spawned_by');
    expect(spawnedBy.map((e) => `${e.from.id}->${e.to.id}`).sort()).toEqual(['t-bbb->t-aaa', 't-ccc->t-aaa']);
  });

  it('deduplicates (from, to, rel) triples', () => {
    const snapshot = snapshotWith(
      [eventFixture('evt-5', { sessionId: 'sess-edge' }), eventFixture('evt-6', { sessionId: 'sess-edge' })],
      [{ id: 't-1' }, { id: 't-2' }],
    );
    const triples = snapshot.edges.map((e) => `${e.from.kind}:${e.from.id}|${e.to.kind}:${e.to.id}|${e.rel}`);
    expect(new Set(triples).size).toBe(triples.length);
  });
});

describe('collectRuntimeBoardSnapshotV2 — summary counts', () => {
  it('counts events by severity and tasks by lane', () => {
    const ag: AgentGroup = {
      id: 'ag-sum',
      name: 'Sum',
      folder: 'sum',
      created_at: '2026-05-01T00:00:00.000Z',
    };
    const session: Session = {
      id: 'sess-sum',
      agent_group_id: 'ag-sum',
      messaging_group_id: 'mg-sum',
      thread_id: null,
      status: 'active',
      container_status: 'running',
      last_active: '2026-05-16T00:00:00.000Z',
      created_at: '2026-05-16T00:00:00.000Z',
    };
    const paths = makeSessionPaths(session);
    initInboundWithTasks(paths.inbound, [
      { id: 't-pending', status: 'pending' },
      { id: 't-failed', status: 'failed' },
      { id: 't-completed', status: 'completed' },
    ]);
    initOutboundEmpty(paths.outbound);

    const snapshot = collectRuntimeBoardSnapshotV2({
      now: new Date('2026-05-16T12:00:00.000Z'),
      sessions: [session],
      agentGroups: [ag],
      loadEvents: () => [
        eventFixture('e1', { severity: 'info' }),
        eventFixture('e2', { severity: 'warn' }),
        eventFixture('e3', { severity: 'warn' }),
        eventFixture('e4', { severity: 'critical' }),
      ],
      inboundPathFor: () => paths.inbound,
      outboundPathFor: () => paths.outbound,
      heartbeatPathFor: () => paths.heartbeat,
    });

    expect(snapshot.summary.incidents).toEqual({ info: 1, warn: 2, error: 0, critical: 1 });
    expect(snapshot.summary.tasks.failed).toBe(1);
    expect(snapshot.summary.tasks.completed).toBe(1);
    expect(snapshot.summary.tasks.due).toBe(1);
    expect(snapshot.summary.sessions.total).toBe(1);
  });
});

const afterRequest = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('snapshot cache', () => {
  it('TTL: returns the same object within the window', () => {
    const t0 = 1_000_000;
    const s1 = getCachedSnapshot(t0);
    const at1 = _peekCachedAtForTests();
    expect(getCachedSnapshot(t0 + SNAPSHOT_CACHE_TTL_MS - 1)).toBe(s1);
    expect(_peekCachedAtForTests()).toBe(at1);
  });

  it('collects inside the request only when there is no earlier collection', () => {
    const collect = vi.spyOn(snapshotModule, 'collectRuntimeBoardSnapshotV2');
    const first = getCachedSnapshot(1_000_000);
    expect(collect).toHaveBeenCalledTimes(1);
    expect(getCachedSnapshot(1_000_001)).toBe(first);
    resetSnapshotCacheForTests();
    expect(getCachedSnapshot(1_000_002)).not.toBe(first);
    expect(collect).toHaveBeenCalledTimes(2);
    collect.mockRestore();
  });

  it('after an invalidation answers with the earlier collection and replaces it behind the request', async () => {
    const collect = vi.spyOn(snapshotModule, 'collectRuntimeBoardSnapshotV2');
    const t0 = 1_000_000;
    const s1 = getCachedSnapshot(t0);
    invalidateSnapshotCache();
    expect(getCachedSnapshot(t0 + 10)).toBe(s1);
    invalidateSnapshotCache();
    expect(getCachedSnapshot(t0 + 20)).toBe(s1);
    expect(getCachedSnapshotBody('shell', t0 + 30)).toBeDefined();
    expect(collect).toHaveBeenCalledTimes(1);

    await afterRequest();
    expect(collect).toHaveBeenCalledTimes(2);
    const s2 = getCachedSnapshot(t0 + 40);
    expect(s2).not.toBe(s1);
    expect(getCachedSnapshot(t0 + 50)).toBe(s2);
    await afterRequest();
    expect(collect).toHaveBeenCalledTimes(2);
    collect.mockRestore();
  });

  it('TTL: returns the earlier collection once the window elapses and renews it behind the request', async () => {
    const t0 = 2_000_000;
    const s1 = getCachedSnapshot(t0);
    expect(getCachedSnapshot(t0 + SNAPSHOT_CACHE_TTL_MS)).toBe(s1);
    await afterRequest();
    const s2 = getCachedSnapshot(t0 + SNAPSHOT_CACHE_TTL_MS + 1);
    expect(s2).not.toBe(s1);
  });

  it('keeps answering with the earlier collection when a recomputation fails, and tries again', async () => {
    const t0 = 1_000_000;
    const s1 = getCachedSnapshot(t0);
    const collect = vi.spyOn(snapshotModule, 'collectRuntimeBoardSnapshotV2').mockImplementationOnce(() => {
      throw new Error('synthetic collection failure');
    });
    invalidateSnapshotCache();
    expect(getCachedSnapshot(t0 + 10)).toBe(s1);
    await afterRequest();
    expect(getCachedSnapshot(t0 + 20)).toBe(s1);
    await afterRequest();
    expect(collect).toHaveBeenCalledTimes(2);
    expect(getCachedSnapshot(t0 + 30)).not.toBe(s1);
    collect.mockRestore();
  });

  it('pings the panel again when the replacement is ready if a read got the old collection', async () => {
    const pings: number[] = [];
    const stop = realtimeHub.subscribe('board', (event) => {
      if (event.type === 'snapshot-dirty') pings.push(pings.length);
    });
    try {
      const t0 = 1_000_000;
      getCachedSnapshot(t0);
      invalidateSnapshotCache();
      expect(pings).toHaveLength(1);
      await afterRequest();
      expect(pings).toHaveLength(1);

      invalidateSnapshotCache();
      expect(pings).toHaveLength(2);
      getCachedSnapshot(t0 + 10);
      await afterRequest();
      expect(pings).toHaveLength(3);
    } finally {
      stop();
    }
  });

  it('gives each serialized view a content hash that holds for one collection', () => {
    const t0 = 4_000_000;
    const full = getCachedSnapshotBodyWithEtag('full', t0);
    const shell = getCachedSnapshotBodyWithEtag('shell', t0 + 1);
    expect(getCachedSnapshotBodyWithEtag('full', t0 + 2)).toBe(full);
    expect(full.etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(shell.etag).not.toBe(full.etag);
    expect(getCachedSnapshotBody('full', t0 + 3)).toBe(full.body);
  });

  it('TTL is not shorter than the panel poll interval', () => {
    expect(SNAPSHOT_CACHE_TTL_MS).toBeGreaterThanOrEqual(5000);
  });

  it('serves both views from one collection and serializes each once', () => {
    const t0 = 3_000_000;
    const full = getCachedSnapshot(t0);
    const shell = getCachedShellSnapshot(t0 + 10);
    expect(shell.generatedAt).toBe(full.generatedAt);
    const body = getCachedSnapshotBody('shell', t0 + 20);
    expect(getCachedSnapshotBody('shell', t0 + 30)).toBe(body);
    expect(JSON.parse(body)).toEqual(shell);
    expect(JSON.parse(getCachedSnapshotBody('full', t0 + 40))).toEqual(full);
  });
});

describe('collectRuntimeBoardSnapshotV2 — error handling', () => {
  it('records readErrors when the inbound DB cannot be opened (real corruption)', () => {
    const session: Session = {
      id: 'sess-corrupt',
      agent_group_id: 'ag-x',
      messaging_group_id: 'mg-x',
      thread_id: null,
      status: 'active',
      container_status: 'running',
      last_active: '2026-05-16T00:00:00.000Z',
      created_at: '2026-05-16T00:00:00.000Z',
    };
    const paths = makeSessionPaths(session);
    fs.writeFileSync(paths.inbound, 'this is not a sqlite database file');
    initOutboundEmpty(paths.outbound);

    const snapshot = collectRuntimeBoardSnapshotV2({
      now: new Date('2026-05-16T12:00:00.000Z'),
      sessions: [session],
      agentGroups: [],
      loadEvents: () => [],
      inboundPathFor: () => paths.inbound,
      outboundPathFor: () => paths.outbound,
      heartbeatPathFor: () => paths.heartbeat,
    });

    expect(snapshot.entities.tasks).toEqual([]);
    expect(snapshot.readErrors.some((e) => e.sessionId === 'sess-corrupt' && e.source === 'inbound')).toBe(true);
  });

  it('legitimate missing inbound.db (ENOENT) does NOT add a readError', () => {
    const session: Session = {
      id: 'sess-fresh',
      agent_group_id: 'ag-y',
      messaging_group_id: 'mg-y',
      thread_id: null,
      status: 'active',
      container_status: 'running',
      last_active: '2026-05-16T00:00:00.000Z',
      created_at: '2026-05-16T00:00:00.000Z',
    };
    const paths = makeSessionPaths(session);

    const snapshot = collectRuntimeBoardSnapshotV2({
      now: new Date('2026-05-16T12:00:00.000Z'),
      sessions: [session],
      agentGroups: [],
      loadEvents: () => [],
      inboundPathFor: () => paths.inbound,
      outboundPathFor: () => paths.outbound,
      heartbeatPathFor: () => paths.heartbeat,
    });

    expect(snapshot.readErrors).toEqual([]);
  });
});

describe('collectRuntimeBoardSnapshotV2 — delivery health signal', () => {
  function baseSession(id: string): Session {
    return {
      id,
      agent_group_id: 'ag-delivery',
      messaging_group_id: 'mg-delivery',
      thread_id: null,
      status: 'active',
      container_status: 'running',
      last_active: '2026-07-26T00:00:00.000Z',
      created_at: '2026-07-26T00:00:00.000Z',
    };
  }

  function insertDeliveredRow(
    inboundPath: string,
    row: {
      messageOutId: string;
      status: string;
      deliveredAt: string;
      lastAttemptAt?: string | null;
      lastError?: string | null;
    },
  ): void {
    const db = new Database(inboundPath);
    try {
      migrateDeliveredTable(db);
      db.prepare(
        `INSERT INTO delivered (message_out_id, status, delivered_at, attempts, next_attempt_at, last_attempt_at, last_error)
         VALUES (?, ?, ?, 0, NULL, ?, ?)`,
      ).run(row.messageOutId, row.status, row.deliveredAt, row.lastAttemptAt ?? null, row.lastError ?? null);
    } finally {
      db.close();
    }
  }

  it('does not count an operator-cancelled delivery as a failure', () => {
    const session = baseSession('sess-op-cancel');
    const paths = makeSessionPaths(session);
    initInboundWithTasks(paths.inbound, []);
    initOutboundEmpty(paths.outbound);
    insertDeliveredRow(paths.inbound, {
      messageOutId: 'm-op-cancel',
      status: 'cancelled',
      deliveredAt: '2026-07-26T11:00:00Z'.slice(0, 19).replace('T', ' '),
      lastError: 'operator cancelled (runtime board)',
    });

    const snapshot = collectRuntimeBoardSnapshotV2({
      now: new Date('2026-07-26T12:00:00.000Z'),
      sessions: [session],
      agentGroups: [],
      loadEvents: () => [],
      inboundPathFor: () => paths.inbound,
      outboundPathFor: () => paths.outbound,
      heartbeatPathFor: () => paths.heartbeat,
    });

    const view = snapshot.entities.sessions[0];
    expect(view.health.failed).toBe(0);
    expect(view.lastError).toBeNull();
    expect(view.healthStatus).not.toBe('error');
  });

  it('still counts a genuine unrecoverable delivery cancel as a failure', () => {
    const session = baseSession('sess-permanent-cancel');
    const paths = makeSessionPaths(session);
    initInboundWithTasks(paths.inbound, []);
    initOutboundEmpty(paths.outbound);
    insertDeliveredRow(paths.inbound, {
      messageOutId: 'm-permanent',
      status: 'cancelled',
      deliveredAt: '2026-07-26 11:00:00',
      lastError: 'permanent: channel unreachable',
    });

    const snapshot = collectRuntimeBoardSnapshotV2({
      now: new Date('2026-07-26T12:00:00.000Z'),
      sessions: [session],
      agentGroups: [],
      loadEvents: () => [],
      inboundPathFor: () => paths.inbound,
      outboundPathFor: () => paths.outbound,
      heartbeatPathFor: () => paths.heartbeat,
    });

    const view = snapshot.entities.sessions[0];
    expect(view.health.failed).toBe(1);
    expect(view.lastError).toBe('permanent: channel unreachable');
    expect(view.healthStatus).toBe('error');
  });

  it.each([
    'chronicle-malformed: invalid JSON payload',
    'chronicle-apply-failed: SQLITE_CONSTRAINT',
    'record-usage-malformed: missing sessionId',
  ])(
    'still counts a chronicle-dispatcher terminal cancel as a failure, not just delivery.ts prefixes: %s',
    (lastError) => {
      const session = baseSession('sess-chronicle-cancel');
      const paths = makeSessionPaths(session);
      initInboundWithTasks(paths.inbound, []);
      initOutboundEmpty(paths.outbound);
      insertDeliveredRow(paths.inbound, {
        messageOutId: 'm-chronicle-cancel',
        status: 'cancelled',
        deliveredAt: '2026-07-26 11:00:00',
        lastError,
      });

      const snapshot = collectRuntimeBoardSnapshotV2({
        now: new Date('2026-07-26T12:00:00.000Z'),
        sessions: [session],
        agentGroups: [],
        loadEvents: () => [],
        inboundPathFor: () => paths.inbound,
        outboundPathFor: () => paths.outbound,
        heartbeatPathFor: () => paths.heartbeat,
      });

      const view = snapshot.entities.sessions[0];
      expect(view.health.failed).toBe(1);
      expect(view.lastError).toBe(lastError);
      expect(view.healthStatus).toBe('error');
    },
  );

  it("counts a failure whose timestamp shares the cutoff's UTC date instead of dropping it", () => {
    const session = baseSession('sess-same-date');
    const paths = makeSessionPaths(session);
    initInboundWithTasks(paths.inbound, []);
    initOutboundEmpty(paths.outbound);
    insertDeliveredRow(paths.inbound, {
      messageOutId: 'm-same-date',
      status: 'failed',
      deliveredAt: '2026-07-25 20:00:00',
      lastError: 'send failed',
    });

    const snapshot = collectRuntimeBoardSnapshotV2({
      now: new Date('2026-07-26T12:00:00.000Z'),
      sessions: [session],
      agentGroups: [],
      loadEvents: () => [],
      inboundPathFor: () => paths.inbound,
      outboundPathFor: () => paths.outbound,
      heartbeatPathFor: () => paths.heartbeat,
    });

    const view = snapshot.entities.sessions[0];
    expect(view.health.failed).toBe(1);
    expect(view.lastError).toBe('send failed');
  });
});

describe('collectRuntimeBoardSnapshotV2 — incarnation-validated heartbeat', () => {
  function baseSession(id: string): Session {
    return {
      id,
      agent_group_id: 'ag-heartbeat',
      messaging_group_id: 'mg-heartbeat',
      thread_id: null,
      status: 'active',
      container_status: 'running',
      last_active: '2026-07-26T00:00:00.000Z',
      created_at: '2026-07-26T00:00:00.000Z',
    };
  }

  function writeHeartbeatFile(
    filePath: string,
    sidecar: { incarnation_id: string; started_at: string; last_seen_at: string },
  ): void {
    fs.writeFileSync(filePath, JSON.stringify(sidecar));
    const mtime = new Date(sidecar.last_seen_at);
    fs.utimesSync(filePath, mtime, mtime);
  }

  it('does not report a killed container as "running" just because its stale .heartbeat file has a fresh mtime', () => {
    const session = baseSession('sess-dead-incarnation');
    const paths = makeSessionPaths(session);
    initInboundWithTasks(paths.inbound, []);
    initOutboundEmpty(paths.outbound);
    writeHeartbeatFile(paths.heartbeat, {
      incarnation_id: 'dead-incarnation',
      started_at: '2026-07-26T11:59:00.000Z',
      last_seen_at: '2026-07-26T11:59:30.000Z',
    });

    const snapshot = collectRuntimeBoardSnapshotV2({
      now: new Date('2026-07-26T12:00:00.000Z'),
      sessions: [session],
      agentGroups: [],
      loadEvents: () => [],
      inboundPathFor: () => paths.inbound,
      outboundPathFor: () => paths.outbound,
      heartbeatPathFor: () => paths.heartbeat,
      getIncarnationIdFor: () => null,
    });

    const view = snapshot.entities.sessions[0];
    expect(view.heartbeat.stale).toBe(true);
    expect(view.healthStatus).not.toBe('running');
  });

  it('reports "running" only when the heartbeat is valid for the CURRENT container incarnation', () => {
    const session = baseSession('sess-live-incarnation');
    const paths = makeSessionPaths(session);
    initInboundWithTasks(paths.inbound, []);
    initOutboundEmpty(paths.outbound);
    writeHeartbeatFile(paths.heartbeat, {
      incarnation_id: 'current-incarnation',
      started_at: '2026-07-26T11:59:00.000Z',
      last_seen_at: '2026-07-26T11:59:30.000Z',
    });

    const snapshot = collectRuntimeBoardSnapshotV2({
      now: new Date('2026-07-26T12:00:00.000Z'),
      sessions: [session],
      agentGroups: [],
      loadEvents: () => [],
      inboundPathFor: () => paths.inbound,
      outboundPathFor: () => paths.outbound,
      heartbeatPathFor: () => paths.heartbeat,
      getIncarnationIdFor: () => 'current-incarnation',
    });

    const view = snapshot.entities.sessions[0];
    expect(view.heartbeat.stale).toBe(false);
    expect(view.healthStatus).toBe('running');
  });
});

function eventFixture(id: string, overrides: Partial<EventView> = {}): EventView {
  return {
    id,
    kind: 'observability.event-write-failed',
    severity: 'warn',
    occurredAt: '2026-05-16T12:00:00.000Z',
    agentGroupId: null,
    sessionId: null,
    taskId: null,
    causationId: null,
    summary: `fixture ${id}`,
    detail: { kind: 'observability.event-write-failed', originalKind: 'test', error: 'fixture' },
    ...overrides,
  };
}

describe('shell snapshot', () => {
  it('drops tasks, events and edges and keeps each task as its display label', () => {
    const session: Session = {
      id: 'sess-shell-0000000000000001',
      agent_group_id: 'ag-shell',
      messaging_group_id: 'mg-shell',
      thread_id: null,
      status: 'active',
      container_status: 'running',
      last_active: '2026-05-16T00:00:00.000Z',
      created_at: '2026-05-16T00:00:00.000Z',
    };
    const paths = makeSessionPaths(session);
    initInboundWithTasks(paths.inbound, [
      {
        id: 't-prompt',
        status: 'pending',
        content: JSON.stringify({
          prompt: '\n  Summarize the morning feed and flag anything urgent for the operator today  \nsecond line',
        }),
      },
      { id: 'task-without-any-prompt-0001', status: 'completed', content: JSON.stringify({ prompt: '' }) },
    ]);
    initOutboundEmpty(paths.outbound);
    const full = collectRuntimeBoardSnapshotV2({
      now: new Date('2026-05-16T12:00:00.000Z'),
      sessions: [session],
      agentGroups: [
        {
          id: 'ag-shell',
          name: 'Shell',
          folder: 'shell',
          created_at: '2026-05-01T00:00:00.000Z',
        },
      ],
      loadEvents: () => [eventFixture('e1', { severity: 'warn' })],
      inboundPathFor: () => paths.inbound,
      outboundPathFor: () => paths.outbound,
      heartbeatPathFor: () => paths.heartbeat,
    });
    const shell = toShellSnapshot(full);
    expect(shell).not.toHaveProperty('events');
    expect(shell).not.toHaveProperty('edges');
    expect(shell.entities).not.toHaveProperty('tasks');
    expect(shell.view).toBe('shell');
    expect(shell.entities.sessions).toBe(full.entities.sessions);
    expect(shell.summary).toBe(full.summary);
    const label = shell.taskLabels['t-prompt'];
    expect(label.startsWith('Summarize the morning feed')).toBe(true);
    expect(label.endsWith('…')).toBe(true);
    expect(label.length).toBeLessThanOrEqual(49);
    expect(shell.taskLabels['task-without-any-prompt-0001']).toBe('Shell');
    expect(shell.taskRefs['t-prompt']).toMatchObject({
      sessionId: session.id,
      agentGroupId: 'ag-shell',
      labelSource: 'prompt',
    });
    expect(shell.taskRefs['task-without-any-prompt-0001']).toMatchObject({
      agentGroupId: 'ag-shell',
      status: 'completed',
      labelSource: 'agent',
    });
  });
});

describe('collectRuntimeBoardSnapshotV2 — per-session read reuse', () => {
  function reuseSession(id: string): Session {
    return {
      id,
      agent_group_id: 'ag-reuse',
      messaging_group_id: 'mg-reuse',
      thread_id: null,
      status: 'active',
      container_status: 'running',
      last_active: '2026-07-26T00:00:00.000Z',
      created_at: '2026-07-26T00:00:00.000Z',
    };
  }

  function ageFiles(...files: string[]): void {
    const at = new Date(Date.now() - 60_000);
    for (const file of files) fs.utimesSync(file, at, at);
  }

  function collectAt(session: Session, paths: ReturnType<typeof makeSessionPaths>, iso: string) {
    return collectRuntimeBoardSnapshotV2({
      now: new Date(iso),
      sessions: [session],
      agentGroups: [],
      loadEvents: () => [],
      inboundPathFor: () => paths.inbound,
      outboundPathFor: () => paths.outbound,
      heartbeatPathFor: () => paths.heartbeat,
    });
  }

  const canRevokeRead = typeof process.getuid !== 'function' || process.getuid() !== 0;

  it.skipIf(!canRevokeRead)('does not reopen unchanged databases, and rereads once a pending message falls due', () => {
    const session = reuseSession('sess-reuse-due');
    const paths = makeSessionPaths(session);
    initInboundWithTasks(paths.inbound, [
      { id: 't-later', status: 'pending', process_after: '2026-07-26T12:10:00.000Z' },
    ]);
    initOutboundEmpty(paths.outbound);
    ageFiles(paths.inbound, paths.outbound);

    const first = collectAt(session, paths, '2026-07-26T12:00:00.000Z').entities.sessions[0];
    expect(first.health).toMatchObject({ pendingDue: 0, pendingFuture: 1 });

    fs.chmodSync(paths.inbound, 0o000);
    fs.chmodSync(paths.outbound, 0o000);
    try {
      const reused = collectAt(session, paths, '2026-07-26T12:09:59.000Z');
      expect(reused.readErrors).toEqual([]);
      expect(reused.entities.sessions[0].health).toMatchObject({ pendingDue: 0, pendingFuture: 1 });

      const due = collectAt(session, paths, '2026-07-26T12:10:01.000Z');
      expect(due.entities.sessions[0].health).toMatchObject({ pendingDue: 0, pendingFuture: 0 });
    } finally {
      fs.chmodSync(paths.inbound, 0o600);
      fs.chmodSync(paths.outbound, 0o600);
    }
    const reread = collectAt(session, paths, '2026-07-26T12:10:01.000Z').entities.sessions[0];
    expect(reread.health).toMatchObject({ pendingDue: 1, pendingFuture: 0 });
  });

  it('stops counting a reused failure once it leaves the 24-hour window', () => {
    const session = reuseSession('sess-reuse-window');
    const paths = makeSessionPaths(session);
    initInboundWithTasks(paths.inbound, []);
    initOutboundEmpty(paths.outbound);
    const db = new Database(paths.inbound);
    migrateDeliveredTable(db);
    db.prepare(
      `INSERT INTO delivered (message_out_id, status, delivered_at, attempts, next_attempt_at, last_attempt_at, last_error)
       VALUES ('m-failed', 'failed', '2026-07-25 12:30:00', 0, NULL, NULL, 'permanent: unreachable')`,
    ).run();
    db.close();
    ageFiles(paths.inbound, paths.outbound);

    expect(collectAt(session, paths, '2026-07-26T12:00:00.000Z').entities.sessions[0].health.failed).toBe(1);
    expect(collectAt(session, paths, '2026-07-26T12:29:00.000Z').entities.sessions[0].health.failed).toBe(1);
    const after = collectAt(session, paths, '2026-07-26T12:31:00.000Z').entities.sessions[0];
    expect(after.health.failed).toBe(0);
    expect(after.lastError).toBeNull();
  });

  it('shows a write made after the previous collection', () => {
    const session = reuseSession('sess-reuse-write');
    const paths = makeSessionPaths(session);
    initInboundWithTasks(paths.inbound, [{ id: 't-one', status: 'completed' }]);
    initOutboundEmpty(paths.outbound);
    ageFiles(paths.inbound, paths.outbound);
    expect(collectAt(session, paths, '2026-07-26T12:00:00.000Z').entities.tasks).toHaveLength(1);

    const db = new Database(paths.inbound);
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, process_after, recurrence, series_id, tries, trigger, content)
       VALUES ('t-two', NULL, 'task', '2026-07-26T12:00:30.000Z', 'pending', NULL, NULL, NULL, 0, 1, '{}')`,
    ).run();
    db.close();
    expect(collectAt(session, paths, '2026-07-26T12:01:00.000Z').entities.tasks).toHaveLength(2);
  });
});
