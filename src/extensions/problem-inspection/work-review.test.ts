import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migration125CreateIssueInspections } from '../../shared/db/migrations/125-issue-inspections.js';
import { migration131AddIssueInspectionModel } from '../../shared/db/migrations/131-issue-inspection-model.js';
import { migration126CreateIssueInspectionCoverage } from '../../shared/db/migrations/126-issue-inspection-coverage.js';
import { migration129CreateWorkItemReviews } from '../../shared/db/migrations/129-work-item-reviews.js';
import type { HostExtensionAPI } from '../../shared/contracts/host-extension.js';
import type { NewWorkItem, WorkItem } from '../development/types.js';
import { WorkStore } from '../development/store.js';
import { InspectionRunner } from './inspection-runner.js';
import { INSPECTION_GROUP } from './inspection-source.js';
import type { InspectionBundle } from './inspection-bundle.js';
import {
  selectWorkReviewCandidate,
  workReviewLimit,
  WORK_REVIEW_DAILY_LIMIT,
  type WorkReviewBundle,
  type WorkReviewRun,
} from './work-review-store.js';

vi.mock('../../shared/groups-host/group-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/groups-host/group-config.js')>()),
  getGroupConfig: () => ({
    runtimeRoutes: {
      defaultRoute: 'primary',
      routes: { primary: { channel: 'codex-oauth', model: 'synthetic-inspection-model' } },
    },
  }),
}));
const state = vi.hoisted(() => ({ file: '' }));
const mocks = vi.hoisted(() => ({
  issue: vi.fn(),
  issues: vi.fn(() => ({ issues: [] as unknown[] })),
  bundle: vi.fn(),
}));
vi.mock('../../core/runtime-board/query-issues.js', () => ({
  queryRuntimeBoardIssue: mocks.issue,
  queryRuntimeBoardIssues: mocks.issues,
}));
vi.mock('./inspection-bundle.js', () => ({ buildInspectionBundle: mocks.bundle }));
vi.mock('../development/authority-https.js', () => ({ hostAccessToken: () => null }));
vi.mock('../development/store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../development/store.js')>();
  return {
    ...actual,
    workStorePath: () => state.file,
    openWorkStore: (_root: string, options: { readonly?: boolean }) =>
      new actual.WorkStore(state.file, { readonly: options.readonly }),
  };
});

const REVISION = 'a'.repeat(40);
const newItem = (id: string, kind: NewWorkItem['kind'] = 'bug'): NewWorkItem => ({
  id,
  title: `synthetic ${id}`,
  kind,
  module: 'synthetic module',
  purpose: 'p',
  impact: 'i',
  description: 'd',
  acceptance: ['a'],
});

let root: string;
let db: Database.Database;
const runners: InspectionRunner[] = [];
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'work-review-'));
  state.file = path.join(root, 'development.sqlite');
  fs.mkdirSync(path.join(root, 'source/src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'source/src/example.ts'), 'export const example = 1;\n');
  db = new Database(':memory:');
  migration125CreateIssueInspections.up(db);
  migration126CreateIssueInspectionCoverage.up(db);
  migration131AddIssueInspectionModel.up(db);
  migration129CreateWorkItemReviews.up(db);
  mocks.issues.mockReturnValue({ issues: [] });
});
afterEach(() => {
  for (const runner of runners.splice(0)) runner.stop();
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
  vi.clearAllMocks();
});

function seed(items: NewWorkItem[]): void {
  const store = new WorkStore(state.file);
  try {
    for (const item of items) store.create(item);
  } finally {
    store.close();
  }
}
function readItem(id: string): WorkItem {
  const store = new WorkStore(state.file, { readonly: true });
  try {
    return store.get(id).item;
  } finally {
    store.close();
  }
}
function runner(revision = REVISION, repository = root) {
  const api = {
    settings: { get: vi.fn(() => undefined) },
    agent: {
      runTask: vi.fn((_group: string, request: { id: string }) => ({
        sessionId: 'review-session',
        taskId: request.id,
        created: true,
      })),
      stopTask: vi.fn(),
    },
    board: { markDirty: vi.fn() },
    sessions: { query: { listTasks: vi.fn(() => [{ status: 'processing' }]) } },
  };
  const instance = new InspectionRunner(
    api as unknown as HostExtensionAPI,
    { revision, directory: path.join(root, 'source') },
    db,
    repository,
  );
  runners.push(instance);
  return { api, instance };
}
const reviewRuns = () => db.prepare('SELECT * FROM work_item_reviews ORDER BY started_at').all() as WorkReviewRun[];
const workReviewCalls = (api: ReturnType<typeof runner>['api']) =>
  api.agent.runTask.mock.calls.filter(([, request]) => request.id.startsWith('work-review:'));

