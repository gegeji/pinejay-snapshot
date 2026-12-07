import fs from 'node:fs';
import type Database from 'better-sqlite3';
import type { HostExtensionAPI } from '../../shared/contracts/host-extension.js';
import { getDb } from '../../shared/db/connection.js';
import { createAgentGroup, getAgentGroup } from '../../shared/db/agent-groups.js';
import { getCurrentGroupConfigRevisionId } from '../../shared/groups-host/config-revisions.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import { saveGroupConfig, type GroupConfigPatch } from '../../shared/groups-host/group-config-save.js';
import type { RuntimeRoutesConfig } from '../../shared/groups-host/runtime-routes.js';
import { canonicalJsonIgnoringUndefined } from '../../shared/util/canonical-json.js';
import { log } from '../../shared/log.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type { IssueGroupView } from '../../core/runtime-board/types-v2.js';
import { hostAccessToken } from '../development/authority-https.js';
import { openWorkStore, workStorePath } from '../development/store.js';
import { queryRuntimeBoardIssue, queryRuntimeBoardIssues } from '../../core/runtime-board/query-issues.js';
import { INSPECTION_FORMAT } from '../../shared/contracts/issue-inspection.js';
import { buildInspectionBundle } from './inspection-bundle.js';
import {
  beginInspection,
  inspectionLimit,
  inspectionView,
  sharedInspection,
  type InspectionRun,
} from './inspection-store.js';
import { INSPECTION_GROUP, inspectionSourceAt, type InspectionSource } from './inspection-source.js';
import { inspectionPrompt } from './inspection-prompt.js';
import { workReviewPrompt } from './work-review-prompt.js';
import {
  beginWorkReview,
  buildWorkReviewBundle,
  completeWorkReview,
  failWorkReview,
  fileHistory,
  finishWorkReviewTask,
  historyPath,
  selectWorkReviewCandidate,
  validateWorkReview,
  workReviewExpired,
  workReviewLimit,
  withHistory,
  WORK_REVIEW_DEADLINE_MS,
  WORK_REVIEW_INTERVAL_MS,
  type WorkReviewBundle,
  type WorkReviewHistory,
  type WorkReviewRun,
} from './work-review-store.js';

export const WORK_REVIEW_ROUTE = 'work-review';
export const DEFAULT_WORK_REVIEW_MODEL = 'gpt-5.6-terra';
export function workReviewModel(api: Pick<HostExtensionAPI, 'settings'>): string {
  return api.settings.get('PINEJAY_WORK_REVIEW_MODEL')?.trim() || DEFAULT_WORK_REVIEW_MODEL;
}
function inspectionRoutes(
  current: RuntimeRoutesConfig | undefined,
  model: string,
  reviewModel: string,
): RuntimeRoutesConfig {
  const base =
    current && current.routes[current.defaultRoute]?.channel.startsWith('codex-')
      ? current
      : { defaultRoute: 'primary', routes: { primary: { channel: 'codex-oauth' as const, model } } };
  return {
    ...base,
    routes: { ...base.routes, [WORK_REVIEW_ROUTE]: { channel: 'codex-oauth', model: reviewModel } },
  };
}

export function bootstrapInspectionGroup(api: HostExtensionAPI<'agent'>): void {
  const existing = getGroupConfig(INSPECTION_GROUP);
  const model = existing?.runtimeRoutes?.routes.primary?.model ?? api.settings.get('CODEX_MODEL')?.trim() ?? null;
  if (!model) throw new Error('Problem inspector requires an installation Codex model');
  if (!getAgentGroup(INSPECTION_GROUP))
    createAgentGroup({
      id: INSPECTION_GROUP,
      name: 'Problem inspector',
      folder: INSPECTION_GROUP,
      created_at: new Date().toISOString(),
    });
  api.agent.initGroupFolder(getAgentGroup(INSPECTION_GROUP)!);
  const config = existing;
  const patch: GroupConfigPatch = {};
  const routes = inspectionRoutes(config?.runtimeRoutes, model, workReviewModel(api));
  if (canonicalJsonIgnoringUndefined(routes) !== canonicalJsonIgnoringUndefined(config?.runtimeRoutes))
    patch.runtimeRoutes = routes;
  if (!config) {
    patch.effort = 'high';
    patch.assistantName = 'Problem inspector';
  }
  if (!config || config.skills === 'all' || config.skills.length > 0) patch.skills = [];
  if (!config || config.mcpTools === undefined || config.mcpTools.length > 0) patch.mcpTools = [];
  if (!config || config.additionalMounts.length > 0) patch.additionalMounts = [];
  if (!config || Object.keys(config.mcpServers).length > 0) patch.mcpServers = {};
  if (!config || config.cliScope !== 'disabled') patch.cliScope = 'disabled';
  if (Object.keys(patch).length > 0)
    saveGroupConfig({
      agentGroupId: INSPECTION_GROUP,
      patch,
      actor: 'problem-inspection-bootstrap',
      source: 'problem-inspection-bootstrap',
      reason: 'restore the problem inspector configuration',
      operationId: `problem-inspection-bootstrap:${randomUUID()}`,
      expectedRevisionId: getCurrentGroupConfigRevisionId(INSPECTION_GROUP),
    });
}

