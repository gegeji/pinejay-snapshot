import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type Database from 'better-sqlite3';
import type { IssueGroupView } from '../../core/runtime-board/types-v2.js';
import { reviewVerdicts, type ReviewVerdict, type WorkItem, type WorkItemReviewBasis } from '../development/types.js';

export const WORK_REVIEW_DAILY_LIMIT = 10;
export const WORK_REVIEW_INTERVAL_MS = 15 * 60000;
export const WORK_REVIEW_RETRY_MS = 86400000;
export const WORK_REVIEW_DEADLINE_MS = 600000;
const CLOSED: WorkItem['status'][] = ['done', 'withdrawn', 'absorbed'];
const REVIEWED_KINDS: WorkItem['kind'][] = ['bug', 'debt'];
export const WORK_REVIEW_HISTORY_COMMITS = 20;
export const WORK_REVIEW_HISTORY_PATHS = 40;
const HISTORY_SUBJECT_LIMIT = 200;

export interface WorkReviewRun {
  id: string;
  item_id: string;
  started_at: string;
  finished_at: string | null;
  task_finished_at: string | null;
  status: 'running' | 'completed' | 'failed';
  session_id: string | null;
  task_id: string | null;
  bundle_json: string;
  verdict: ReviewVerdict | null;
  error: string | null;
}

export interface WorkReviewBundle {
  item: Pick<WorkItem, 'id' | 'title' | 'kind' | 'module' | 'purpose' | 'impact' | 'description' | 'createdAt'> & {
    moduleKey: string | null;
    acceptance: string[];
  };
  revision: string;
  openItems: Array<Pick<WorkItem, 'id' | 'title' | 'kind' | 'module' | 'status'>>;
  firingIssues: Array<Pick<IssueGroupView, 'issueKey' | 'title' | 'peakSeverity' | 'lastSeenAt' | 'latestEventId'>>;
  history?: WorkReviewHistory[];
}

export interface WorkReviewCommit {
  commit: string;
  date: string;
  subject: string;
}
export interface WorkReviewHistory {
  path: string;
  commits: WorkReviewCommit[];
}

export interface WorkReviewConclusion {
  verdict: ReviewVerdict;
  summary: string;
  evidence: string[];
  duplicateOf?: string;
  basis?: WorkItemReviewBasis;
}

export function selectWorkReviewCandidate(
  db: Database.Database,
  items: readonly WorkItem[],
  now: Date,
): WorkItem | null {
  const waiting = new Set(
    (
      db
        .prepare('SELECT item_id FROM work_item_reviews WHERE task_finished_at IS NULL OR started_at>?')
        .all(new Date(+now - WORK_REVIEW_RETRY_MS).toISOString()) as Array<{ item_id: string }>
    ).map((row) => row.item_id),
  );
  return (
    items
      .filter(
        (item) =>
          REVIEWED_KINDS.includes(item.kind) && !item.review && !CLOSED.includes(item.status) && !waiting.has(item.id),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0] ?? null
  );
}

export function workReviewLimit(db: Database.Database, now: Date): 'running' | 'daily_limit' | 'interval' | null {
  if (db.prepare('SELECT 1 FROM work_item_reviews WHERE task_finished_at IS NULL').get()) return 'running';
  const day = now.toISOString().slice(0, 10);
  const { n } = db.prepare('SELECT count(*) AS n FROM work_item_reviews WHERE started_at>=?').get(day) as { n: number };
  if (n >= WORK_REVIEW_DAILY_LIMIT) return 'daily_limit';
  const last = db.prepare('SELECT max(started_at) AS at FROM work_item_reviews').get() as { at: string | null };
  if (last.at && +now - Date.parse(last.at) < WORK_REVIEW_INTERVAL_MS) return 'interval';
  return null;
}

export function buildWorkReviewBundle(
  item: WorkItem,
  openItems: readonly WorkItem[],
  firingIssues: readonly IssueGroupView[],
  revision: string,
): WorkReviewBundle {
  return {
    item: {
      id: item.id,
      title: item.title,
      kind: item.kind,
      module: item.module,
      moduleKey: item.moduleKey ?? null,
      purpose: item.purpose,
      impact: item.impact,
      description: item.description,
      acceptance: item.acceptance.map((condition) => condition.text),
      createdAt: item.createdAt,
    },
    revision,
    openItems: openItems
      .filter((other) => other.id !== item.id && other.kind !== 'mainline' && !CLOSED.includes(other.status))
      .map(({ id, title, kind, module, status }) => ({ id, title, kind, module, status })),
    firingIssues: firingIssues.slice(0, 30).map(({ issueKey, title, peakSeverity, lastSeenAt, latestEventId }) => ({
      issueKey,
      title,
      peakSeverity,
      lastSeenAt,
      latestEventId,
    })),
  };
}