describe('work item review candidates', () => {
  const synthetic = (id: string, extra: Partial<WorkItem>): WorkItem =>
    ({ id, kind: 'bug', status: 'proposed', createdAt: '2026-01-02T00:00:00Z', ...extra }) as WorkItem;
  it('takes open bugs and debt without a review, oldest first', () => {
    const items = [
      synthetic('NEW', { createdAt: '2026-01-05T00:00:00Z' }),
      synthetic('FEATURE', { kind: 'feature', createdAt: '2026-01-01T00:00:00Z' }),
      synthetic('DEBT', { kind: 'debt', createdAt: '2026-01-04T00:00:00Z' }),
      synthetic('REVIEWED', { createdAt: '2026-01-01T00:00:00Z', review: {} as WorkItem['review'] }),
      synthetic('DONE', { status: 'done', createdAt: '2026-01-01T00:00:00Z' }),
      synthetic('OLD', { createdAt: '2026-01-03T00:00:00Z' }),
    ];
    const now = new Date('2026-02-01T00:00:00Z');
    expect(selectWorkReviewCandidate(db, items, now)?.id).toBe('OLD');
    expect(
      selectWorkReviewCandidate(
        db,
        items.filter((item) => item.id !== 'OLD'),
        now,
      )?.id,
    ).toBe('DEBT');
    expect(
      selectWorkReviewCandidate(
        db,
        items.filter((item) => item.kind === 'feature'),
        now,
      ),
    ).toBeNull();
  });
  it('skips an item whose last run ended without a review until a day has passed', () => {
    const now = new Date('2026-02-01T12:00:00Z');
    db.prepare(
      "INSERT INTO work_item_reviews(id,item_id,started_at,task_finished_at,status,bundle_json) VALUES ('r','OLD',?,?,'failed','{}')",
    ).run(new Date(+now - 3600000).toISOString(), now.toISOString());
    const items = [synthetic('OLD', {}), synthetic('NEXT', { createdAt: '2026-01-04T00:00:00Z' })];
    expect(selectWorkReviewCandidate(db, items, now)?.id).toBe('NEXT');
    expect(selectWorkReviewCandidate(db, items, new Date(+now + 86400000))?.id).toBe('OLD');
  });
});

