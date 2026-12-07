import fs from 'fs';
import path from 'path';

import { InvalidQueryError } from './http-errors.js';
import {
  getRuntimeEvents,
  recordRuntimeEvent,
  RUNTIME_EVENTS_RETENTION_DAYS,
  type RuntimeEventRow,
} from '../../shared/db/runtime-events.js';
import { log } from '../../shared/log.js';
import { isAncestor, runGit } from '../../shared/workflow/git.js';
import {
  DEPLOYMENT_BUILD_REVISION_FILE,
  runningBuildContains,
  runningBuildLanding,
} from '../../shared/workflow/running-build.js';

const KIND = 'host.build-started';
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;
const HISTORY_SCAN_LIMIT = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface BuildStartRecord {
  eventId: string;
  startedAt: string;
  commit: string | null;
  commitError: string | null;
  previousCommit: string | null;
  previousStartedAt: string | null;
  pid: number | null;
}

export type DeploymentMatch = 'build' | 'skipped-restart' | 'tree' | 'patch';

export interface DeploymentTarget {
  pr: number | null;
  revision: string | null;
  commit: string;
  subject: string;
  committedAt: string;
  foundOn: 'HEAD' | 'origin/main' | null;
  inRunningBuild: boolean | null;
  match: DeploymentMatch | null;
  landingCommit: string | null;
  firstBuildStart: BuildStartRecord | null;
  firstBuildStartComplete: boolean;
}

export interface DeploymentsResponse {
  running: {
    commit: string | null;
    commitError: string | null;
    checkoutHead: string | null;
    pid: number;
    processStartedAt: string;
    buildStart: BuildStartRecord | null;
  };
  builds: BuildStartRecord[];
  limit: number;
  hasMore: boolean;
  retentionDays: number;
  historyStart: string;
  historyComplete: boolean;
  target?: DeploymentTarget;
}

export class DeploymentTargetNotFoundError extends Error {
  constructor(
    message: string,
    readonly target: 'pr' | 'revision',
  ) {
    super(message);
    this.name = 'DeploymentTargetNotFoundError';
  }
}

export class DeploymentTargetAmbiguousError extends Error {
  constructor(
    message: string,
    readonly commits: readonly string[],
  ) {
    super(message);
    this.name = 'DeploymentTargetAmbiguousError';
  }
}

type BuildRevisionRead = { commit: string; error: null } | { commit: null; error: string };

function readBuildRevision(root: string): BuildRevisionRead {
  let source: string;
  try {
    source = fs.readFileSync(path.join(root, 'dist', DEPLOYMENT_BUILD_REVISION_FILE), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { commit: null, error: 'no build record' };
    return { commit: null, error: `build record unreadable: ${err instanceof Error ? err.message : String(err)}` };
  }
  let recorded: unknown;
  try {
    recorded = JSON.parse(source);
  } catch {
    return { commit: null, error: 'build record is not valid JSON' };
  }
  const commit = (recorded as { commit?: unknown } | null)?.commit;
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) {
    return { commit: null, error: 'build record names no full commit' };
  }
  return { commit, error: null };
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function commitOrNull(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) ? value : null;
}

function toRecord(row: RuntimeEventRow): BuildStartRecord {
  let detail: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.detail_json);
    if (parsed && typeof parsed === 'object') detail = parsed as Record<string, unknown>;
  } catch {}
  return {
    eventId: row.id,
    startedAt: row.occurred_at,
    commit: commitOrNull(detail.commit),
    commitError: stringOrNull(detail.commitError),
    previousCommit: commitOrNull(detail.previousCommit),
    previousStartedAt: stringOrNull(detail.previousStartedAt),
    pid: typeof detail.pid === 'number' ? detail.pid : null,
  };
}

function buildStarts(limit = HISTORY_SCAN_LIMIT): BuildStartRecord[] {
  return getRuntimeEvents({ kinds: [KIND], limit }).map(toRecord);
}

export function recordHostBuildStarted(root: string = process.cwd(), pid: number = process.pid): void {
  try {
    const build = readBuildRevision(root);
    const previous = buildStarts(1)[0] ?? null;
    recordRuntimeEvent({
      severity: 'info',
      summary: build.commit
        ? `Host started build ${build.commit.slice(0, 12)}`
        : `Host started without a build commit: ${build.error}`,
      detail: {
        kind: KIND,
        commit: build.commit,
        commitError: build.error,
        previousCommit: previous?.commit ?? null,
        previousStartedAt: previous?.startedAt ?? null,
        pid,
      },
    });
  } catch (err) {
    log.warn('Could not record the Host build start', { err });
  }
}

function parseLimit(raw: string | null): number {
  if (raw === null) return DEFAULT_LIMIT;
  if (!/^\d+$/.test(raw)) throw new InvalidQueryError('limit must be a positive integer');
  const limit = Number(raw);
  if (limit < 1) throw new InvalidQueryError('limit must be a positive integer');
  return Math.min(limit, MAX_LIMIT);
}

function parsePr(raw: string): number {
  if (!/^[1-9]\d{0,8}$/.test(raw)) throw new InvalidQueryError('pr must be a positive integer');
  return Number(raw);
}

function parseRevision(raw: string): string {
  if (!/^[0-9a-fA-F]{4,40}$/.test(raw)) throw new InvalidQueryError('revision must be 4 to 40 hexadecimal characters');
  return raw.toLowerCase();
}

function resolveCommit(root: string, ref: string): string | null {
  try {
    return runGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  } catch {
    return null;
  }
}