export function beginWorkReview(db: Database.Database, bundle: WorkReviewBundle, now: Date): WorkReviewRun {
  return db
    .transaction(() => {
      const blocked = workReviewLimit(db, now);
      if (blocked) throw new Error(blocked);
      const id = randomUUID();
      db.prepare(
        "INSERT INTO work_item_reviews(id,item_id,started_at,status,bundle_json) VALUES (?,?,?,'running',?)",
      ).run(id, bundle.item.id, now.toISOString(), JSON.stringify(bundle));
      return db.prepare('SELECT * FROM work_item_reviews WHERE id=?').get(id) as WorkReviewRun;
    })
    .immediate();
}

export function finishWorkReviewTask(db: Database.Database, id: string, now: Date): void {
  db.prepare('UPDATE work_item_reviews SET task_finished_at=? WHERE id=? AND task_finished_at IS NULL').run(
    now.toISOString(),
    id,
  );
}

export function failWorkReview(db: Database.Database, id: string, error: string, now: Date): void {
  db.prepare(
    "UPDATE work_item_reviews SET status='failed',finished_at=?,task_finished_at=coalesce(task_finished_at,?),error=? WHERE id=? AND status='running'",
  ).run(now.toISOString(), now.toISOString(), error, id);
}

export function completeWorkReview(db: Database.Database, id: string, verdict: ReviewVerdict, now: Date): void {
  const result = db
    .prepare("UPDATE work_item_reviews SET status='completed',finished_at=?,verdict=? WHERE id=? AND status='running'")
    .run(now.toISOString(), verdict, id);
  if (result.changes !== 1) throw new Error('Review is no longer running');
}

export function workReviewExpired(run: WorkReviewRun, now: Date): boolean {
  return run.status !== 'running' || +now - Date.parse(run.started_at) >= WORK_REVIEW_DEADLINE_MS;
}

export function historyPath(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 300) throw new Error('Invalid history path');
  const segments = value.split('/');
  if (
    path.isAbsolute(value) ||
    value.startsWith('-') ||
    value.includes('\\') ||
    [...value].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f) ||
    segments.some((segment) => !segment || segment === '.' || segment === '..')
  )
    throw new Error('Invalid history path');
  return value;
}

const execFileAsync = promisify(execFile);
export async function fileHistory(repository: string, revision: string, file: string): Promise<WorkReviewCommit[]> {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('Invalid review revision');
  const { stdout: output } = await execFileAsync(
    'git',
    [
      '--literal-pathspecs',
      'log',
      `--max-count=${WORK_REVIEW_HISTORY_COMMITS}`,
      '--no-show-signature',
      '--format=%H%x09%cI%x09%s',
      revision,
      '--',
      historyPath(file),
    ],
    { cwd: repository, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 },
  );
  return output
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [commit, date, ...subject] = line.split('\t');
      return {
        commit,
        date: new Date(date).toISOString(),
        subject: Array.from(subject.join('\t')).slice(0, HISTORY_SUBJECT_LIMIT).join(''),
      };
    });
}

export function withHistory(bundle: WorkReviewBundle, entry: WorkReviewHistory): WorkReviewBundle {
  const others = (bundle.history ?? []).filter((known) => known.path !== entry.path);
  if (others.length >= WORK_REVIEW_HISTORY_PATHS)
    throw new Error(`At most ${WORK_REVIEW_HISTORY_PATHS} paths of history per review`);
  return { ...bundle, history: [...others, entry] };
}

function listedCommit(bundle: WorkReviewBundle, ref: string): boolean {
  if (!/^[a-f0-9]{7,40}$/.test(ref)) return false;
  const matches = new Set(
    (bundle.history ?? []).flatMap((entry) => entry.commits.map((c) => c.commit)).filter((c) => c.startsWith(ref)),
  );
  return matches.size === 1;
}

function listedPath(bundle: WorkReviewBundle, file: string): boolean {
  return (bundle.history ?? []).some((entry) => entry.path === file && entry.commits.length > 0);
}

