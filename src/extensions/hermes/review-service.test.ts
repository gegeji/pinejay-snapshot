import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getDb } from '../../shared/db/connection.js';
import { closeDb } from '../../shared/db/index.js';
import { createReviewServiceHandler, SECTION_LINE_LIMIT } from './review-service.js';
import { getReviewRun, insertReviewRun, listReviewReads, settleReviewRun } from './review-trail.js';
import { freezeSessionDigest, writeRunBundle } from './run-state.js';
import type { SessionDigest } from './session-digest.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const RUN_ID = '20261025-015931';
const NOW = new Date('2026-10-25T02:00:00.000Z');

const identities: Record<string, { agentGroupId: string; sessionId: string }> = {
  'bearer-hermes': { agentGroupId: 'hermes_agent', sessionId: 'sess-h' },
  'bearer-other-session': { agentGroupId: 'hermes_agent', sessionId: 'sess-x' },
  'bearer-soul': { agentGroupId: 'soul_agent', sessionId: 'sess-s' },
};

const DIGEST: SessionDigest = {
  generatedAt: '2026-10-25T01:00:00.000Z',
  windowStart: '2026-10-19T00:00:00.000Z',
  omittedThreads: 0,
  errors: [],
  threads: [
    {
      id: 'cc-41',
      title: 'Pinejay 部署与合入',
      source: 'claude-code',
      firstAt: '2026-10-23T02:00:00.000Z',
      lastAt: '2026-10-23T03:00:00.000Z',
      messageCount: 3,
      messages: [
        { index: 40, role: 'user', at: '2026-10-23T02:00:00.000Z', signals: [], text: '把 PR 合入' },
        {
          index: 41,
          role: 'assistant',
          at: '2026-10-23T02:01:00.000Z',
          signals: ['blocked'],
          text: '合入 PR 被自动分类器拦下了',
        },
        { index: 42, role: 'user', at: '2026-10-23T02:02:00.000Z', signals: [], text: '我再授权一次' },
      ],
      lastReply: '好的，已合入。',
    },
    {
      id: 'cx-17',
      title: '事项验收',
      source: 'codex',
      firstAt: '2026-10-24T02:00:00.000Z',
      lastAt: '2026-10-24T02:00:00.000Z',
      messageCount: 1,
      messages: [
        { index: 17, role: 'assistant', at: '2026-10-24T02:00:00.000Z', signals: ['blocked'], text: '部署命令被拒绝' },
      ],
      lastReply: null,
    },
  ],
};

const BUNDLE = [
  '# Hermes Weekly Bundle',
  '',
  'run_weekday: Sunday (Asia/Shanghai)',
  '',
  '## Counts',
  '',
  '- chronicle_statements: 0',
  '',
  '## Chronicle',
  '',
  '- Omission: chronicle.db missing',
  '',
  '## Feedback 表回顾 (过去 7 天)',
  '',
  ...Array.from({ length: SECTION_LINE_LIMIT + 5 }, (_, i) => `- row ${i + 1}`),
  '',
].join('\n');

let root: string;
let server: http.Server;
let base: string;

