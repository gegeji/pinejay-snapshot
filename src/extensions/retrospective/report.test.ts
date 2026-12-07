import fs from 'node:fs';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodePath = require('path') as typeof import('path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeOs = require('os') as typeof import('os');
  return nodePath.join(nodeOs.tmpdir(), `retrospective-report-${process.pid}`);
});

vi.mock('../../shared/config.js', async () => ({
  ...(await vi.importActual<typeof import('../../shared/config.js')>('../../shared/config.js')),
  DATA_DIR: TEST_DIR,
}));

import { closeDb, getDb } from '../../shared/db/index.js';
import { createReviewRun, getReviewRun, updateReviewRun, type ReviewRun } from '../../shared/db/review-runs.js';
import { getReviewSnapshotRetry } from '../../shared/db/review-snapshot-retries.js';
import { getDeliveryStates } from '../../shared/db/session-db.js';
import { getSession } from '../../shared/db/sessions.js';
import { inboundDbPath, outboundDbPath } from '../../core/session/session-manager.js';
import { handleRetrospectiveReport, retiredVerificationReportKind, retrospectiveReportKind } from './report.js';
import { readRunReportJson, settleAbandonedRuns } from './run-ledger.js';
import { acceptSuggestion, createSuggestion, listSuggestions } from './suggestions.js';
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

const GROUP = 'g-report';
const SESSION = 'sess-report';
const CONTEXT = { agentGroupId: GROUP, sessionId: SESSION };
const HOST = { kind: 'host', id: 'retrospective' } as const;

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();
  seedGroupAndSession(GROUP, SESSION);
  inbound(GROUP, SESSION, 2, '以后都用简体回答，谢谢');
  outbound(GROUP, SESSION, 3, '好的，以后用简体');
  inbound(GROUP, SESSION, 4, '另一个代理的交接', { channel: 'agent' });
  inbound(GROUP, SESSION, 6, '我叫示例巳，不是例丙乙');
});

