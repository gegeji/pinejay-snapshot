import { z } from 'zod';

import { getDb } from '../../shared/db/connection.js';
import { REVIEW_ATTRIBUTIONS, REVIEW_KINDS, type ReviewAttribution, type ReviewKind } from './review-ledger.js';
import type { HermesInputCounts } from './types.js';

export const REVIEW_TRAIL_RETENTION_DAYS = 90;

export type ReviewRunStatus = 'running' | 'submitted' | 'incomplete' | 'prepare_failed' | 'legacy';

export const CANDIDATE_OUTCOMES = ['submitted', 'insufficient_evidence', 'already_in_ledger', 'silent'] as const;
export type CandidateOutcome = (typeof CANDIDATE_OUTCOMES)[number];

export const REVIEW_READ_TOOLS = ['review_bundle_section', 'review_thread_messages'] as const;
export type ReviewReadTool = (typeof REVIEW_READ_TOOLS)[number];

export interface ReviewRunSection {
  readonly name: string;
  readonly lines: number;
  readonly state: 'ok' | 'omission' | 'error';
}

export interface ReviewRunThread {
  readonly threadId: string;
  readonly source: string;
  readonly title: string;
  readonly messages: number;
  readonly firstAt: string;
  readonly lastAt: string;
}

export interface ReviewRunInput {
  readonly weekday: string;
  readonly timezone: string;
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly counts: HermesInputCounts;
  readonly gammaSources: number;
  readonly sections: readonly ReviewRunSection[];
  readonly threads: readonly ReviewRunThread[];
  readonly digestMissing: string | null;
}

export interface ReviewCandidate {
  readonly category: ReviewKind;
  readonly attribution: ReviewAttribution | null;
  readonly patternKey: string;
  readonly title: string;
  readonly threads: readonly string[];
  readonly outcome: CandidateOutcome;
  readonly reason: string | null;
}

export interface ReviewJudgment {
  readonly candidates: readonly ReviewCandidate[];
}

export interface ReviewRun {
  readonly runId: string;
  readonly sessionId: string | null;
  readonly taskId: string | null;
  readonly dueAt: string | null;
  readonly startedAt: string;
  readonly status: ReviewRunStatus;
  readonly input: ReviewRunInput | null;
  readonly bundleSha256: string | null;
  readonly digestSha256: string | null;
  readonly judgment: ReviewJudgment | null;
  readonly conclusion: string | null;
  readonly submittedAt: string | null;
  readonly settledAt: string | null;
  readonly incompleteReason: string | null;
}

export interface ReviewRead {
  readonly id: number;
  readonly runId: string;
  readonly at: string;
  readonly tool: ReviewReadTool;
  readonly params: Readonly<Record<string, unknown>>;
  readonly target: string | null;
  readonly threadId: string | null;
  readonly rows: number;
  readonly truncated: boolean;
  readonly error: string | null;
}

interface RunRow {
  run_id: string;
  session_id: string | null;
  task_id: string | null;
  due_at: string | null;
  started_at: string;
  status: ReviewRunStatus;
  input_json: string | null;
  bundle_sha256: string | null;
  digest_sha256: string | null;
  judgment_json: string | null;
  conclusion: string | null;
  submitted_at: string | null;
  settled_at: string | null;
  incomplete_reason: string | null;
}

interface ReadRow {
  id: number;
  run_id: string;
  at: string;
  tool: ReviewReadTool;
  params_json: string;
  target: string | null;
  thread_id: string | null;
  rows_returned: number;
  truncated: number;
  error: string | null;
}

const runInput: z.ZodType<ReviewRunInput> = z.object({
  weekday: z.string(),
  timezone: z.string(),
  windowStart: z.string(),
  windowEnd: z.string(),
  counts: z.object({
    chronicle_statements: z.number(),
    chronicle_occurrences: z.number(),
    feed_briefings: z.number(),
    session_threads: z.number(),
    review_items: z.number(),
  }),
  gammaSources: z.number(),
  sections: z.array(z.object({ name: z.string(), lines: z.number(), state: z.enum(['ok', 'omission', 'error']) })),
  threads: z.array(
    z.object({
      threadId: z.string(),
      source: z.string(),
      title: z.string(),
      messages: z.number(),
      firstAt: z.string(),
      lastAt: z.string(),
    }),
  ),
  digestMissing: z.string().nullable(),
});