beforeEach(async () => {
  initMigratedTestDb();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-review-service-'));
  writeRunBundle(root, RUN_ID, BUNDLE);
  freezeSessionDigest(root, RUN_ID, DIGEST);
  insertReviewRun({
    runId: RUN_ID,
    sessionId: 'sess-h',
    taskId: 'task-1',
    dueAt: '2026-10-25T02:00:00.000Z',
    startedAt: '2026-10-25T01:59:31.000Z',
    status: 'running',
    input: null,
    bundleSha256: null,
    digestSha256: null,
    incompleteReason: null,
  });
  server = http.createServer(
    createReviewServiceHandler({
      resolveBearerIdentity: (b) => identities[b] ?? null,
      stateDir: root,
      now: () => NOW,
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

async function call(route: string, body: unknown, bearer: string | null = 'bearer-hermes') {
  const res = await fetch(`${base}/hermes-review/${route}`, {
    method: 'POST',
    headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('review read tools', () => {
  it('serves only Hermes, and only the session the run was prepared in', async () => {
    expect((await call('bundle-section', { run_id: RUN_ID }, null)).status).toBe(401);
    expect((await call('bundle-section', { run_id: RUN_ID }, 'bearer-soul')).status).toBe(403);
    expect((await call('bundle-section', { run_id: RUN_ID }, 'bearer-other-session')).status).toBe(403);
    expect(listReviewReads(RUN_ID)).toEqual([]);
  });

  it('logs each bundle read with its parameters, rows and truncation, without the text', async () => {
    const contents = await call('bundle-section', { run_id: RUN_ID });
    expect(contents.status).toBe(200);
    expect(contents.body.text).toContain('- Chronicle (1 lines)');

    const first = await call('bundle-section', { run_id: RUN_ID, section: 'Feedback 表回顾 (过去 7 天)' });
    expect(first.body).toMatchObject({ ok: true, rows: SECTION_LINE_LIMIT, truncated: true });
    expect(first.body.text).toContain(`call again with offset ${SECTION_LINE_LIMIT}`);
    const rest = await call('bundle-section', {
      run_id: RUN_ID,
      section: '## feedback 表回顾 (过去 7 天)',
      offset: SECTION_LINE_LIMIT,
    });
    expect(rest.body).toMatchObject({ rows: 5, truncated: false });
    const missing = await call('bundle-section', { run_id: RUN_ID, section: 'Talk' });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toContain('sections are: Counts | Chronicle');

    const reads = listReviewReads(RUN_ID);
    expect(reads.map((r) => [r.tool, r.params, r.target, r.rows, r.truncated, r.error !== null])).toEqual([
      ['review_bundle_section', { section: null, offset: 0 }, null, 3, false, false],
      [
        'review_bundle_section',
        { section: 'Feedback 表回顾 (过去 7 天)', offset: 0 },
        'Feedback 表回顾 (过去 7 天)',
        SECTION_LINE_LIMIT,
        true,
        false,
      ],
      [
        'review_bundle_section',
        { section: '## feedback 表回顾 (过去 7 天)', offset: SECTION_LINE_LIMIT },
        'Feedback 表回顾 (过去 7 天)',
        5,
        false,
        false,
      ],
      ['review_bundle_section', { section: 'Talk', offset: 0 }, 'Talk', 0, false, true],
    ]);
    expect(JSON.stringify(reads)).not.toContain('row 1');
  });

  it('returns frozen thread messages as citable lines and logs the thread', async () => {
    const res = await call('thread-messages', { run_id: RUN_ID, thread_id: 'cc-41', from_index: 41, to_index: 42 });
    expect(res.body).toMatchObject({ ok: true, rows: 2, truncated: false });
    expect(res.body.text).toContain('- [cc-41#41] 2026-10-23 assistant {blocked}: 合入 PR 被自动分类器拦下了');
    expect(res.body.text).not.toContain('#40]');
    expect(res.body.text).toContain('- stopped at: 好的，已合入。');

    const unknown = await call('thread-messages', { run_id: RUN_ID, thread_id: 'nope' });
    expect(unknown.status).toBe(400);
    const [read, failed] = listReviewReads(RUN_ID);
    expect(read).toMatchObject({
      tool: 'review_thread_messages',
      threadId: 'cc-41',
      target: 'claude-code · Pinejay 部署与合入',
      params: { thread_id: 'cc-41', from_index: 41, to_index: 42 },
      rows: 2,
      error: null,
    });
    expect(failed).toMatchObject({ threadId: 'nope', error: expect.stringContaining('no thread nope') });
  });

  it('refuses reads once the run is closed', async () => {
    settleReviewRun(RUN_ID, NOW.toISOString(), 'ended');
    expect((await call('bundle-section', { run_id: RUN_ID })).status).toBe(409);
  });
});

describe('submit_review_run', () => {
  const candidate = {
    category: 'antipattern',
    attribution: 'infrastructure',
    pattern_key: 'classifier-blocks-authorized-merge',
    title: '工作流事项反复被自动审批拦下',
    threads: ['cc-41', 'cx-17'],
    outcome: 'submitted',
  };

  it('refuses a candidate citing a thread that was not read, and names it', async () => {
    await call('thread-messages', { run_id: RUN_ID, thread_id: 'cc-41' });
    const res = await call('submit-run', { run_id: RUN_ID, candidates: [candidate], conclusion: '分类器反复拦下' });
    expect(res.status).toBe(400);
    expect(res.body.issues).toEqual(['candidate 1: cites threads not read with review_thread_messages: cx-17']);
    expect(getReviewRun(RUN_ID)).toMatchObject({ status: 'running', judgment: null });
  });

  it('does not count a failed read of a thread as reading it', async () => {
    await call('thread-messages', { run_id: RUN_ID, thread_id: 'cc-41' });
    await call('thread-messages', { run_id: RUN_ID, thread_id: 'cx-17', from_index: -1 });
    const res = await call('submit-run', { run_id: RUN_ID, candidates: [candidate], conclusion: '分类器反复拦下' });
    expect(res.status).toBe(400);
  });

  it('does not count a read that returned no messages as reading the thread', async () => {
    await call('thread-messages', { run_id: RUN_ID, thread_id: 'cc-41' });
    await call('thread-messages', { run_id: RUN_ID, thread_id: 'cx-17', from_index: 100000 });
    const res = await call('submit-run', { run_id: RUN_ID, candidates: [candidate], conclusion: '分类器反复拦下' });
    expect(res.status).toBe(400);
    expect(res.body.issues).toEqual(['candidate 1: cites threads not read with review_thread_messages: cx-17']);
  });

  it('stores the judgment once when every cited thread was read', async () => {
    await call('thread-messages', { run_id: RUN_ID, thread_id: 'cc-41' });
    await call('thread-messages', { run_id: RUN_ID, thread_id: 'cx-17' });
    const silent = {
      category: 'open_loop',
      pattern_key: 'leftover-acceptance-checkouts',
      title: '清理残留的验收检出',
      threads: ['cc-41'],
      outcome: 'already_in_ledger',
      reason: '台账里已推送过',
    };
    const res = await call('submit-run', {
      run_id: RUN_ID,
      candidates: [candidate, silent],
      conclusion: '工作流事项反复被自动审批拦下',
    });
    expect(res.body).toEqual({ ok: true, candidates: 2 });
    const run = getReviewRun(RUN_ID)!;
    expect(run.status).toBe('submitted');
    expect(run.conclusion).toBe('工作流事项反复被自动审批拦下');
    expect(run.judgment?.candidates.map((c) => [c.patternKey, c.outcome, c.attribution, c.reason])).toEqual([
      ['classifier-blocks-authorized-merge', 'submitted', 'infrastructure', null],
      ['leftover-acceptance-checkouts', 'already_in_ledger', null, '台账里已推送过'],
    ]);

    const again = await call('submit-run', { run_id: RUN_ID, candidates: [], conclusion: '再交一次' });
    expect(again.status).toBe(409);
  });

  it('shows a run whose stored judgment has another shape without the judgment', () => {
    getDb()
      .prepare(
        `UPDATE hermes_review_runs SET judgment_json = '{"candidates":"none"}', input_json = '{"weekday":1}' WHERE run_id = ?`,
      )
      .run(RUN_ID);
    expect(getReviewRun(RUN_ID)).toMatchObject({ runId: RUN_ID, status: 'running', input: null, judgment: null });
  });

  it('checks the shape of the run record', async () => {
    const res = await call('submit-run', {
      run_id: RUN_ID,
      candidates: [
        { category: 'weekly_summary', pattern_key: 'x', title: '', outcome: 'maybe' },
        { ...candidate, threads: [], outcome: 'silent' },
      ],
      conclusion: '第一行\n第二行',
    });
    expect(res.status).toBe(400);
    expect(res.body.issues).toEqual([
      'conclusion must be one line of at most 200 characters',
      'candidate 1: unknown category weekly_summary',
      'candidate 2: a candidate not submitted needs a reason',
    ]);
  });
});