function sourceFile(directory: string, file: string): boolean {
  if (!file || path.isAbsolute(file) || file.split('/').includes('..') || file.includes('\\')) return false;
  const joined = path.join(directory, file);
  if (!fs.existsSync(joined)) return false;
  const resolved = fs.realpathSync(joined);
  return resolved.startsWith(fs.realpathSync(directory) + path.sep) && fs.statSync(resolved).isFile();
}

const firstRef = (entry: string) => entry.trim().split(/\s+/, 1)[0];
const pathOf = (ref: string) => /^(.+?)(?::\d+(?:-\d+)?)?$/.exec(ref)![1];
function note(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || Array.from(value).length > 300)
    throw new Error(`${field} must be nonempty text of at most 300 characters`);
  return value.trim();
}

function staleBasis(value: unknown, bundle: WorkReviewBundle, sourceDir: string): WorkItemReviewBasis {
  const missing = 'stale needs basis {symptom, origin, fix}; without all three, submit needs-repro instead';
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(missing);
  const x = value as Record<string, unknown>;
  for (const field of ['symptom', 'origin', 'fix'])
    if (typeof x[field] !== 'string' || !x[field].trim()) throw new Error(`${missing}: basis.${field} is empty`);
  const basis = {
    symptom: note(x.symptom, 'basis.symptom'),
    origin: note(x.origin, 'basis.origin'),
    fix: note(x.fix, 'basis.fix'),
  };
  const origin = pathOf(firstRef(basis.origin));
  if (!sourceFile(sourceDir, origin) && !listedPath(bundle, origin))
    throw new Error(
      `basis.origin must start with a source path in the deployed snapshot or a path whose history you read: ${origin}`,
    );
  const fix = firstRef(basis.fix);
  if (!listedCommit(bundle, fix) && !sourceFile(sourceDir, pathOf(fix)))
    throw new Error(
      `basis.fix must start with a commit from the history you read or a source path in the deployed snapshot: ${fix}`,
    );
  return basis;
}

export function validateWorkReview(value: unknown, bundle: WorkReviewBundle, sourceDir: string): WorkReviewConclusion {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object');
  const x = value as Record<string, unknown>;
  if (x.itemId !== bundle.item.id) throw new Error('itemId does not match this review');
  if (!reviewVerdicts.includes(x.verdict as ReviewVerdict))
    throw new Error(`verdict must be one of ${reviewVerdicts.join(', ')}`);
  const verdict = x.verdict as ReviewVerdict;
  if (typeof x.summary !== 'string' || !x.summary.trim() || Array.from(x.summary).length > 400)
    throw new Error('summary must be nonempty text of at most 400 characters');
  if (!Array.isArray(x.evidence) || !x.evidence.length || x.evidence.length > 20)
    throw new Error('evidence must list 1 to 20 entries');
  const refs = new Set([
    ...bundle.firingIssues.flatMap((issue) => [issue.issueKey, issue.latestEventId]),
    ...bundle.openItems.map((item) => item.id),
  ]);
  for (const entry of x.evidence) {
    if (typeof entry !== 'string' || !entry.trim() || Array.from(entry).length > 300)
      throw new Error('Each evidence entry is nonempty text of at most 300 characters');
    const ref = firstRef(entry);
    if (!refs.has(ref) && !listedCommit(bundle, ref) && !sourceFile(sourceDir, pathOf(ref)))
      throw new Error(
        `Evidence must start with a source path in the deployed snapshot, a commit from the history you read, a firing problem key or event id, or an open item id: ${ref}`,
      );
  }
  if (verdict !== 'stale' && x.basis !== undefined) throw new Error('basis applies only to stale');
  const basis = verdict === 'stale' ? staleBasis(x.basis, bundle, sourceDir) : undefined;
  if (verdict === 'duplicate-candidate') {
    if (typeof x.duplicateOf !== 'string' || !bundle.openItems.some((item) => item.id === x.duplicateOf))
      throw new Error('duplicateOf must be the id of another open item in bundle.openItems');
  } else if (x.duplicateOf !== undefined) throw new Error('duplicateOf applies only to duplicate-candidate');
  return {
    verdict,
    summary: x.summary.trim(),
    evidence: (x.evidence as string[]).map((entry) => entry.trim()),
    ...(verdict === 'duplicate-candidate' ? { duplicateOf: x.duplicateOf as string } : {}),
    ...(basis ? { basis } : {}),
  };
}