const judgment: z.ZodType<ReviewJudgment> = z.object({
  candidates: z.array(
    z.object({
      category: z.enum(REVIEW_KINDS),
      attribution: z.enum(REVIEW_ATTRIBUTIONS).nullable(),
      patternKey: z.string(),
      title: z.string(),
      threads: z.array(z.string()),
      outcome: z.enum(CANDIDATE_OUTCOMES),
      reason: z.string().nullable(),
    }),
  ),
});

const readParams = z.record(z.string(), z.unknown());

function parseJson<Schema extends z.ZodType>(text: string | null, schema: Schema): z.output<Schema> | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const decoded = schema.safeParse(value);
  return decoded.success ? decoded.data : null;
}

function runFromRow(row: RunRow): ReviewRun {
  return {
    runId: row.run_id,
    sessionId: row.session_id,
    taskId: row.task_id,
    dueAt: row.due_at,
    startedAt: row.started_at,
    status: row.status,
    input: parseJson(row.input_json, runInput),
    bundleSha256: row.bundle_sha256,
    digestSha256: row.digest_sha256,
    judgment: parseJson(row.judgment_json, judgment),
    conclusion: row.conclusion,
    submittedAt: row.submitted_at,
    settledAt: row.settled_at,
    incompleteReason: row.incomplete_reason,
  };
}

function readFromRow(row: ReadRow): ReviewRead {
  return {
    id: row.id,
    runId: row.run_id,
    at: row.at,
    tool: row.tool,
    params: parseJson(row.params_json, readParams) ?? {},
    target: row.target,
    threadId: row.thread_id,
    rows: row.rows_returned,
    truncated: row.truncated === 1,
    error: row.error,
  };
}

export interface NewReviewRun {
  readonly runId: string;
  readonly sessionId: string | null;
  readonly taskId: string | null;
  readonly dueAt: string | null;
  readonly startedAt: string;
  readonly status: 'running' | 'prepare_failed';
  readonly input: ReviewRunInput | null;
  readonly bundleSha256: string | null;
  readonly digestSha256: string | null;
  readonly incompleteReason: string | null;
}

export function insertReviewRun(run: NewReviewRun): boolean {
  return (
    getDb()
      .prepare(
        `INSERT OR IGNORE INTO hermes_review_runs
           (run_id, session_id, task_id, due_at, started_at, status, input_json, bundle_sha256, digest_sha256,
            incomplete_reason, settled_at)
         VALUES (@runId, @sessionId, @taskId, @dueAt, @startedAt, @status, @inputJson, @bundleSha256, @digestSha256,
            @incompleteReason, @settledAt)`,
      )
      .run({
        ...run,
        inputJson: run.input ? JSON.stringify(run.input) : null,
        settledAt: run.status === 'prepare_failed' ? run.startedAt : null,
      }).changes > 0
  );
}

export function getReviewRun(runId: string): ReviewRun | null {
  const row = getDb().prepare('SELECT * FROM hermes_review_runs WHERE run_id = ?').get(runId) as RunRow | undefined;
  return row ? runFromRow(row) : null;
}

export function listReviewRuns(sinceIso: string, limit = 200): ReviewRun[] {
  return (
    getDb()
      .prepare(`SELECT * FROM hermes_review_runs WHERE started_at >= ? ORDER BY started_at DESC, run_id DESC LIMIT ?`)
      .all(sinceIso, limit) as RunRow[]
  ).map(runFromRow);
}

