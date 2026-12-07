import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migration125CreateIssueInspections } from '../../shared/db/migrations/125-issue-inspections.js';
import { migration131AddIssueInspectionModel } from '../../shared/db/migrations/131-issue-inspection-model.js';
import { migration126CreateIssueInspectionCoverage } from '../../shared/db/migrations/126-issue-inspection-coverage.js';
import { migration129CreateWorkItemReviews } from '../../shared/db/migrations/129-work-item-reviews.js';
import type { HostExtensionAPI } from '../../shared/contracts/host-extension.js';
import { InspectionRunner } from './inspection-runner.js';
import type { InspectionBundle } from './inspection-bundle.js';
import { beginInspection } from './inspection-store.js';
import { INSPECTION_FORMAT } from '../../shared/contracts/issue-inspection.js';
const mocks = vi.hoisted(() => ({ issue: vi.fn(), issues: vi.fn(() => ({ issues: [] })), bundle: vi.fn() }));
vi.mock('../../core/runtime-board/query-issues.js', () => ({
  queryRuntimeBoardIssue: mocks.issue,
  queryRuntimeBoardIssues: mocks.issues,
}));
vi.mock('../../shared/groups-host/group-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/groups-host/group-config.js')>()),
  getGroupConfig: () => ({
    runtimeRoutes: {
      defaultRoute: 'primary',
      routes: { primary: { channel: 'codex-oauth', model: 'synthetic-inspection-model' } },
    },
  }),
}));
vi.mock('./inspection-bundle.js', () => ({ buildInspectionBundle: mocks.bundle }));
vi.mock('../development/store.js', () => ({
  workStorePath: () => '/missing-synthetic-work-store',
  openWorkStore: vi.fn(),
}));
const dbs: Database.Database[] = [];
const runners: InspectionRunner[] = [];
afterEach(() => {
  for (const runner of runners.splice(0)) runner.stop();
  for (const db of dbs.splice(0)) db.close();
  vi.clearAllMocks();
});
function fixture() {
  const db = new Database(':memory:');
  dbs.push(db);
  migration125CreateIssueInspections.up(db);
  migration126CreateIssueInspectionCoverage.up(db);
  migration131AddIssueInspectionModel.up(db);
  migration129CreateWorkItemReviews.up(db);
  const api = {
    settings: { get: vi.fn(() => undefined) },
    agent: {
      runTask: vi.fn(() => ({ sessionId: 'inspection-session', taskId: 'inspection-task', created: true })),
      stopTask: vi.fn(),
    },
    board: { markDirty: vi.fn() },
    sessions: { query: { listTasks: vi.fn(() => [{ status: 'processing' }]) } },
  };
  const runner = new InspectionRunner(
    api as unknown as HostExtensionAPI,
    { revision: 'a'.repeat(40), directory: '/synthetic-source' },
    db,
  );
  runners.push(runner);
  const bundle = {
    issue: { issueKey: 'synthetic-issue', latestEventId: 'event', occurrenceCount: 1 },
    basis: { latestEventId: 'event', occurrenceCount: 1, revision: 'a'.repeat(40) },
  } as InspectionBundle;
  mocks.issue.mockReturnValue(bundle.issue);
  mocks.bundle.mockReturnValue(bundle);
  mocks.issues.mockReturnValue({ issues: [] });
  return { db, api, runner, bundle };
}
describe('inspection lifecycle', () => {
  it('pause stops new model work, including manual requests', () => {
    const { api, runner } = fixture();
    api.settings.get.mockReturnValue('1' as never);
    expect(runner.request('synthetic-issue')).toEqual({ status: 'paused' });
    runner.maintain();
    expect(api.agent.runTask).not.toHaveBeenCalled();
    expect(mocks.issue).not.toHaveBeenCalled();
  });
  it('starts a silent isolated task once and persists the service identity', () => {
    const { api, runner, db } = fixture();
    expect(runner.request('synthetic-issue').status).toBe('running');
    expect(runner.request('synthetic-issue').status).toBe('running');
    expect(api.agent.runTask).toHaveBeenCalledTimes(1);
    expect(api.agent.runTask).toHaveBeenCalledWith(
      'problem_inspector',
      expect.objectContaining({
        suppressResultText: true,
        session: { kind: 'isolated-run', runKey: expect.stringContaining('inspection:synthetic-issue:') },
        dedupe: 'task-id',
      }),
    );
    expect(db.prepare('SELECT session_id,task_id,model FROM issue_inspections').get()).toEqual({
      session_id: 'inspection-session',
      task_id: 'inspection-task',
      model: 'synthetic-inspection-model',
    });
  });
  it('stops expired running tasks even while paused and marks no report as failed', () => {
    const { api, runner, db } = fixture();
    const now = new Date();
    runner.request('synthetic-issue', false, now);
    api.settings.get.mockReturnValue('true' as never);
    runner.maintain(new Date(+now + 600000));
    expect(api.agent.stopTask).toHaveBeenCalledWith('problem_inspector', 'inspection-session', 'inspection-task');
    expect(db.prepare('SELECT status,error FROM issue_inspections').get()).toEqual({
      status: 'failed',
      error: 'deadline_exceeded',
    });
  });
  it('detects a completed task without a report instead of displaying an indefinite running state', () => {
    const { api, runner, db } = fixture();
    runner.request('synthetic-issue');
    api.sessions.query.listTasks.mockReturnValue([{ status: 'completed' }]);
    runner.maintain();
    expect(db.prepare('SELECT status,error FROM issue_inspections').get()).toEqual({
      status: 'failed',
      error: 'no_conclusion_submitted',
    });
  });
  it('records enqueue failure so a broken provider does not block the issue forever', () => {
    const { api, runner, db } = fixture();
    api.agent.runTask.mockImplementation(() => {
      throw Error('synthetic route failure');
    });
    expect(() => runner.request('synthetic-issue')).toThrow('synthetic route failure');
    expect(db.prepare('SELECT status,error FROM issue_inspections').get()).toEqual({
      status: 'failed',
      error: 'enqueue_failed',
    });
  });
  it('keeps daily overflow eligible on a later day', () => {
    const { runner, api, db, bundle } = fixture();
    const now = new Date('2026-01-01T12:00:00Z');
    for (let n = 0; n < 20; n++) {
      const b = structuredClone(bundle);
      b.issue.issueKey = `issue-${n}`;
      const run = beginInspection(db, b, true, now);
      db.prepare("UPDATE issue_inspections SET status='failed',task_finished_at='2026-01-01T12:00:00Z' WHERE id=?").run(
        run.id,
      );
    }
    mocks.issues.mockReturnValue({
      issues: [
        {
          ...bundle.issue,
          state: 'firing',
          lastSeenAt: now.toISOString(),
          peakSeverity: 'error',
          affectedAgentGroupIds: [],
        },
      ] as never,
    });
    runner.maintain(now);
    expect(api.agent.runTask).not.toHaveBeenCalled();
    runner.maintain(new Date('2026-01-02T01:00:00Z'));
    expect(api.agent.runTask).toHaveBeenCalledTimes(1);
  });
  it('skips a problem another inspection covered after its last occurrence', () => {
    const { runner, api, db, bundle } = fixture();
    const now = new Date('2026-01-01T12:00:00Z');
    const covered = (lastSeenAt: string) => ({
      ...bundle.issue,
      issueKey: 'covered-issue',
      state: 'firing',
      lastSeenAt,
      peakSeverity: 'error',
      affectedAgentGroupIds: [],
    });
    db.prepare(
      "INSERT INTO issue_inspections(id,issue_key,started_at,finished_at,task_finished_at,automatic,status,bundle_json,conclusion_json) VALUES ('shared','synthetic-issue',?,?,?,0,'completed','{}',?)",
    ).run(
      '2026-01-01T11:00:00Z',
      '2026-01-01T11:05:00Z',
      '2026-01-01T11:05:00Z',
      JSON.stringify({ basis: { format: INSPECTION_FORMAT } }),
    );
    db.prepare("INSERT INTO issue_inspection_coverage VALUES ('shared','covered-issue',1)").run();
    mocks.issues.mockReturnValue({ issues: [covered('2026-01-01 11:04:00')] as never });
    runner.maintain(now);
    expect(api.agent.runTask).not.toHaveBeenCalled();
    mocks.issues.mockReturnValue({ issues: [covered('2026-01-01 11:06:00')] as never });
    mocks.issue.mockReturnValue(covered('2026-01-01 11:06:00'));
    runner.maintain(new Date(+now + 120000));
    expect(api.agent.runTask).toHaveBeenCalledTimes(1);
  });
  it('keeps scanning past a problem whose inspection cannot start', () => {
    const { runner, api, bundle } = fixture();
    const now = new Date('2026-01-01T12:00:00Z');
    const issue = (issueKey: string, lastSeenAt: string) => ({
      ...bundle.issue,
      issueKey,
      state: 'firing',
      lastSeenAt,
      peakSeverity: 'error',
      affectedAgentGroupIds: [],
    });
    mocks.issues.mockReturnValue({
      issues: [issue('broken-issue', '2026-01-01T10:00:00Z'), issue('later-issue', '2026-01-01T11:00:00Z')] as never,
    });
    mocks.issue.mockImplementation((key: string) => issue(key, '2026-01-01T11:00:00Z'));
    mocks.bundle.mockImplementation((input: { issue: { issueKey: string } }) => {
      if (input.issue.issueKey === 'broken-issue') throw new Error('synthetic bundle failure');
      return { ...structuredClone(bundle), issue: { ...bundle.issue, issueKey: input.issue.issueKey } };
    });
    runner.maintain(now);
    expect(api.agent.runTask).toHaveBeenCalledTimes(1);
    expect(mocks.bundle).toHaveBeenCalledTimes(2);
    runner.maintain(new Date(+now + 120000));
    expect(mocks.bundle).toHaveBeenCalledTimes(2);
  });
});

it('retains the deadline and per-issue exclusion after a conclusion is stored but its model task continues', () => {
  const { db, runner, api } = fixture();
  const now = new Date();
  runner.request('synthetic-issue', false, now);
  db.prepare("UPDATE issue_inspections SET status='completed',conclusion_json='{}'").run();
  expect(runner.request('synthetic-issue').status).toBe('running');
  expect(api.agent.runTask).toHaveBeenCalledTimes(1);
  runner.maintain(new Date(+now + 600000));
  expect(api.agent.stopTask).toHaveBeenCalledWith('problem_inspector', 'inspection-session', 'inspection-task');
  expect(db.prepare('SELECT status,task_finished_at FROM issue_inspections').get()).toEqual({
    status: 'completed',
    task_finished_at: new Date(+now + 600000).toISOString(),
  });
});