afterEach(() => {
  closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

function newRun(overrides: { createdAt?: string; provider?: string | null } = {}): ReviewRun {
  return createReviewRun({
    agentGroupId: GROUP,
    sessionId: SESSION,
    source: 'sweep',
    snapshotSeq: 6,
    provider: overrides.provider === undefined ? 'codex' : overrides.provider,
    createdAt: overrides.createdAt,
  });
}

function suggestion(overrides: Record<string, unknown> = {}) {
  return {
    category: 'preference',
    body: '回答使用简体中文',
    scope: '本组所有回答',
    evidence: [{ messageSeq: 2, quote: '以后都用简体回答' }],
    supersedes: null,
    skill: null,
    ...overrides,
  };
}

function report(run: ReviewRun, overrides: Record<string, unknown> = {}) {
  return {
    id: `rr-${Math.random().toString(36).slice(2)}`,
    content: JSON.stringify({
      reviewRunId: run.id,
      ok: true,
      status: 'ok',
      verdict: 'suggest',
      reason: '用户明确说了偏好',
      diagnosis: [{ kind: 'tool', summary: '图片接口超时' }],
      suggestions: [suggestion()],
      provider: 'codex',
      usage: { tokensIn: 100, tokensOut: 20, modelId: 'gpt-x' },
      triggerSnapshotSeq: 6,
      analyzedThroughSeq: 6,
      ...overrides,
    }),
  };
}

function events(kind: string): Array<{ severity: string; detail: Record<string, unknown> }> {
  return (
    getDb()
      .prepare(`SELECT severity, detail_json FROM runtime_events WHERE kind = ? ORDER BY rowid`)
      .all(kind) as Array<{ severity: string; detail_json: string }>
  ).map((row) => ({ severity: row.severity, detail: JSON.parse(row.detail_json) }));
}

describe('a successful report', () => {
  it('stores the suggestions that pass admission and records why the rest were refused', () => {
    const existing = createSuggestion({
      agentGroupId: GROUP,
      runId: null,
      category: 'fact',
      body: '用户叫示例巳',
      actor: HOST,
    }).suggestion;
    acceptSuggestion({ id: existing.id, expectedVersion: 1, actor: HOST });
    const run = newRun();
    const row = report(run, {
      suggestions: [
        suggestion(),
        suggestion({ body: 'b', evidence: [{ messageSeq: 6, quote: '我叫王五' }] }),
        suggestion({ body: 'c', evidence: [{ messageSeq: 3, quote: '以后用简体' }] }),
        suggestion({ category: 'fact', body: 'd', evidence: [{ messageSeq: 4, quote: '交接' }] }),
        suggestion({ category: 'skill_archive', body: 'e', supersedes: 'old-skill', evidence: [] }),
      ],
    });

    const handling = handleRetrospectiveReport(row, CONTEXT);

    expect(handling.kind).toBe('settled');
    const stored = listSuggestions(GROUP, { statuses: ['suggested'] });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      category: 'preference',
      body: '回答使用简体中文',
      runId: run.id,
      evidence: [{ sessionId: SESSION, messageSeq: 2, quote: '以后都用简体回答' }],
    });
    expect(getReviewRun(run.id)).toMatchObject({
      status: 'settled',
      verdict: 'suggest',
      reportMessageId: row.id,
      requestedCount: 5,
      stagedCount: 1,
      rejectedCount: 4,
    });
    expect(readRunReportJson(run.id)).toEqual({
      diagnosis: [{ kind: 'tool', summary: '图片接口超时' }],
      verdict: 'suggest',
      created: [stored[0].id],
      duplicates: [],
      refused: [
        { index: 1, category: 'preference', reason: 'quote-not-found', detail: `${SESSION}#6` },
        { index: 2, category: 'preference', reason: 'preference-quote-not-from-user', detail: `${SESSION}#3` },
        { index: 3, category: 'fact', reason: 'message-not-found', detail: `${SESSION}#4` },
        { index: 4, category: 'skill_archive', reason: 'invalid-category', detail: 'skill_archive' },
      ],
      analyzedThroughSeq: 6,
    });
    expect(events('agent.review-fork-completed')).toEqual([
      {
        severity: 'info',
        detail: expect.objectContaining({
          reviewRunId: run.id,
          status: 'ok',
          verdict: 'suggest',
          suggestedCount: 5,
          createdCount: 1,
          duplicateCount: 0,
          refusedCount: 4,
          diagnosisCount: 1,
        }),
      },
    ]);
    expect(getSession(SESSION)?.review_analyzed_seq).toBe(6);
    expect(
      getDb().prepare(`SELECT kind, tokens_in FROM usage_turns WHERE usage_uuid = ?`).get(`review:${run.id}:analysis`),
    ).toEqual({ kind: 'review_fork', tokens_in: 100 });
  });

  it('counts a literal repeat of an existing entry instead of storing it again', () => {
    const first = newRun();
    handleRetrospectiveReport(report(first), CONTEXT);
    const second = createReviewRun({ agentGroupId: GROUP, sessionId: SESSION, source: 'manual', snapshotSeq: 6 });
    handleRetrospectiveReport(report(second), CONTEXT);

    const [entry] = listSuggestions(GROUP);
    expect(entry.repeatCount).toBe(1);
    expect(readRunReportJson(second.id)).toMatchObject({ created: [], duplicates: [entry.id] });
  });

  it('advances the analysed position only as far as the run read, never past its snapshot', () => {
    handleRetrospectiveReport(
      report(newRun(), { verdict: 'no_change', suggestions: [], analyzedThroughSeq: 3 }),
      CONTEXT,
    );
    expect(getSession(SESSION)?.review_analyzed_seq).toBe(3);

    handleRetrospectiveReport(
      report(newRun(), { verdict: 'no_change', suggestions: [], analyzedThroughSeq: 99 }),
      CONTEXT,
    );
    expect(getSession(SESSION)?.review_analyzed_seq).toBe(6);
  });

  it('leaves the analysed position alone when the report does not say how far it read', () => {
    handleRetrospectiveReport(
      report(newRun(), { verdict: 'no_change', suggestions: [], analyzedThroughSeq: undefined }),
      CONTEXT,
    );
    expect(getSession(SESSION)?.review_analyzed_seq ?? null).toBeNull();
  });

  it('is idempotent by report id and refuses a second report for a settled run', () => {
    const run = newRun();
    const row = report(run);
    expect(handleRetrospectiveReport(row, CONTEXT).kind).toBe('settled');
    expect(handleRetrospectiveReport(row, CONTEXT).kind).toBe('replayed');
    expect(handleRetrospectiveReport(report(run), CONTEXT).kind).toBe('conflict');

    expect(listSuggestions(GROUP)).toHaveLength(1);
    expect(events('agent.review-fork-completed')).toHaveLength(1);
    expect(getReviewRun(run.id)?.reportMessageId).toBe(row.id);
  });

  it('clears the snapshot retry state', () => {
    const run = newRun();
    handleRetrospectiveReport(report(run, { ok: false, status: 'failed', verdict: 'failed', error: 'x' }), CONTEXT);
    expect(getReviewSnapshotRetry(SESSION, 6)).not.toBeNull();
    handleRetrospectiveReport(report(newRun()), CONTEXT);
    expect(getReviewSnapshotRetry(SESSION, 6)).toBeNull();
  });
});