export function listUnsettledReviewRuns(sessionId: string): ReviewRun[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM hermes_review_runs
          WHERE session_id = ? AND settled_at IS NULL AND status IN ('running', 'submitted')
          ORDER BY started_at`,
      )
      .all(sessionId) as RunRow[]
  ).map(runFromRow);
}

export function settleReviewRun(runId: string, at: string, incompleteReason: string): void {
  getDb()
    .prepare(
      `UPDATE hermes_review_runs
          SET settled_at = @at,
              status = CASE status WHEN 'running' THEN 'incomplete' ELSE status END,
              incomplete_reason = CASE status WHEN 'running' THEN @reason ELSE incomplete_reason END
        WHERE run_id = @runId AND settled_at IS NULL`,
    )
    .run({ runId, at, reason: incompleteReason });
}

export function saveReviewJudgment(runId: string, judgment: ReviewJudgment, conclusion: string, at: string): boolean {
  return (
    getDb()
      .prepare(
        `UPDATE hermes_review_runs
            SET status = 'submitted', judgment_json = ?, conclusion = ?, submitted_at = ?
          WHERE run_id = ? AND status = 'running' AND settled_at IS NULL`,
      )
      .run(JSON.stringify(judgment), conclusion, at, runId).changes > 0
  );
}

export interface NewReviewRead {
  readonly runId: string;
  readonly at: string;
  readonly tool: ReviewReadTool;
  readonly params: Readonly<Record<string, unknown>>;
  readonly target: string | null;
  readonly threadId: string | null;
  readonly rows: number;
  readonly truncated: boolean;
  readonly error: string | null;
}

export function recordReviewRead(read: NewReviewRead): void {
  getDb()
    .prepare(
      `INSERT INTO hermes_review_reads
         (run_id, at, tool, params_json, target, thread_id, rows_returned, truncated, error)
       VALUES (@runId, @at, @tool, @paramsJson, @target, @threadId, @rows, @truncated, @error)`,
    )
    .run({ ...read, paramsJson: JSON.stringify(read.params), truncated: read.truncated ? 1 : 0 });
}

export function listReviewReads(runId: string): ReviewRead[] {
  return (
    getDb().prepare('SELECT * FROM hermes_review_reads WHERE run_id = ? ORDER BY at, id').all(runId) as ReadRow[]
  ).map(readFromRow);
}

export function readThreadIds(runId: string): Set<string> {
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT thread_id FROM hermes_review_reads
        WHERE run_id = ? AND tool = 'review_thread_messages' AND thread_id IS NOT NULL AND error IS NULL
          AND rows_returned > 0`,
    )
    .all(runId) as Array<{ thread_id: string }>;
  return new Set(rows.map((row) => row.thread_id));
}

export function summarizeReviewReads(runIds: readonly string[]): Map<string, { reads: number; threads: number }> {
  const out = new Map<string, { reads: number; threads: number }>();
  if (runIds.length === 0) return out;
  const rows = getDb()
    .prepare(
      `SELECT run_id, COUNT(*) AS reads,
              COUNT(DISTINCT CASE WHEN tool = 'review_thread_messages' AND error IS NULL THEN thread_id END) AS threads
         FROM hermes_review_reads
        WHERE run_id IN (${runIds.map(() => '?').join(',')})
        GROUP BY run_id`,
    )
    .all(...runIds) as Array<{ run_id: string; reads: number; threads: number }>;
  for (const row of rows) out.set(row.run_id, { reads: row.reads, threads: row.threads });
  return out;
}

export function pruneReviewRuns(beforeIso: string): number {
  return getDb().prepare('DELETE FROM hermes_review_runs WHERE started_at < ?').run(beforeIso).changes;
}

export function markReviewRunPrepareFailed(runId: string, taskId: string, reason: string, at: string): void {
  getDb()
    .prepare(
      `UPDATE hermes_review_runs
          SET status = 'prepare_failed', incomplete_reason = ?, settled_at = ?
        WHERE run_id = ? AND task_id = ? AND status = 'running'`,
    )
    .run(reason, at, runId, taskId);
}