function findPrMerge(root: string, ref: string, pr: number): string[] | null {
  if (resolveCommit(root, ref) === null) return null;
  const prefix = `Merge pull request #${pr} from `;
  const output = runGit(root, [
    'log',
    '--first-parent',
    '--merges',
    '--fixed-strings',
    `--grep=${prefix}`,
    '--format=%H%x00%s',
    ref,
    '--',
  ]);
  return output
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\0'))
    .filter(([, subject]) => subject?.startsWith(prefix))
    .map(([sha]) => sha!);
}

function resolvePr(root: string, pr: number): { commit: string; foundOn: 'HEAD' | 'origin/main' } {
  for (const ref of ['HEAD', 'refs/remotes/origin/main'] as const) {
    const found = findPrMerge(root, ref, pr);
    if (!found || found.length === 0) continue;
    if (found.length > 1) {
      throw new DeploymentTargetAmbiguousError(`PR #${pr} has more than one merge commit`, found);
    }
    return { commit: found[0]!, foundOn: ref === 'HEAD' ? 'HEAD' : 'origin/main' };
  }
  throw new DeploymentTargetNotFoundError(
    `No merge commit titled "Merge pull request #${pr} from" on the running checkout or origin/main`,
    'pr',
  );
}

function containmentCheck(root: string, commit: string): (build: string | null) => boolean {
  const answers = new Map<string, boolean>();
  return (build) => {
    if (build === null) return false;
    let answer = answers.get(build);
    if (answer === undefined) {
      answer = isAncestor(root, commit, build);
      answers.set(build, answer);
    }
    return answer;
  };
}

export function firstBuildStartWith(
  root: string,
  commit: string,
  newestFirst: readonly BuildStartRecord[],
): { record: BuildStartRecord | null; complete: boolean } {
  const contains = containmentCheck(root, commit);
  let index = -1;
  for (let i = newestFirst.length - 1; i >= 0; i--) {
    if (contains(newestFirst[i]!.commit)) {
      index = i;
      break;
    }
  }
  if (index < 0) return { record: null, complete: false };
  const record = newestFirst[index]!;
  if (index < newestFirst.length - 1) return { record, complete: true };
  if (record.previousCommit !== null && !contains(record.previousCommit)) return { record, complete: true };
  return { record, complete: false };
}

function describeTarget(
  root: string,
  query: { pr: number | null; revision: string | null },
  starts: readonly BuildStartRecord[],
): DeploymentTarget {
  let commit: string;
  let foundOn: DeploymentTarget['foundOn'] = null;
  if (query.pr !== null) {
    ({ commit, foundOn } = resolvePr(root, query.pr));
  } else {
    const resolved = resolveCommit(root, query.revision!);
    if (resolved === null) {
      throw new DeploymentTargetNotFoundError(
        `Revision ${query.revision} names no single commit in the running checkout`,
        'revision',
      );
    }
    commit = resolved;
  }
  const [subject, committedAt] = runGit(root, ['show', '-s', '--format=%s%x00%cI', commit]).split('\0');

  let inRunningBuild: boolean | null;
  let match: DeploymentMatch | null = null;
  let landingCommit: string | null = null;
  const build = readBuildRevision(root);
  if (build.commit === null) {
    inRunningBuild = null;
  } else if (isAncestor(root, commit, build.commit)) {
    inRunningBuild = true;
    match = 'build';
    landingCommit = commit;
  } else if (runningBuildContains(root, commit)) {
    inRunningBuild = true;
    match = 'skipped-restart';
    landingCommit = commit;
  } else {
    const landing = runningBuildLanding(root, commit);
    inRunningBuild = landing !== null;
    if (landing) {
      match = landing.match;
      landingCommit = landing.commit;
    }
  }

  let firstBuildStart: BuildStartRecord | null = null;
  let firstBuildStartComplete = true;
  if (landingCommit !== null) {
    const first = firstBuildStartWith(root, landingCommit, starts);
    firstBuildStart = first.record;
    firstBuildStartComplete = first.complete;
  }
  return {
    pr: query.pr,
    revision: query.revision,
    commit,
    subject: subject ?? '',
    committedAt: committedAt ?? '',
    foundOn,
    inRunningBuild,
    match,
    landingCommit,
    firstBuildStart,
    firstBuildStartComplete,
  };
}

export function queryDeployments(root: string, params: URLSearchParams, now: number = Date.now()): DeploymentsResponse {
  const limit = parseLimit(params.get('limit'));
  const prRaw = params.get('pr');
  const revisionRaw = params.get('revision');
  if (prRaw !== null && revisionRaw !== null) throw new InvalidQueryError('pass pr or revision, not both');
  const pr = prRaw === null ? null : parsePr(prRaw);
  const revision = revisionRaw === null ? null : parseRevision(revisionRaw);

  const starts = buildStarts();
  const build = readBuildRevision(root);
  const checkoutHead = resolveCommit(root, 'HEAD');
  const processStartedAt = new Date(now - process.uptime() * 1000).toISOString();
  const response: DeploymentsResponse = {
    running: {
      commit: build.commit,
      commitError: build.error,
      checkoutHead,
      pid: process.pid,
      processStartedAt,
      buildStart: starts.find((start) => start.pid === process.pid && start.startedAt >= processStartedAt) ?? null,
    },
    builds: starts.slice(0, limit),
    limit,
    hasMore: starts.length > limit,
    retentionDays: RUNTIME_EVENTS_RETENTION_DAYS,
    historyStart: new Date(now - RUNTIME_EVENTS_RETENTION_DAYS * DAY_MS).toISOString(),
    historyComplete: false,
  };
  if (pr !== null || revision !== null) response.target = describeTarget(root, { pr, revision }, starts);
  return response;
}
