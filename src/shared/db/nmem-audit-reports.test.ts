import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from './connection.js';
import {
  getNmemAuditReportByTaskId,
  getNmemAuditReportSummariesByTaskIds,
  getNmemAuditReportsByTaskIds,
  insertNmemAuditReport,
  listNmemAuditReports,
} from './nmem-audit-reports.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

function report(outcome: 'clean' | 'findings' | 'insufficient_evidence' = 'clean') {
  return {
    schema_version: 1,
    outcome,
    severity: outcome === 'findings' ? 'high' : 'none',
    title: 'Sigma 旧路线状态核查',
    scope: 'filtered ANN',
    trigger: '旧候选路线可能压过较新决定',
    executive_conclusion: outcome === 'findings' ? '发现旧路线仍被召回为主线。' : '本次范围内未发现可证实错乱。',
    current_state: '只推进静态 path-cell/shell kNN 比较。',
    trace: [
      {
        index: 1,
        phase: 'memory_inspection',
        tool: 'memory_search',
        query: 'Sigma typed-K',
        source_refs: [{ type: 'memory', id: 'mem-old' }],
      },
      {
        index: 2,
        phase: 'source_reconstruction',
        tool: 'thread_fetch_messages',
        query: 'thread-new',
        source_refs: [{ type: 'thread', id: 'thread-new' }],
      },
      {
        index: 3,
        phase: 'counterevidence_search',
        tool: 'thread_search',
        query: 'Sigma 否决 不要复活',
        source_refs: [{ type: 'thread', id: 'thread-new' }],
      },
    ],
    material:
      outcome === 'findings'
        ? [
            {
              source_type: 'memory',
              source_ref: 'mem-old',
              captured_at: '2026-07-15T01:00:00Z',
              source_hash: 'hash-1',
              excerpt: 'typed-K 是核心新意',
            },
            {
              source_type: 'thread',
              source_ref: 'thread-new',
              captured_at: '2026-07-15T01:01:00Z',
              source_hash: 'hash-2',
              excerpt: 'query-visible overlay 被否决，不要复活',
            },
          ]
        : [],
    findings:
      outcome === 'findings'
        ? [
            {
              title: '状态倒置',
              current_state: 'rejected',
              finding: '旧假设仍被当作现行路线',
              evidence_refs: ['mem-old', 'thread-new'],
            },
          ]
        : [],
    counterevidence: {
      searched: ['更晚 Thread', '否决/不要复活'],
      result: '没有重新启用证据',
      missing_evidence: outcome === 'insufficient_evidence' ? ['原始实验记录'] : [],
    },
    rationale: '依据完整记忆、来源 Thread 和更晚否决结论形成公开判断。',
  };
}

beforeEach(() => {
  initMigratedTestDb();
});
afterEach(() => closeDb());