describe('a failed report', () => {
  it('records one failure event with the run provider when the report names none', () => {
    const run = newRun({ provider: 'claude' });
    handleRetrospectiveReport(
      report(run, {
        ok: false,
        status: 'timeout',
        verdict: 'failed',
        failureCode: 'timeout',
        error: 'retrospective timed out after 90s',
        provider: undefined,
        suggestions: [],
      }),
      CONTEXT,
    );
    expect(getReviewRun(run.id)).toMatchObject({ status: 'timeout', verdict: 'failed' });
    expect(events('agent.review-fork-failed')).toEqual([
      {
        severity: 'error',
        detail: expect.objectContaining({ reviewRunId: run.id, status: 'timeout', provider: 'claude' }),
      },
    ]);
    expect(getReviewSnapshotRetry(SESSION, 6)).toMatchObject({ lastErrorClass: 'timeout' });
    expect(getSession(SESSION)?.review_analyzed_seq ?? null).toBeNull();
  });

  it('raises an authentication failure to critical', () => {
    handleRetrospectiveReport(
      report(newRun(), {
        ok: false,
        status: 'failed',
        verdict: 'failed',
        failureCode: 'provider_error',
        providerClassification: 'auth',
        error: 'request rejected',
      }),
      CONTEXT,
    );
    const [event] = events('agent.review-fork-failed');
    expect(event.severity).toBe('critical');
    expect(event.detail).toMatchObject({ classification: 'auth' });
  });

  it('treats a success claim without suggestions as an invalid result', () => {
    const run = newRun();
    handleRetrospectiveReport(report(run, { suggestions: [] }), CONTEXT);
    expect(getReviewRun(run.id)).toMatchObject({
      status: 'failed',
      error: 'review-report did not satisfy the outcome contract',
    });
    expect(getReviewSnapshotRetry(SESSION, 6)).toMatchObject({ lastErrorClass: 'invalid_proposal' });
    expect(events('agent.review-fork-completed')).toEqual([]);
  });
});

describe('a late report', () => {
  const failure = { ok: false, status: 'failed', verdict: 'failed', error: 'provider exploded', suggestions: [] };

  it('only settles a run the abandonment sweep already closed and reported', () => {
    const run = newRun({ createdAt: '2026-09-30T00:00:00.000Z' });
    settleAbandonedRuns(new Date('2026-09-30T02:00:00.000Z'));
    expect(events('agent.review-fork-failed')).toHaveLength(1);

    const row = report(run, failure);
    expect(handleRetrospectiveReport(row, CONTEXT).kind).toBe('settled');
    expect(getReviewRun(run.id)).toMatchObject({ status: 'failed', reportMessageId: row.id });
    expect(events('agent.review-fork-failed')).toHaveLength(1);
  });

  it('still records the failure of a run marked failed for another reason', () => {
    const run = newRun();
    updateReviewRun(run.id, { status: 'failed', error: 'something else' });
    handleRetrospectiveReport(report(run, failure), CONTEXT);
    expect(events('agent.review-fork-failed')).toEqual([
      expect.objectContaining({ detail: expect.objectContaining({ reviewRunId: run.id }) }),
    ]);
  });

  it('stores the suggestions of a successful report after the run was closed', () => {
    const run = newRun({ createdAt: '2026-09-30T00:00:00.000Z' });
    settleAbandonedRuns(new Date('2026-09-30T02:00:00.000Z'));
    handleRetrospectiveReport(report(run), CONTEXT);
    expect(getReviewRun(run.id)).toMatchObject({ status: 'settled', verdict: 'suggest' });
    expect(listSuggestions(GROUP)).toHaveLength(1);
  });
});

