import {
  SDK_ERROR_CLASSIFICATIONS,
  type SdkErrorClassification,
} from '../../shared/contracts/shared/runtime-event-kinds.js';
import { getDb } from '../../shared/db/connection.js';
import { getReviewRun, type ReviewRun } from '../../shared/db/review-runs.js';
import {
  recordReviewSnapshotFailure,
  type ReviewRetryWriteFailureClass,
} from '../../shared/db/review-snapshot-retries.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { log } from '../../shared/log.js';

export const REVIEW_REPORT_DEADLINE_MS = 60 * 60 * 1000;

export const ABANDONED_EVENT_WINDOW_MS = 24 * 60 * 60 * 1000;

export function wasClosedWithoutReport(runId: string): boolean {
  const row = getDb().prepare('SELECT closed_without_report_at FROM review_runs WHERE id = ?').get(runId) as
    { closed_without_report_at: string | null } | undefined;
  return Boolean(row?.closed_without_report_at);
}

export function writeRunReportJson(runId: string, report: unknown): void {
  getDb().prepare('UPDATE review_runs SET report_json = ? WHERE id = ?').run(JSON.stringify(report), runId);
}

export function readRunReportJson(runId: string): unknown {
  const row = getDb().prepare('SELECT report_json FROM review_runs WHERE id = ?').get(runId) as
    { report_json: string | null } | undefined;
  return row?.report_json ? (JSON.parse(row.report_json) as unknown) : null;
}

const KNOWN_CLASSIFICATIONS: ReadonlySet<string> = new Set(SDK_ERROR_CLASSIFICATIONS);

export function failureClassification(value: unknown): SdkErrorClassification {
  return typeof value === 'string' && KNOWN_CLASSIFICATIONS.has(value) ? (value as SdkErrorClassification) : 'unknown';
}

export function reviewAuthFailureHint(
  errorMessage: string | undefined,
  provider = 'unknown-provider',
  classification?: SdkErrorClassification,
): string | null {
  if (
    classification !== 'auth' &&
    !/not logged in|please run \/login|invalid authentication|unauthorized|\b401\b/i.test(errorMessage ?? '')
  ) {
    return null;
  }
  return `Review fork auth failed for ${provider}: refresh that provider's configured credential.`;
}

export interface RunFailure {
  readonly status: 'failed' | 'timeout';
  readonly error: string;
  readonly provider?: string;
  readonly classification?: SdkErrorClassification;
  readonly occurredAt?: string;
}

export function recordRunFailureEvent(run: ReviewRun, failure: RunFailure): void {
  const provider = failure.provider ?? run.provider ?? undefined;
  const classification = failure.classification ?? 'unknown';
  const authHint = reviewAuthFailureHint(failure.error, provider, classification);
  recordRuntimeEvent({
    severity: authHint ? 'critical' : 'error',
    summary: authHint ?? (failure.status === 'timeout' ? 'Review fork timed out' : 'Review fork failed'),
    agentGroupId: run.agentGroupId,
    sessionId: run.sessionId,
    ...(failure.occurredAt ? { occurredAt: failure.occurredAt } : {}),
    detail: {
      kind: 'agent.review-fork-failed',
      reviewRunId: run.id,
      pin: run.sessionId,
      errorMessage: failure.error,
      status: failure.status,
      provider,
      classification,
    },
  });
}

export function recordRunSnapshotFailure(
  run: ReviewRun,
  failureClass: ReviewRetryWriteFailureClass,
  error: string | null,
): void {
  recordReviewSnapshotFailure({
    sessionId: run.sessionId,
    snapshotSeq: run.snapshotSeq,
    failureClass,
    error,
  });
}

export function closeRunWithoutReport(
  run: ReviewRun,
  input: { status: 'failed' | 'timeout'; error: string; now: Date; recordEvent: boolean },
): boolean {
  const at = input.now.toISOString();
  const changed = getDb()
    .prepare(
      `UPDATE review_runs
          SET status = ?, verdict = 'failed', error = ?, completed_at = ?, updated_at = ?,
              closed_without_report_at = ?
        WHERE id = ? AND status IN ('dispatched', 'running') AND report_message_id IS NULL`,
    )
    .run(input.status, input.error, at, at, at, run.id).changes;
  if (changed === 0) return false;
  if (input.recordEvent) {
    recordRunFailureEvent(getReviewRun(run.id) ?? run, { status: input.status, error: input.error });
  }
  return true;
}

export function settleAbandonedRuns(now: Date): ReviewRun[] {
  const createdBefore = new Date(now.getTime() - REVIEW_REPORT_DEADLINE_MS).toISOString();
  const error = `no review-report within ${REVIEW_REPORT_DEADLINE_MS / 60_000} minutes of dispatch`;
  const candidates = getDb()
    .prepare(
      `SELECT id FROM review_runs
        WHERE status IN ('dispatched', 'running') AND report_message_id IS NULL AND created_at < ?
        ORDER BY created_at`,
    )
    .all(createdBefore) as Array<{ id: string }>;
  const closed: ReviewRun[] = [];
  for (const { id } of candidates) {
    const run = getReviewRun(id);
    if (!run) continue;
    const recent = now.getTime() - Date.parse(run.createdAt) <= ABANDONED_EVENT_WINDOW_MS;
    if (!closeRunWithoutReport(run, { status: 'timeout', error, now, recordEvent: recent })) continue;
    recordRunSnapshotFailure(run, 'timeout', error);
    if (!recent) log.info('Closed an old retrospective run without a report', { reviewRunId: run.id });
    closed.push(getReviewRun(id)!);
  }
  return closed;
}