export class InspectionRunner {
  private nextAutomaticScan = 0;
  private deadlines = new Map<string, ReturnType<typeof setTimeout>>();
  stop(): void {
    for (const timer of this.deadlines.values()) clearTimeout(timer);
    this.deadlines.clear();
  }
  private armDeadline(run: InspectionRun): void {
    if (this.deadlines.has(run.id)) return;
    const timer = setTimeout(
      () => {
        this.deadlines.delete(run.id);
        const current = this.db.prepare('SELECT * FROM issue_inspections WHERE id=?').get(run.id) as
          InspectionRun | undefined;
        if (current && !current.task_finished_at) {
          try {
            this.expire(current, new Date());
          } catch {}
        }
      },
      Math.max(0, Date.parse(run.started_at) + 600000 - Date.now()),
    );
    timer.unref();
    this.deadlines.set(run.id, timer);
  }
  private expire(run: InspectionRun, now: Date): void {
    if (run.session_id && run.task_id) this.api.agent.stopTask(INSPECTION_GROUP, run.session_id, run.task_id);
    this.finishTask(run.id, now);
    this.fail(run.id, 'deadline_exceeded', now);
  }
  constructor(
    readonly api: HostExtensionAPI<'agent' | 'sessions' | 'board'>,
    readonly source: InspectionSource,
    readonly db: Database.Database = getDb(),
    readonly repository: string = process.cwd(),
  ) {}
  paused(): boolean {
    return ['1', 'true'].includes(this.api.settings.get('PINEJAY_INSPECTION_PAUSED') ?? '');
  }
  request(issueKey: string, automatic = false, now = new Date()): { status: string; runId?: string } {
    if (this.paused()) return { status: 'paused' };
    const limit = inspectionLimit(this.db, issueKey, automatic, now);
    if (limit) return { status: limit };
    const issue = queryRuntimeBoardIssue(issueKey);
    if (!issue) return { status: 'not_found' };
    let relatedWork: ReturnType<ReturnType<typeof openWorkStore>['list']> = [];
    if (fs.existsSync(workStorePath())) {
      const store = openWorkStore(process.cwd(), { accessToken: hostAccessToken(this.api), readonly: true });
      try {
        relatedWork = store.list({ open: true });
      } finally {
        store.close();
      }
    }
    const firingIssues = queryRuntimeBoardIssues(new URLSearchParams({ states: 'firing' }), { allIssues: true }).issues;
    const bundle = buildInspectionBundle({ db: this.db, issue, source: this.source, relatedWork, firingIssues });
    const run = beginInspection(
      this.db,
      bundle,
      automatic,
      now,
      getGroupConfig(INSPECTION_GROUP)?.runtimeRoutes?.routes.primary?.model ?? null,
    );
    try {
      const task = this.api.agent.runTask(INSPECTION_GROUP, {
        session: { kind: 'isolated-run', runKey: `inspection:${issueKey}:${run.id}` },
        id: `inspection:${run.id}`,
        prompt: inspectionPrompt(run.id),
        processAfter: now.toISOString(),
        suppressResultText: true,
        dedupe: 'task-id',
      });
      this.db
        .prepare('UPDATE issue_inspections SET session_id=?,task_id=? WHERE id=?')
        .run(task.sessionId, task.taskId, run.id);
      this.armDeadline({ ...run, session_id: task.sessionId, task_id: task.taskId });
      this.api.board.markDirty('issues');
      return { status: 'running', runId: run.id };
    } catch (error) {
      this.finishTask(run.id, now);
      this.fail(run.id, 'enqueue_failed', now);
      throw error;
    }
  }
  private finishTask(id: string, now: Date): void {
    const timer = this.deadlines.get(id);
    if (timer) clearTimeout(timer);
    this.deadlines.delete(id);
    this.db.prepare('UPDATE issue_inspections SET task_finished_at=? WHERE id=?').run(now.toISOString(), id);
  }
  fail(id: string, error: string, now: Date): void {
    const timer = this.deadlines.get(id);
    if (timer) clearTimeout(timer);
    this.deadlines.delete(id);
    this.db
      .prepare("UPDATE issue_inspections SET status='failed',finished_at=?,error=? WHERE id=? AND status='running'")
      .run(now.toISOString(), error, id);
    this.api.board.markDirty('issues');
  }
  private readonly failedScans = new Map<string, number>();
  maintain(now = new Date()): void {
    const runs = this.db
      .prepare('SELECT * FROM issue_inspections WHERE task_finished_at IS NULL')
      .all() as InspectionRun[];
    for (const run of runs) {
      this.armDeadline(run);
      if (+now - Date.parse(run.started_at) >= 600000) {
        this.expire(run, now);
      } else if (run.session_id && run.task_id) {
        const tasks = this.api.sessions.query.listTasks(INSPECTION_GROUP, run.session_id, { seriesOrId: run.task_id });
        if (tasks.some((t) => t.status === 'completed' || t.status === 'failed')) {
          this.api.agent.stopTask(INSPECTION_GROUP, run.session_id, run.task_id);
          this.finishTask(run.id, now);
          this.fail(run.id, 'no_conclusion_submitted', now);
        }
      }
    }
    this.maintainWorkReviews(now);
    if (this.paused() || +now < this.nextAutomaticScan) return;
    this.nextAutomaticScan = +now + 60000;
    const issues = queryRuntimeBoardIssues(new URLSearchParams({ states: 'firing' }), { allIssues: true }).issues;
    for (const issue of issues.sort((a, b) => a.lastSeenAt.localeCompare(b.lastSeenAt))) {
      if (!['error', 'critical'].includes(issue.peakSeverity) || issue.affectedAgentGroupIds.includes(INSPECTION_GROUP))
        continue;
      const view = inspectionView(this.db, issue.issueKey, issue.occurrenceCount);
      if (view.latest?.basis.latestEventId === issue.latestEventId && view.latest.basis.format === INSPECTION_FORMAT)
        continue;
      const shared = sharedInspection(this.db, issue.issueKey);
      if (
        shared &&
        (JSON.parse(shared.conclusion_json) as { basis: { format?: number } }).basis.format === INSPECTION_FORMAT &&
        Date.parse(shared.finished_at) > instant(issue.lastSeenAt)
      )
        continue;
      if ((this.failedScans.get(issue.issueKey) ?? 0) > +now) continue;
      let result: { status: string };
      try {
        result = this.request(issue.issueKey, true, now);
      } catch (error) {
        this.failedScans.set(issue.issueKey, +now + 86400000);
        log.warn('Problem inspection could not start', { issueKey: issue.issueKey, error });
        continue;
      }
      if (result.status === 'daily_limit') break;
    }
    this.startWorkReview(issues, now);
  }

