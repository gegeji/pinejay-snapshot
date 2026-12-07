import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from '../../shared/db/index.js';
import { decideReviewItem, insertReviewItem } from './review-ledger.js';
import { migration125CreateHermesReviewTrail } from './migrations/125-hermes-review-trail.js';
import { createReviewRunsBoardRoute } from './review-runs-board.js';
import { insertReviewRun, recordReviewRead, saveReviewJudgment, settleReviewRun } from './review-trail.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const NOW = new Date('2026-10-25T03:00:00.000Z');
let server: http.Server;
let base: string;

function item(
  id: string,
  runId: string,
  status: 'reported' | 'rejected',
  createdAt: string,
  reason: string | null = null,
) {
  insertReviewItem({
    id,
    runId,
    sourceMessageId: `action-${runId}`,
    patternKey: `pattern-${id}`,
    kind: 'antipattern',
    attribution: 'infrastructure',
    title: `标题 ${id}`,
    body: '正文',
    suggestion: '建议',
    evidence: [
      {
        threadId: 'cc-41',
        index: 41,
        at: '2026-10-23T02:01:00.000Z',
        label: 'claude-code《Pinejay 部署与合入》',
        quote: '被拦下',
      },
    ],
    status,
    reason,
    regression: false,
    messageId: status === 'reported' ? `hermes-review:${id}` : null,
    createdAt,
  });
}

function run(runId: string, startedAt: string, status: 'running' | 'prepare_failed' = 'running') {
  insertReviewRun({
    runId,
    sessionId: 'sess-h',
    taskId: `task-${runId}`,
    dueAt: startedAt,
    startedAt,
    status,
    input: {
      weekday: 'Sunday',
      timezone: 'Asia/Shanghai',
      windowStart: '2026-10-19',
      windowEnd: '2026-10-25',
      counts: {
        chronicle_statements: 20,
        chronicle_occurrences: 14,
        feed_briefings: 6,
        session_threads: 95,
        review_items: 31,
      },
      gammaSources: 2,
      sections: [{ name: 'Chronicle', lines: 40, state: 'ok' }],
      threads: [
        {
          threadId: 'cc-41',
          source: 'claude-code',
          title: 'Pinejay 部署与合入',
          messages: 60,
          firstAt: '2026-10-23T02:00:00.000Z',
          lastAt: '2026-10-24T02:00:00.000Z',
        },
      ],
      digestMissing: null,
    },
    bundleSha256: '3f9a'.padEnd(64, '0'),
    digestSha256: null,
    incompleteReason: status === 'prepare_failed' ? 'session digest unreadable' : null,
  });
}