describe('work item review scheduling', () => {
  it('waits while a problem inspection is running and then reviews the oldest bug on the terra route', () => {
    seed([newItem('DEV-A', 'feature'), newItem('DEV-B'), newItem('DEV-C'), newItem('DEV-D', 'debt')]);
    const { api, instance } = runner();
    db.prepare(
      "INSERT INTO issue_inspections(id,issue_key,started_at,automatic,status,bundle_json) VALUES ('i','synthetic',?,1,'running','{}')",
    ).run(new Date().toISOString());
    const now = new Date();
    instance.maintain(now);
    expect(workReviewCalls(api)).toHaveLength(0);
    db.prepare("UPDATE issue_inspections SET status='completed',task_finished_at=? WHERE id='i'").run(
      now.toISOString(),
    );
    instance.maintain(new Date(+now + 61000));
    const calls = workReviewCalls(api);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe(INSPECTION_GROUP);
    expect(calls[0][1]).toMatchObject({
      suppressResultText: true,
      dedupe: 'task-id',
      pinRuntime: { runtimeRouteId: 'work-review' },
      session: { kind: 'isolated-run' },
    });
    const [run] = reviewRuns();
    expect(run).toMatchObject({ item_id: 'DEV-B', status: 'running', session_id: 'review-session' });
    const bundle = JSON.parse(run.bundle_json) as WorkReviewBundle;
    expect(bundle.revision).toBe(REVISION);
    expect(bundle.openItems.map((item) => item.id)).toEqual(['DEV-A', 'DEV-C', 'DEV-D']);
  });
  it('lets a firing problem start first and holds the review back while it runs', () => {
    seed([newItem('DEV-B')]);
    const { api, instance } = runner();
    const issue = {
      issueKey: 'synthetic-issue',
      peakSeverity: 'error',
      affectedAgentGroupIds: [],
      lastSeenAt: new Date().toISOString(),
      latestEventId: 'event',
      occurrenceCount: 1,
    };
    mocks.issues.mockReturnValue({ issues: [issue] });
    mocks.issue.mockReturnValue(issue);
    mocks.bundle.mockReturnValue({
      issue,
      basis: { latestEventId: 'event', occurrenceCount: 1, revision: REVISION },
    } as unknown as InspectionBundle);
    instance.maintain();
    expect(api.agent.runTask.mock.calls.map(([, request]) => request.id)).toEqual([
      expect.stringMatching(/^inspection:/),
    ]);
    expect(reviewRuns()).toHaveLength(0);
  });
  it('queues debt but never other kinds', () => {
    seed([newItem('DEV-A', 'feature'), newItem('DEV-C', 'test-failure')]);
    const { api, instance } = runner();
    instance.maintain();
    expect(workReviewCalls(api)).toHaveLength(0);
    expect(reviewRuns()).toHaveLength(0);
    seed([newItem('DEV-B', 'debt')]);
    const next = runner();
    next.instance.maintain();
    expect(workReviewCalls(next.api)).toHaveLength(1);
    expect(reviewRuns()[0]).toMatchObject({ item_id: 'DEV-B', status: 'running' });
  });
  it('keeps one review at a time, a minimum interval and a daily cap', () => {
    const now = new Date('2026-03-01T10:00:00Z');
    const insert = db.prepare(
      "INSERT INTO work_item_reviews(id,item_id,started_at,task_finished_at,status,bundle_json) VALUES (?,?,?,?,'failed','{}')",
    );
    insert.run('live', 'X', new Date(+now - 60000).toISOString(), null);
    expect(workReviewLimit(db, now)).toBe('running');
    db.prepare("UPDATE work_item_reviews SET task_finished_at=? WHERE id='live'").run(now.toISOString());
    expect(workReviewLimit(db, now)).toBe('interval');
    expect(workReviewLimit(db, new Date(+now + 15 * 60000))).toBeNull();
    for (let n = 1; n < WORK_REVIEW_DAILY_LIMIT; n++)
      insert.run(`r${n}`, `Y${n}`, new Date(+now - 2 * 3600000 - n).toISOString(), now.toISOString());
    expect(workReviewLimit(db, new Date('2026-03-01T23:00:00Z'))).toBe('daily_limit');
    expect(workReviewLimit(db, new Date('2026-03-02T00:00:00Z'))).toBeNull();
  });
  it('fails a review whose task ended without a submission', () => {
    seed([newItem('DEV-B')]);
    const { api, instance } = runner();
    instance.maintain();
    api.sessions.query.listTasks.mockReturnValue([{ status: 'completed' }]);
    instance.maintain();
    expect(api.agent.stopTask).toHaveBeenCalledWith(INSPECTION_GROUP, 'review-session', expect.any(String));
    expect(reviewRuns()[0]).toMatchObject({ status: 'failed', error: 'no_conclusion_submitted' });
  });
});

function started(revision = REVISION, repository = root) {
  seed([newItem('DEV-B'), newItem('DEV-C')]);
  const setup = runner(revision, repository);
  setup.instance.maintain();
  const [run] = reviewRuns();
  return { ...setup, run };
}