  private nextWorkReviewScan = 0;
  private openStore(readonly: boolean) {
    return openWorkStore(process.cwd(), { accessToken: hostAccessToken(this.api), readonly });
  }
  private maintainWorkReviews(now: Date): void {
    const runs = this.db
      .prepare('SELECT * FROM work_item_reviews WHERE task_finished_at IS NULL')
      .all() as WorkReviewRun[];
    for (const run of runs) {
      const overdue = +now - Date.parse(run.started_at) >= WORK_REVIEW_DEADLINE_MS;
      const ended =
        !overdue &&
        !!run.session_id &&
        !!run.task_id &&
        this.api.sessions.query
          .listTasks(INSPECTION_GROUP, run.session_id, { seriesOrId: run.task_id })
          .some((t) => t.status === 'completed' || t.status === 'failed');
      if (!overdue && !ended) continue;
      if (run.session_id && run.task_id) this.api.agent.stopTask(INSPECTION_GROUP, run.session_id, run.task_id);
      finishWorkReviewTask(this.db, run.id, now);
      failWorkReview(this.db, run.id, overdue ? 'deadline_exceeded' : 'no_conclusion_submitted', now);
    }
  }
  startWorkReview(firingIssues: IssueGroupView[], now = new Date()): { status: string; runId?: string } {
    if (this.paused()) return { status: 'paused' };
    if (this.db.prepare('SELECT 1 FROM issue_inspections WHERE task_finished_at IS NULL').get())
      return { status: 'busy' };
    const limit = workReviewLimit(this.db, now);
    if (limit) return { status: limit };
    if (+now < this.nextWorkReviewScan || !fs.existsSync(workStorePath())) return { status: 'idle' };
    this.nextWorkReviewScan = +now + WORK_REVIEW_INTERVAL_MS;
    const store = this.openStore(true);
    let items: ReturnType<typeof store.list>;
    try {
      items = store.list({ open: true });
    } finally {
      store.close();
    }
    const item = selectWorkReviewCandidate(this.db, items, now);
    if (!item) return { status: 'none' };
    const run = beginWorkReview(this.db, buildWorkReviewBundle(item, items, firingIssues, this.source.revision), now);
    try {
      const task = this.api.agent.runTask(INSPECTION_GROUP, {
        session: { kind: 'isolated-run', runKey: `work-review:${item.id}:${run.id}` },
        id: `work-review:${run.id}`,
        prompt: workReviewPrompt(run.id),
        processAfter: now.toISOString(),
        suppressResultText: true,
        dedupe: 'task-id',
        pinRuntime: { runtimeRouteId: WORK_REVIEW_ROUTE },
      });
      this.db
        .prepare('UPDATE work_item_reviews SET session_id=?,task_id=? WHERE id=?')
        .run(task.sessionId, task.taskId, run.id);
      return { status: 'running', runId: run.id };
    } catch (error) {
      failWorkReview(this.db, run.id, 'enqueue_failed', now);
      throw error;
    }
  }
  submitWorkReview(run: WorkReviewRun, value: unknown, now = new Date()): { status: 'recorded' | 'superseded' } {
    if (workReviewExpired(run, now)) throw new Error('Review expired');
    const latest = this.db.prepare('SELECT bundle_json FROM work_item_reviews WHERE id=?').get(run.id) as
      Pick<WorkReviewRun, 'bundle_json'> | undefined;
    const bundle = JSON.parse((latest ?? run).bundle_json) as WorkReviewBundle;
    const source = inspectionSourceAt(this.source, bundle.revision);
    if (!source) throw new Error('The source snapshot for this review is no longer retained');
    const conclusion = validateWorkReview(value, bundle, source.directory);
    const store = this.openStore(false);
    try {
      const { item } = store.get(bundle.item.id);
      if (item.review || ['done', 'withdrawn', 'absorbed'].includes(item.status)) {
        failWorkReview(this.db, run.id, 'superseded', now);
        return { status: 'superseded' };
      }
      const session = store.recordSession({
        id: `codex-${now.getTime()}-${randomBytes(4).toString('hex')}`,
        tool: 'codex',
        cwd: '/workspace/source',
        branch: '',
      });
      store.classify(
        item.id,
        {
          review: {
            ...conclusion,
            revision: bundle.revision,
            reviewer: { agent: INSPECTION_GROUP, session: session.id },
          },
        },
        'Problem inspector reviewed the bug against the deployed source',
      );
    } finally {
      store.close();
    }
    completeWorkReview(this.db, run.id, conclusion.verdict, now);
    return { status: 'recorded' };
  }
  async workReviewHistory(run: WorkReviewRun, value: unknown, now = new Date()): Promise<WorkReviewHistory> {
    if (workReviewExpired(run, now)) throw new Error('Review expired');
    const file = historyPath(value);
    const { revision } = JSON.parse(run.bundle_json) as WorkReviewBundle;
    const entry = { path: file, commits: await fileHistory(this.repository, revision, file) };
    this.db
      .transaction(() => {
        const current = this.db
          .prepare("SELECT bundle_json FROM work_item_reviews WHERE id=? AND status='running'")
          .get(run.id) as Pick<WorkReviewRun, 'bundle_json'> | undefined;
        if (!current) throw new Error('Review is no longer running');
        const bundle = withHistory(JSON.parse(current.bundle_json) as WorkReviewBundle, entry);
        this.db.prepare('UPDATE work_item_reviews SET bundle_json=? WHERE id=?').run(JSON.stringify(bundle), run.id);
      })
      .immediate();
    return entry;
  }
}

function instant(value: string): number {
  return Date.parse(value.replace(' ', 'T') + (/Z|[+-]\d\d:\d\d$/.test(value) ? '' : 'Z'));
}

let activeRunner: InspectionRunner | null = null;
export function setInspectionRunner(runner: InspectionRunner | null): void {
  activeRunner = runner;
}
export function requestInspection(issueKey: string): { status: string; runId?: string } {
  return activeRunner?.request(issueKey) ?? { status: 'unavailable' };
}

export function readInspectionView(issueKey: string, occurrenceCount: number) {
  return inspectionView(getDb(), issueKey, occurrenceCount);
}