describe('nMem audit reports', () => {
  it('migrates, persists, lists and reads a structured report', () => {
    const inserted = insertNmemAuditReport({
      sourceTaskId: 'task-1',
      sourceSeriesId: 'series-1',
      sourceSessionId: 'session-1',
      report: report('findings'),
    });
    expect(inserted.replayed).toBe(false);
    expect(inserted.report.report.trace).toHaveLength(3);
    expect(getNmemAuditReportByTaskId('task-1')?.outcome).toBe('findings');
    expect(listNmemAuditReports()).toHaveLength(1);
    const indexes = getDb().prepare("PRAGMA index_list('nmem_audit_reports')").all() as Array<{ name: string }>;
    expect(indexes.map((index) => index.name)).toEqual(
      expect.arrayContaining([
        'idx_nmem_audit_reports_completed',
        'idx_nmem_audit_reports_outcome',
        'idx_nmem_audit_reports_session',
      ]),
    );
  });

  it('is idempotent for the same task/report and rejects a changed replay', () => {
    insertNmemAuditReport({ sourceTaskId: 'task-1', sourceSessionId: 'session-1', report: report() });
    expect(
      insertNmemAuditReport({ sourceTaskId: 'task-1', sourceSessionId: 'session-1', report: report() }).replayed,
    ).toBe(true);
    expect(() =>
      insertNmemAuditReport({
        sourceTaskId: 'task-1',
        sourceSessionId: 'session-1',
        report: { ...report(), rationale: 'changed' },
      }),
    ).toThrow('different audit report');
  });

  it('rejects an unparseable completed_at instead of silently storing it', () => {
    expect(() =>
      insertNmemAuditReport({
        sourceTaskId: 'task-3',
        sourceSessionId: 'session-1',
        report: { ...report(), completed_at: 'just now' },
      }),
    ).toThrow('completed_at must be a valid timestamp');
  });

  it('normalizes a SQLite-naive completed_at to ISO so lexical range queries stay exact', () => {
    const inserted = insertNmemAuditReport({
      sourceTaskId: 'task-4',
      sourceSessionId: 'session-1',
      report: { ...report(), completed_at: '2026-07-26 12:00:00' },
    });
    expect(inserted.report.completedAt).toBe('2026-07-26T12:00:00.000Z');
  });

  it('breaks completed_at ties by created_at instead of leaving order to SQLite', () => {
    const tiedCompletedAt = '2026-07-20T00:00:00.000Z';
    for (const taskId of ['task-a', 'task-b', 'task-c']) {
      insertNmemAuditReport({
        sourceTaskId: taskId,
        sourceSessionId: 'session-1',
        report: { ...report(), completed_at: tiedCompletedAt },
      });
    }
    const createdAt: Record<string, string> = {
      'task-a': '2026-01-02T00:00:00.000Z',
      'task-b': '2026-01-03T00:00:00.000Z',
      'task-c': '2026-01-01T00:00:00.000Z',
    };
    for (const [taskId, ts] of Object.entries(createdAt)) {
      getDb().prepare('UPDATE nmem_audit_reports SET created_at = ? WHERE source_task_id = ?').run(ts, taskId);
    }
    expect(listNmemAuditReports().map((r) => r.sourceTaskId)).toEqual(['task-b', 'task-a', 'task-c']);
  });

  it('rejects findings without frozen original-source evidence', () => {
    const invalid = {
      ...report('findings'),
      material: [],
      findings: [{ title: 'x', current_state: 'x', finding: 'x', evidence_refs: [] }],
    };
    expect(() =>
      insertNmemAuditReport({ sourceTaskId: 'task-2', sourceSessionId: 'session-1', report: invalid }),
    ).toThrow('at least two material');
  });
});

describe('audit report summaries (the board projection)', () => {
  beforeEach(() => {
    initMigratedTestDb();
  });

  afterEach(() => {
    closeDb();
  });

  it('returns exactly what the full view would have yielded for the fields the board reads', () => {
    insertNmemAuditReport({ sourceTaskId: 'task-clean', sourceSessionId: 'session-1', report: report('clean') });
    insertNmemAuditReport({
      sourceTaskId: 'task-findings',
      sourceSessionId: 'session-1',
      report: report('findings'),
    });

    const ids = ['task-clean', 'task-findings'];
    const full = getNmemAuditReportsByTaskIds(ids);
    const lean = getNmemAuditReportSummariesByTaskIds(ids);

    expect([...lean.keys()].sort()).toEqual(ids.slice().sort());
    for (const taskId of ids) {
      const view = full.get(taskId);
      const summary = lean.get(taskId);
      expect(summary).toBeDefined();
      expect(summary?.id).toBe(view?.id);
      expect(summary?.outcome).toBe(view?.outcome);
      expect(summary?.severity).toBe(view?.severity);
      expect(summary?.title).toBe(view?.title);
      expect(summary?.findingCount).toBe(view?.report.findings.length);
      expect(summary?.primaryFindingTitle ?? null).toBe(view?.report.findings[0]?.title ?? null);
    }
  });

  it('reports no findings rather than throwing when the payload has none', () => {
    insertNmemAuditReport({ sourceTaskId: 'task-clean', sourceSessionId: 'session-1', report: report('clean') });
    getDb().prepare(`UPDATE nmem_audit_reports SET report_json = '{}' WHERE source_task_id = ?`).run('task-clean');

    const summary = getNmemAuditReportSummariesByTaskIds(['task-clean']).get('task-clean');
    expect(summary?.findingCount).toBe(0);
    expect(summary?.primaryFindingTitle).toBeNull();
  });

  it('is empty for an empty id list and for unknown ids', () => {
    expect(getNmemAuditReportSummariesByTaskIds([]).size).toBe(0);
    expect(getNmemAuditReportSummariesByTaskIds(['nope']).size).toBe(0);
  });
});