beforeEach(async () => {
  initMigratedTestDb();
  const route = createReviewRunsBoardRoute({ now: () => NOW });
  server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname;
    void route
      .handle(req.method ?? 'GET', pathname, req, res, {
        actorId: 't',
        recordAudit: () => undefined,
        listener: 'local',
        loopbackToken: null,
        websiteSession: null,
      })
      .then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end('{}');
        }
      });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/runtime-board/hermes/review-runs`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
});

async function get(path = '') {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

describe('review runs board route', () => {
  it('lists runs of the window with their counts and display status', async () => {
    run('20261025-015931', '2026-10-25T01:59:31.000Z');
    recordReviewRead({
      runId: '20261025-015931',
      at: '2026-10-25T02:00:41.000Z',
      tool: 'review_thread_messages',
      params: { thread_id: 'cc-41' },
      target: 'claude-code · Pinejay 部署与合入',
      threadId: 'cc-41',
      rows: 31,
      truncated: false,
      error: null,
    });
    saveReviewJudgment(
      '20261025-015931',
      {
        candidates: [
          {
            category: 'antipattern',
            attribution: 'infrastructure',
            patternKey: 'pattern-a',
            title: '标题 a',
            threads: ['cc-41'],
            outcome: 'submitted',
            reason: null,
          },
        ],
      },
      '工作流事项反复被自动审批拦下',
      '2026-10-25T02:03:48.000Z',
    );
    item('a', '20261025-015931', 'reported', '2026-10-25T02:04:02.000Z');
    item('b', '20261025-015931', 'rejected', '2026-10-25T02:04:02.000Z', 'attention needs 3 threads');
    decideReviewItem('a', 'useful', 'telegram:1', NOW);
    run('20261024-015931', '2026-10-24T01:59:31.000Z');
    settleReviewRun('20261024-015931', '2026-10-24T02:10:00.000Z', 'ended without submit_review_run');
    run('20261023-015931', '2026-10-23T01:59:31.000Z', 'prepare_failed');
    run('20260901-015931', '2026-09-01T01:59:31.000Z');

    const { status, body } = await get();
    expect(status).toBe(200);
    expect(body.summary).toEqual({ runs: 3, pushed: 1, answered: 1, incomplete: 2 });
    expect(body.runs.map((r: { runId: string; status: string }) => [r.runId, r.status])).toEqual([
      ['20261025-015931', 'pushed'],
      ['20261024-015931', 'incomplete'],
      ['20261023-015931', 'prepare_failed'],
    ]);
    expect(body.runs[0]).toMatchObject({
      sessionThreads: 95,
      threadsRead: 1,
      reads: 1,
      candidates: 1,
      submitted: 2,
      pushed: 1,
      answered: 1,
      rejected: 1,
      candidateOutcomes: { submitted: 1, insufficient_evidence: 0, already_in_ledger: 0, silent: 0 },
      conclusion: '工作流事项反复被自动审批拦下',
    });
    expect(body.runs[2]).toMatchObject({
      threadsRead: null,
      candidates: null,
      candidateOutcomes: null,
      incompleteReason: 'session digest unreadable',
    });
  });

  it('returns one run with its items, evidence sources, thresholds and reads', async () => {
    run('20261025-015931', '2026-10-25T01:59:31.000Z');
    recordReviewRead({
      runId: '20261025-015931',
      at: '2026-10-25T02:00:05.000Z',
      tool: 'review_bundle_section',
      params: { section: 'Chronicle', offset: 0 },
      target: 'Chronicle',
      threadId: null,
      rows: 40,
      truncated: true,
      error: null,
    });
    item('a', '20261025-015931', 'reported', '2026-10-25T02:04:02.000Z');

    const { body } = await get('/20261025-015931');
    expect(body.run).toMatchObject({
      runId: '20261025-015931',
      status: 'running',
      endedAt: '2026-10-25T02:04:02.000Z',
    });
    expect(body.items[0]).toMatchObject({
      id: 'a',
      threshold: { threads: 3, dates: 2 },
      evidence: [{ threadId: 'cc-41', index: 41, source: 'claude-code', title: 'Pinejay 部署与合入', quote: '被拦下' }],
    });
    expect(body.reads).toEqual([
      {
        at: '2026-10-25T02:00:05.000Z',
        tool: 'review_bundle_section',
        params: { section: 'Chronicle', offset: 0 },
        target: 'Chronicle',
        threadId: null,
        rows: 40,
        truncated: true,
        error: null,
      },
    ]);
    expect((await get('/20990101-000000')).status).toBe(404);
    expect((await get('/not-a-run')).status).toBe(404);
  });

  it('shows a run from before the trail with its ledger items and no reads', async () => {
    const db = getDb();
    db.exec('DROP TABLE hermes_review_reads; DROP TABLE hermes_review_runs; DROP INDEX idx_hermes_review_items_run;');
    item('old', '20261020-020000', 'reported', '2026-10-20T02:05:00.000Z');
    item('bad', 'not-a-run-id', 'rejected', '2026-10-20T02:05:00.000Z', 'run_id is missing or malformed');
    migration125CreateHermesReviewTrail.up(db);

    const { body } = await get('/20261020-020000');
    expect(body.run).toMatchObject({
      runId: '20261020-020000',
      startedAt: '2026-10-20T02:00:00.000Z',
      legacy: true,
      status: 'pushed',
      threadsRead: null,
      input: null,
      judgment: null,
    });
    expect(body.items.map((i: { id: string }) => i.id)).toEqual(['old']);
    expect(body.items[0].evidence[0]).toMatchObject({ source: 'claude-code', title: 'Pinejay 部署与合入' });
    expect(body.reads).toEqual([]);
    const list = await get();
    expect(list.body.runs.map((r: { runId: string }) => r.runId)).toEqual(['20261020-020000']);
  });
});