describe('work item review results', () => {
  it('records the review through classify with the inspector as reviewer and leaves the status alone', () => {
    const { instance, run } = started();
    const before = readItem('DEV-B');
    expect(
      instance.submitWorkReview(run, {
        itemId: 'DEV-B',
        verdict: 'current',
        summary: 'The save path still returns without a retry.',
        evidence: ['src/example.ts:1 exports the synthetic value'],
      }),
    ).toEqual({ status: 'recorded' });
    const after = readItem('DEV-B');
    expect(after.review).toMatchObject({
      verdict: 'current',
      summary: 'The save path still returns without a retry.',
      evidence: ['src/example.ts:1 exports the synthetic value'],
      revision: REVISION,
      reviewer: { agent: INSPECTION_GROUP, session: expect.stringMatching(/^codex-\d{13}-[a-z0-9]+$/) },
    });
    expect({ status: after.status, authorizedBy: after.authorizedBy }).toEqual({
      status: before.status,
      authorizedBy: before.authorizedBy,
    });
    expect(reviewRuns()[0]).toMatchObject({ status: 'completed', verdict: 'current' });
  });
  it('rejects evidence the Host cannot check and duplicates outside the open items', () => {
    const { instance, run } = started();
    const base = { itemId: 'DEV-B', verdict: 'current', summary: 's' };
    expect(() => instance.submitWorkReview(run, { ...base, evidence: ['src/missing.ts:3 gone'] })).toThrow(
      'Evidence must start with',
    );
    expect(() =>
      instance.submitWorkReview(run, {
        ...base,
        verdict: 'duplicate-candidate',
        duplicateOf: 'DEV-B',
        evidence: ['DEV-C same failure'],
      }),
    ).toThrow('duplicateOf');
    expect(
      instance.submitWorkReview(run, {
        ...base,
        verdict: 'duplicate-candidate',
        duplicateOf: 'DEV-C',
        evidence: ['DEV-C describes the same failure'],
      }),
    ).toEqual({ status: 'recorded' });
    expect(readItem('DEV-B').review).toMatchObject({ verdict: 'duplicate-candidate', duplicateOf: 'DEV-C' });
  });
  it('accepts stale only with the symptom, the code that produced it and what stops it now', () => {
    const { instance, run } = started();
    const base = {
      itemId: 'DEV-B',
      verdict: 'stale',
      summary: 'The retry was added.',
      evidence: ['src/example.ts:1 retries now'],
    };
    const basis = {
      symptom: 'A failed save is dropped without a retry.',
      origin: 'src/example.ts:1 returned on the first failure',
      fix: 'src/example.ts:1 retries the save',
    };
    expect(() => instance.submitWorkReview(run, base)).toThrow('submit needs-repro instead');
    expect(() => instance.submitWorkReview(run, { ...base, basis: { ...basis, symptom: ' ' } })).toThrow(
      'basis.symptom is empty',
    );
    expect(() => instance.submitWorkReview(run, { ...base, basis: { ...basis, origin: 'src/gone.ts:3 it' } })).toThrow(
      'basis.origin must start with',
    );
    expect(() => instance.submitWorkReview(run, { ...base, basis: { ...basis, fix: 'abcdef1 fixed it' } })).toThrow(
      'basis.fix must start with',
    );
    expect(() =>
      instance.submitWorkReview(run, { ...base, verdict: 'current', basis, evidence: ['src/example.ts e'] }),
    ).toThrow('basis applies only to stale');
    expect(reviewRuns()[0].status).toBe('running');
    expect(instance.submitWorkReview(run, { ...base, basis })).toEqual({ status: 'recorded' });
    expect(readItem('DEV-B').review).toMatchObject({ verdict: 'stale', basis });
  });
  it('keeps a review written meanwhile', () => {
    const { instance, run } = started();
    const store = new WorkStore(state.file);
    try {
      store.recordSession({ id: 'claude-1789500000000-abcd', tool: 'claude', cwd: root, branch: 'main' });
      store.classify(
        'DEV-B',
        {
          review: {
            verdict: 'stale',
            summary: 'manual',
            evidence: ['manual'],
            reviewer: { agent: 'person', session: 'claude-1789500000000-abcd' },
          },
        },
        'manual review',
      );
    } finally {
      store.close();
    }
    expect(
      instance.submitWorkReview(run, {
        itemId: 'DEV-B',
        verdict: 'current',
        summary: 's',
        evidence: ['src/example.ts e'],
      }),
    ).toEqual({ status: 'superseded' });
    expect(readItem('DEV-B').review).toMatchObject({ verdict: 'stale', reviewer: { agent: 'person' } });
    expect(reviewRuns()[0]).toMatchObject({ status: 'failed', error: 'superseded' });
  });
  it('serves the bundle and accepts the conclusion only for the session that runs the review', async () => {
    const { instance, run } = started();
    const { inspectionContainerHandler } = await import('./inspection-routes.js');
    const server = createServer(
      inspectionContainerHandler({
        db: () => db,
        source: () => null,
        resolveBearerIdentity: (token) =>
          token === 'valid'
            ? { agentGroupId: INSPECTION_GROUP, sessionId: 'review-session' }
            : { agentGroupId: INSPECTION_GROUP, sessionId: 'other-session' },
        markDirty: vi.fn(),
        submitWorkReview: (r, value) => instance.submitWorkReview(r, value),
        workReviewHistory: vi.fn(),
      }),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/inspection/work-reviews/${run.id}`;
    try {
      const other = await fetch(base, { headers: { Authorization: 'Bearer other' } });
      expect(other.status).toBe(404);
      const bundle = await fetch(base, { headers: { Authorization: 'Bearer valid' } });
      expect(((await bundle.json()) as WorkReviewBundle).item.id).toBe('DEV-B');
      const posted = await fetch(`${base}/conclusion`, {
        method: 'POST',
        headers: { Authorization: 'Bearer valid', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          itemId: 'DEV-B',
          verdict: 'needs-repro',
          summary: 'Needs a runtime trace.',
          evidence: ['src/example.ts the only code path'],
        }),
      });
      expect(await posted.json()).toEqual({ ok: true, status: 'recorded' });
      expect(readItem('DEV-B').review?.verdict).toBe('needs-repro');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('work item review commit history', () => {
  function repository() {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const git = (args: string[], date?: string) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Synthetic',
          '-c',
          'user.email=synthetic@example.invalid',
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'commit.gpgsign=false',
          ...args,
        ],
        {
          cwd: repo,
          encoding: 'utf8',
          env: { ...process.env, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) },
        },
      ).trim();
    git(['init', '-q']);
    fs.writeFileSync(path.join(repo, 'src/old.ts'), 'export const drop = true;\n');
    fs.writeFileSync(path.join(repo, 'src/example.ts'), 'export const example = 1;\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'Add the draft saver'], '2026-01-01T00:00:00Z');
    const added = git(['rev-parse', 'HEAD']);
    fs.rmSync(path.join(repo, 'src/old.ts'));
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'Remove the lossy draft saver'], '2026-03-01T00:00:00Z');
    return { repo, added, removed: git(['rev-parse', 'HEAD']) };
  }

  it('lists the commits of a removed path, keeps them in the bundle and lets stale cite them', async () => {
    const { repo, added, removed } = repository();
    const { instance, run } = started(removed, repo);
    const history = await instance.workReviewHistory(run, 'src/old.ts');
    expect(history).toEqual({
      path: 'src/old.ts',
      commits: [
        { commit: removed, date: '2026-03-01T00:00:00.000Z', subject: 'Remove the lossy draft saver' },
        { commit: added, date: '2026-01-01T00:00:00.000Z', subject: 'Add the draft saver' },
      ],
    });
    const stored = JSON.parse(reviewRuns()[0].bundle_json) as WorkReviewBundle;
    expect(stored.history).toEqual([history]);
    expect(stored.item.createdAt).toEqual(expect.any(String));
    expect(() =>
      instance.submitWorkReview(run, {
        itemId: 'DEV-B',
        verdict: 'current',
        summary: 's',
        evidence: ['abcdef1234 a commit nobody listed'],
      }),
    ).toThrow('Evidence must start with');
    expect(
      instance.submitWorkReview(run, {
        itemId: 'DEV-B',
        verdict: 'stale',
        summary: 'The lossy saver was removed after the item was registered.',
        evidence: [`${removed.slice(0, 10)} removed src/old.ts`],
        basis: {
          symptom: 'Saving a draft drops it.',
          origin: 'src/old.ts:1 dropped the draft',
          fix: `${removed.slice(0, 7)} removed the saver`,
        },
      }),
    ).toEqual({ status: 'recorded' });
    expect(readItem('DEV-B').review?.basis?.fix).toBe(`${removed.slice(0, 7)} removed the saver`);
  });

  it('takes only a repository-relative path and reads it literally', async () => {
    const { repo, removed } = repository();
    const { instance, run } = started(removed, repo);
    for (const bad of [
      null,
      '',
      '/etc/passwd',
      '../outside',
      'src/../../outside',
      './src',
      'src//old.ts',
      '--output=x',
      'a\\b',
      'src/\nold.ts',
    ])
      await expect(instance.workReviewHistory(run, bad)).rejects.toThrow('Invalid history path');
    expect((await instance.workReviewHistory(run, ':(top)src')).commits).toEqual([]);
    expect((await instance.workReviewHistory(run, 'src/*.ts')).commits).toEqual([]);
    expect((await instance.workReviewHistory(run, 'src')).commits).toHaveLength(2);
  });

  it('serves history only to the session that runs the review', async () => {
    const { repo, removed } = repository();
    const { instance, run } = started(removed, repo);
    const { inspectionContainerHandler } = await import('./inspection-routes.js');
    const server = createServer(
      inspectionContainerHandler({
        db: () => db,
        source: () => null,
        resolveBearerIdentity: (token) => ({
          agentGroupId: INSPECTION_GROUP,
          sessionId: token === 'valid' ? 'review-session' : 'other-session',
        }),
        markDirty: vi.fn(),
        submitWorkReview: (r, value) => instance.submitWorkReview(r, value),
        workReviewHistory: (r, file) => instance.workReviewHistory(r, file),
      }),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/inspection/work-reviews/${run.id}/history`;
    try {
      expect((await fetch(`${base}?path=src%2Fold.ts`, { headers: { Authorization: 'Bearer other' } })).status).toBe(
        404,
      );
      const listed = await fetch(`${base}?path=src%2Fold.ts`, { headers: { Authorization: 'Bearer valid' } });
      expect(((await listed.json()) as { commits: unknown[] }).commits).toHaveLength(2);
      const bad = await fetch(`${base}?path=..%2Fetc`, { headers: { Authorization: 'Bearer valid' } });
      expect(bad.status).toBe(400);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
