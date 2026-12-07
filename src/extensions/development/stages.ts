import {
  decisive,
  isApproved,
  openConditions,
  partiallyImplemented,
  pendingCode,
  rewrittenRevision,
  startEpoch,
} from './conditions.js';
import type { ItemStatus, WorkExecution, WorkItem } from './types.js';

export const plannedStages = [
  'triage',
  'deferred',
  'todo',
  'review',
  'mergeable',
  'follow-up',
  'done',
  'withdrawn',
] as const;
export type PlannedStage = (typeof plannedStages)[number];

export const stageFlags = [
  'running',
  'partial',
  'paused',
  'sent-back',
  'expired',
  'awaiting-approval',
  'proposal-open',
  'merged-unverified',
] as const;
export type StageFlag = (typeof stageFlags)[number];

export type MainMatch = 'ancestor' | 'tree' | 'patch' | 'reverted' | null;

export type TriageDecision = 'todo' | 'defer' | 'withdraw';

export interface StageInput {
  item: WorkItem;
  executions: WorkExecution[];
  inMain: (revision: string) => MainMatch;
  triage?: TriageDecision;
}

export interface PlannedStageResult {
  stage: PlannedStage;
  flags: StageFlag[];
  sentBack: number;
  main: MainMatch;
  basis: string;
}

const terminal: Partial<Record<ItemStatus, PlannedStage>> = {
  done: 'done',
  withdrawn: 'withdrawn',
  absorbed: 'withdrawn',
};

export function plannedStage({ item, executions, inMain, triage }: StageInput): PlannedStageResult {
  const flags: StageFlag[] = [];
  const own = executions.filter((e) => e.itemId === item.id && !e.retraction);
  if (own.some((e) => e.status === 'running')) flags.push('running');
  if (item.pause) flags.push('paused');
  const sentBack = own.filter(
    (e) => e.role === 'verification' && e.status === 'completed' && e.report?.verdict === 'fail',
  ).length;
  if (sentBack) flags.push('sent-back');
  const lastImplementation = own.filter((e) => e.role === 'implementation').at(-1);
  if (lastImplementation?.status === 'expired') flags.push('expired');
  const partial = partiallyImplemented(own);
  if (partial) flags.push('partial');
  if (item.proposalRetained) flags.push('proposal-open');
  const result = (stage: PlannedStage, basis: string, main: MainMatch = null): PlannedStageResult => ({
    stage,
    flags,
    sentBack,
    main,
    basis,
  });

  const closed = terminal[item.status];
  if (closed) return result(closed, `stored ${item.status}`);
  if (item.kind === 'mainline') return result('todo', 'mainline');

  if (!isApproved(item)) {
    if (triage === 'withdraw') return result('withdrawn', 'triage withdraw');
    if (triage === 'defer') return result('deferred', 'triage defer');
    if (item.status === 'deferred') return result('deferred', 'stored deferred');
    if (item.approval?.status === 'rejected') return result('triage', 'design rejected');
    if (item.status === 'designed' || item.approval) {
      flags.push('awaiting-approval');
      return result('triage', 'design awaits approval');
    }
    return result('triage', triage === 'todo' ? 'triage todo, not yet authorized' : 'not triaged');
  }

  if (partial) return result('todo', 'last implementation report is partial');
  const target = item.verificationRevision ?? item.revision;
  if (!target) return result('todo', 'authorized, no commit');

  const found = inMain(target);
  const main = found === 'reverted' ? null : found;
  const latest = decisive(own).at(-1);
  const failedHere =
    latest?.role === 'verification' &&
    latest.status === 'completed' &&
    latest.report?.verdict === 'fail' &&
    rewrittenRevision(item, latest.report.revision) === target &&
    startEpoch(latest) === (item.verificationEpoch ?? 0);
  if (failedHere || pendingCode(item).length) {
    if (main) flags.push('merged-unverified');
    return failedHere
      ? result('todo', 'last verification failed on this commit', found)
      : result('review', 'commit without a passing verification', found);
  }
  if (!main)
    return result('mergeable', found === 'reverted' ? 'verified, reverted in main' : 'verified, not in main', found);
  const followUps = [...openConditions(item, 'production'), ...openConditions(item, 'user')];
  return followUps.length
    ? result('follow-up', `in main (${main}), ${followUps.length} follow-up`, main)
    : result('done', `in main (${main}), nothing left`, main);
}

export const openStages = [
  'triage',
  'deferred',
  'todo',
  'review',
  'mergeable',
  'follow-up',
] as const satisfies readonly PlannedStage[];

export function statusStage(status: ItemStatus, hasCommit: boolean): PlannedStage {
  switch (status) {
    case 'proposed':
    case 'designed':
      return 'triage';
    case 'deferred':
      return 'deferred';
    case 'ready':
      return 'todo';
    case 'implementing':
      return hasCommit ? 'review' : 'todo';
    case 'awaiting-verification':
    case 'verifying':
      return 'review';
    case 'awaiting-confirmation':
    case 'awaiting-integration':
      return 'mergeable';
    case 'follow-up':
      return 'follow-up';
    case 'done':
      return 'done';
    case 'withdrawn':
    case 'absorbed':
      return 'withdrawn';
  }
}

export interface BoardStage {
  stage: PlannedStage;
  flags: StageFlag[];
  sentBack: number;
}

export function boardStage(
  item: WorkItem,
  executions: WorkExecution[],
  contains: (revision: string) => boolean,
): BoardStage {
  const stage = statusStage(item.status, !!(item.verificationRevision ?? item.revision));
  if (stage === 'done' || stage === 'withdrawn') return { stage, flags: [], sentBack: 0 };
  const unverified = stage === 'todo' || stage === 'review';
  const planned = plannedStage({
    item,
    executions,
    inMain: (revision) => (unverified && contains(revision) ? 'ancestor' : null),
  });
  return { stage, flags: planned.flags, sentBack: planned.sentBack };
}

export function stageMatrix(
  rows: Array<{ status: ItemStatus; stage: PlannedStage }>,
): Record<string, Record<string, number>> {
  const matrix: Record<string, Record<string, number>> = {};
  for (const { status, stage } of rows) {
    matrix[status] ??= {};
    matrix[status][stage] = (matrix[status][stage] ?? 0) + 1;
  }
  return matrix;
}
