import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb } from '../../shared/db/index.js';
import { insertTask } from '../../core/scheduling/db.js';
import {
  prepareHermesDueTasks,
  pruneHermesTrail,
  settleHermesRuns,
  type PrepareHermesDueTasksInput,
  type ReviewTrailWriter,
} from './prewake.js';
import {
  getReviewRun,
  insertReviewRun,
  listReviewRuns,
  markReviewRunPrepareFailed,
  recordReviewRead,
  saveReviewJudgment,
} from './review-trail.js';
import { runBundlePath, sha256 } from './run-state.js';
import { writeSessionDigest } from './session-digest.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

let root: string;
let db: Database.Database;

const NOW = new Date('2026-05-09T10:00:00.000Z');

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'hermes-prewake-'));
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE messages_in (
      id TEXT PRIMARY KEY,
      seq INTEGER,
      timestamp TEXT,
      status TEXT DEFAULT 'pending',
      tries INTEGER DEFAULT 0,
      process_after TEXT,
      recurrence TEXT,
      kind TEXT,
      platform_id TEXT,
      channel_type TEXT,
      thread_id TEXT,
      content TEXT,
      series_id TEXT,
      trigger INTEGER DEFAULT 1
    );
  `);
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function seed(id = 'hermes-weekly-self-understanding', processAfter = '2026-05-09T09:00:00.000Z'): void {
  insertTask(db, {
    id,
    processAfter,
    recurrence: '0 10 * * 0',
    platformId: null,
    channelType: null,
    threadId: null,
    content: JSON.stringify({ prompt: 'seed', script: null }),
  });
  db.prepare('UPDATE messages_in SET series_id = ? WHERE id = ?').run('hermes-weekly-self-understanding', id);
}

function input(overrides: Partial<PrepareHermesDueTasksInput> = {}): PrepareHermesDueTasksInput {
  return {
    now: NOW,
    hermesGroupDir: path.join(root, 'group'),
    sessionDigestDir: path.join(root, 'state'),
    chronicleDbPath: path.join(root, 'missing.db'),
    userProfilePath: path.join(root, 'profile.md'),
    feedDbPath: path.join(root, 'feed.db'),
    timezone: 'Asia/Shanghai',
    ...overrides,
  };
}

function content(id = 'hermes-weekly-self-understanding') {
  const row = db.prepare('SELECT content FROM messages_in WHERE id = ?').get(id) as { content: string };
  return JSON.parse(row.content) as {
    prompt: string;
    suppress_result_delivery?: boolean;
    suppress_result_text?: boolean;
    hermes_prepared_message_id?: string;
    hermes_prepared_process_after?: string;
    hermes_run_dir: string;
    hermes_bundle_path: string;
    hermes_input_counts: Record<string, number>;
  };
}

describe('prepareHermesDueTasks', () => {
  it('keeps the bundle in Host state and leaves only an empty run directory in the group folder', () => {
    seed();
    const result = prepareHermesDueTasks(db, input());

    expect(result.prepared).toBe(1);
    const prepared = content();
    const runId = prepared.hermes_run_dir.split('/').pop()!;
    expect(runId).toBe('20260509-100000');
    expect(prepared.prompt).toContain(`Run directory: /workspace/agent/runs/${runId}`);
    expect(prepared.prompt).not.toContain(`Run directory: ${prepared.hermes_run_dir}`);
    expect(prepared.suppress_result_text).toBe(true);
    expect(prepared.suppress_result_delivery).toBeUndefined();
    expect(prepared.hermes_prepared_message_id).toBe('hermes-weekly-self-understanding');
    expect(prepared.hermes_prepared_process_after).toBe('2026-05-09T09:00:00.000Z');
    expect(fs.readdirSync(prepared.hermes_run_dir)).toEqual([]);
    expect(prepared.hermes_bundle_path).toBe(runBundlePath(path.join(root, 'state'), runId));
    expect(fs.existsSync(prepared.hermes_bundle_path)).toBe(true);
    expect(prepared.hermes_bundle_path.startsWith(path.join(root, 'group'))).toBe(false);
    expect(Object.keys(prepared.hermes_input_counts).sort()).toEqual([
      'chronicle_occurrences',
      'chronicle_statements',
      'feed_briefings',
      'review_items',
      'session_threads',
    ]);
  });

  it('tells Hermes to read through the review tools and submit a run record, without Talk or a bundle path', () => {
    seed();
    prepareHermesDueTasks(db, input());
    const prompt = content().prompt;

    expect(prompt).toContain('review_bundle_section');
    expect(prompt).toContain('review_thread_messages');
    expect(prompt).toContain('submit_review_run');
    expect(prompt).toContain('publish_review');
    expect(prompt).not.toMatch(/\bTalk\b/);
    expect(prompt).not.toContain('weekly-bundle.md');
    expect(prompt).not.toContain('run.json');
  });

  it('is idempotent for a still-pending prepared Hermes task', () => {
    seed();
    expect(prepareHermesDueTasks(db, input())).toEqual({ prepared: 1, failed: 0 });
    const first = content();
    expect(prepareHermesDueTasks(db, input())).toEqual({ prepared: 0, failed: 0 });
    expect(content()).toEqual(first);
  });

  it('does not treat recurrence-copied prepared content as a fresh prepared row', () => {
    seed('hermes-weekly-self-understanding-first');
    expect(prepareHermesDueTasks(db, input())).toEqual({ prepared: 1, failed: 0 });
    const firstRaw = (
      db.prepare('SELECT content FROM messages_in WHERE id = ?').get('hermes-weekly-self-understanding-first') as {
        content: string;
      }
    ).content;
    db.prepare(
      `INSERT INTO messages_in (
        id, seq, timestamp, status, tries, process_after, recurrence, kind,
        platform_id, channel_type, thread_id, content, series_id, trigger
      ) VALUES (?, 4, datetime('now'), 'pending', 0, ?, '0 10 * * 0', 'task', NULL, NULL, NULL, ?, ?, 1)`,
    ).run(
      'hermes-weekly-self-understanding-next',
      '2026-05-16T09:00:00.000Z',
      firstRaw,
      'hermes-weekly-self-understanding',
    );

    const result = prepareHermesDueTasks(db, input({ now: new Date('2026-05-16T10:00:00.000Z') }));

    expect(result).toEqual({ prepared: 1, failed: 0 });
    expect(content('hermes-weekly-self-understanding-next').hermes_run_dir).not.toBe(
      content('hermes-weekly-self-understanding-first').hermes_run_dir,
    );
  });

  it('can prepare a Hermes task before it becomes due when a lookahead is provided', () => {
    seed('hermes-weekly-self-understanding', '2026-05-09T10:00:30.000Z');
    const result = prepareHermesDueTasks(db, input({ prepareBefore: new Date('2026-05-09T10:01:00.000Z') }));
    expect(result).toEqual({ prepared: 1, failed: 0 });
  });

  it('marks the task failed when the run id collides before wake', () => {
    seed();
    fs.mkdirSync(path.join(root, 'group', 'runs', '20260509-100000'), { recursive: true });

    expect(prepareHermesDueTasks(db, input())).toEqual({ prepared: 0, failed: 1 });
    const row = db.prepare('SELECT status FROM messages_in WHERE id = ?').get('hermes-weekly-self-understanding') as {
      status: string;
    };
    expect(row.status).toBe('failed');
  });

  it('prepares distinct run artifacts for multiple due Hermes rows in one call', () => {
    seed('hermes-weekly-self-understanding');
    seed('hermes-weekly-self-understanding-next', '2026-05-09T09:05:00.000Z');

    expect(prepareHermesDueTasks(db, input())).toEqual({ prepared: 2, failed: 0 });
    const a = content('hermes-weekly-self-understanding');
    const b = content('hermes-weekly-self-understanding-next');
    expect(a.hermes_run_dir).not.toBe(b.hermes_run_dir);
    expect(a.hermes_bundle_path).not.toBe(b.hermes_bundle_path);
    expect(fs.existsSync(a.hermes_bundle_path)).toBe(true);
    expect(fs.existsSync(b.hermes_bundle_path)).toBe(true);
  });

  it('prewake prompt sets per-section curation_rules.md permissions', () => {
    seed();
    expect(prepareHermesDueTasks(db, input()).prepared).toBe(1);
    const prompt = content().prompt;
    expect(prompt).toContain('## 反馈自动追加: cannot edit directly');
    expect(prompt).toContain('## 手写规则: append-only via promote_auto_rule_to_manual');
    expect(prompt).not.toMatch(/cannot edit curation_rules\.md/i);
    expect(prompt).not.toContain('综合归档');
    expect(prompt).not.toMatch(/write_consolidated_section|propose_consolidated_rule|archive_auto_rule/);
  });
});

describe('the review trail written by the prewake', () => {
  const trail: ReviewTrailWriter = {
    insertRun: insertReviewRun,
    markPrepareFailed: (runId, taskId, reason) => markReviewRunPrepareFailed(runId, taskId, reason, NOW.toISOString()),
  };

  beforeEach(() => {
    initMigratedTestDb();
  });
  afterEach(() => {
    closeDb();
  });

  function writeDigest(): void {
    writeSessionDigest(path.join(root, 'state'), {
      generatedAt: NOW.toISOString(),
      windowStart: '2026-05-03T00:00:00.000Z',
      omittedThreads: 0,
      errors: [],
      threads: [
        {
          id: 'cc-1',
          title: 'Pinejay merge',
          source: 'claude-code',
          firstAt: '2026-05-07T02:00:00.000Z',
          lastAt: '2026-05-08T02:00:00.000Z',
          messageCount: 2,
          messages: [
            { index: 4, role: 'assistant', at: '2026-05-07T02:00:00.000Z', signals: ['blocked'], text: '被拦下' },
          ],
          lastReply: null,
        },
      ],
    });
  }

  it('records the input part with section counts, offered threads and content hashes', () => {
    writeDigest();
    seed();
    prepareHermesDueTasks(db, input({ trail, sessionId: 'sess-h' }));

    const run = getReviewRun('20260509-100000')!;
    expect(run).toMatchObject({
      status: 'running',
      sessionId: 'sess-h',
      taskId: 'hermes-weekly-self-understanding',
      dueAt: '2026-05-09T09:00:00.000Z',
      startedAt: NOW.toISOString(),
      settledAt: null,
    });
    const bundle = fs.readFileSync(content().hermes_bundle_path, 'utf8');
    expect(run.bundleSha256).toBe(sha256(bundle));
    expect(run.digestSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(run.input?.weekday).toBe('Saturday');
    expect(run.input?.windowStart).toBe('2026-05-03');
    expect(run.input?.counts.session_threads).toBe(1);
    expect(run.input?.threads).toEqual([
      {
        threadId: 'cc-1',
        source: 'claude-code',
        title: 'Pinejay merge',
        messages: 2,
        firstAt: '2026-05-07T02:00:00.000Z',
        lastAt: '2026-05-08T02:00:00.000Z',
      },
    ]);
    const names = run.input!.sections.map((s) => s.name);
    expect(names).toContain('Sessions (nMem, last 7 days)');
    expect(names).not.toContain('Talk');
    expect(names).not.toContain('Hermes Feedback');
    expect(run.input!.sections.find((s) => s.name === 'Chronicle')?.state).toBe('omission');
    expect(bundle).toContain('`cc-1` (claude-code)');
    expect(bundle).not.toContain('被拦下');
  });

  it('writes only the input part and the reason when preparation fails', () => {
    seed();
    fs.mkdirSync(path.join(root, 'group', 'runs', '20260509-100000'), { recursive: true });
    prepareHermesDueTasks(db, input({ trail, sessionId: 'sess-h' }));

    const run = getReviewRun('20260509-100000')!;
    expect(run.status).toBe('prepare_failed');
    expect(run.incompleteReason).toMatch(/EEXIST/);
    expect(run.input?.counts.session_threads).toBe(0);
    expect(run.judgment).toBeNull();
    expect(run.bundleSha256).toBeNull();
    expect(run.settledAt).toBe(NOW.toISOString());
  });

  it('marks a finished run without a run record incomplete, and leaves live and submitted runs as they are', () => {
    seed('task-a');
    seed('task-b', '2026-05-09T09:01:00.000Z');
    seed('task-c', '2026-05-09T09:02:00.000Z');
    prepareHermesDueTasks(db, input({ trail, sessionId: 'sess-h' }));
    const [c, b, a] = listReviewRuns('2026-01-01').map((r) => r.runId);
    recordReviewRead({
      runId: b,
      at: NOW.toISOString(),
      tool: 'review_bundle_section',
      params: { section: null, offset: 0 },
      target: null,
      threadId: null,
      rows: 3,
      truncated: false,
      error: null,
    });
    saveReviewJudgment(b, { candidates: [] }, '没有过门槛的发现', NOW.toISOString());
    db.prepare("UPDATE messages_in SET status = 'completed' WHERE id IN ('task-a', 'task-b')").run();

    expect(settleHermesRuns(db, 'sess-h', new Date('2026-05-09T10:05:00.000Z'))).toBe(2);
    expect(getReviewRun(a)).toMatchObject({ status: 'incomplete', settledAt: '2026-05-09T10:05:00.000Z' });
    expect(getReviewRun(a)!.incompleteReason).toContain('without submit_review_run');
    expect(getReviewRun(b)).toMatchObject({ status: 'submitted', settledAt: '2026-05-09T10:05:00.000Z' });
    expect(getReviewRun(c)).toMatchObject({ status: 'running', settledAt: null });
    expect(settleHermesRuns(db, 'sess-other', new Date('2026-05-09T10:06:00.000Z'))).toBe(0);
  });

  it('keeps runs, frozen digests and bundles for the retention period, then drops them', () => {
    writeDigest();
    seed();
    prepareHermesDueTasks(db, input({ trail, sessionId: 'sess-h' }));
    const state = path.join(root, 'state');
    expect(fs.readdirSync(path.join(state, 'runs')).sort()).toEqual([
      '20260509-100000.json',
      '20260509-100000.weekly-bundle.md',
    ]);

    pruneHermesTrail(state, new Date('2026-08-06T10:00:00.000Z'));
    expect(getReviewRun('20260509-100000')).not.toBeNull();
    pruneHermesTrail(state, new Date('2026-08-08T10:00:00.000Z'));
    expect(getReviewRun('20260509-100000')).toBeNull();
    expect(fs.readdirSync(path.join(state, 'runs'))).toEqual([]);
  });
});