describe('reports that do not belong here', () => {
  it('ignores a report without a known run and refuses one for another session', () => {
    expect(handleRetrospectiveReport({ id: 'x', content: '{"reviewRunId":"nope"}' }, CONTEXT).kind).toBe('untracked');
    expect(handleRetrospectiveReport({ id: 'y', content: 'not json' }, CONTEXT).kind).toBe('untracked');
    const run = newRun();
    expect(handleRetrospectiveReport(report(run), { agentGroupId: GROUP, sessionId: 'other' }).kind).toBe(
      'scope-mismatch',
    );
    expect(getReviewRun(run.id)?.status).toBe('dispatched');
  });
});

describe('the review-report outbound kind', () => {
  async function deliver(row: { id: string; content: string }, attempts = 0) {
    const scheduleRetry = vi.fn(async () => ({ attempts: attempts + 1, nextAttemptAt: 'later' }));
    const withInboundDb = async <T>(fn: (db: Database.Database) => T): Promise<T> => {
      const db = new Database(inboundDbPath(GROUP, SESSION));
      try {
        return fn(db);
      } finally {
        db.close();
      }
    };
    await retrospectiveReportKind().handle(
      { ...row, kind: 'review-report' },
      { ...CONTEXT, attempts, scheduleRetry },
      withInboundDb,
    );
    const db = new Database(inboundDbPath(GROUP, SESSION));
    try {
      return { state: getDeliveryStates(db).get(row.id), scheduleRetry };
    } finally {
      db.close();
    }
  }

  it('marks a settled report delivered and cancels a conflicting one', async () => {
    const run = newRun();
    expect((await deliver(report(run))).state).toMatchObject({ status: 'delivered' });
    expect((await deliver(report(run))).state).toMatchObject({ status: 'cancelled' });
  });

  it('settles a retired verification report as delivered without touching any run', async () => {
    const withInboundDb = async <T>(fn: (db: Database.Database) => T): Promise<T> => {
      const db = new Database(inboundDbPath(GROUP, SESSION));
      try {
        return fn(db);
      } finally {
        db.close();
      }
    };
    await retiredVerificationReportKind.handle(
      { id: 'verify-1', kind: 'review-verification-report', content: '{}' },
      { ...CONTEXT, attempts: 0, scheduleRetry: vi.fn() },
      withInboundDb,
    );
    const db = new Database(inboundDbPath(GROUP, SESSION));
    try {
      expect(getDeliveryStates(db).get('verify-1')).toMatchObject({ status: 'delivered' });
    } finally {
      db.close();
    }
  });

  it('retries a Host-side failure and gives up after the last attempt', async () => {
    const run = newRun();
    const row = report(run);
    const lookupFailure = retrospectiveReportKind({
      withLookup: () => {
        throw new Error('database is locked');
      },
    });
    const scheduleRetry = vi.fn(async () => ({ attempts: 1, nextAttemptAt: 'later' }));
    const noDb = async <T>(fn: (db: Database.Database) => T): Promise<T> => {
      const db = new Database(inboundDbPath(GROUP, SESSION));
      try {
        return fn(db);
      } finally {
        db.close();
      }
    };
    await lookupFailure.handle({ ...row, kind: 'review-report' }, { ...CONTEXT, attempts: 0, scheduleRetry }, noDb);
    expect(scheduleRetry).toHaveBeenCalledWith('database is locked');
    expect(getReviewRun(run.id)?.status).toBe('dispatched');

    await lookupFailure.handle({ ...row, kind: 'review-report' }, { ...CONTEXT, attempts: 4, scheduleRetry }, noDb);
    const db = new Database(inboundDbPath(GROUP, SESSION));
    expect(getDeliveryStates(db).get(row.id)).toMatchObject({ status: 'cancelled' });
    db.close();
  });
});
