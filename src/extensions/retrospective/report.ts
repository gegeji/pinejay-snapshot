import type { OutboundKindHandler, OutboundKindRow, OutboundKindContext } from '../../shared/contracts/host-service.js';
import type { WithSessionInboundDb } from '../../shared/contracts/host-service.js';
import { getDb } from '../../shared/db/connection.js';
import {
  getReviewRun,
  ReviewReportConflictError,
  settleReviewRunByReportMessageId,
  type ReviewRun,
} from '../../shared/db/review-runs.js';
import {
  clearReviewSnapshotRetry,
  type ReviewRetryWriteFailureClass,
} from '../../shared/db/review-snapshot-retries.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { cancelDelivery, markDelivered } from '../../shared/db/session-db.js';
import { advanceSessionReviewAnalysis } from '../../shared/db/sessions.js';
import { cacheTokensFromUsageJson } from '../../shared/db/usage-breakdown.js';
import { insertUsageTurn } from '../../shared/db/usage-turns.js';
import { log } from '../../shared/log.js';
import { admitSuggestions, type AdmissionResult, type MessageLookup, type SuggestionCandidate } from './admission.js';
import { withSessionMessageLookup } from './message-lookup.js';
import {
  failureClassification,
  recordRunFailureEvent,
  recordRunSnapshotFailure,
  wasClosedWithoutReport,
  writeRunReportJson,
} from './run-ledger.js';
import { createSuggestion, type SuggestionCategory, type SuggestionSkill } from './suggestions.js';

export const REVIEW_REPORT_KIND = 'review-report';

export const REVIEW_REPORT_CATEGORIES: readonly SuggestionCategory[] = ['fact', 'preference', 'procedure', 'behavior'];

const MAX_HANDLER_ATTEMPTS = 5;

const DIAGNOSIS_KINDS = new Set(['code', 'tool', 'instruction', 'knowledge']);

export interface ParsedReport {
  readonly reviewRunId: string | null;
  readonly ok: boolean;
  readonly status: string | null;
  readonly verdict: string | null;
  readonly reason: string | null;
  readonly diagnosis: ReadonlyArray<{ kind: string; summary: string }>;
  readonly suggestions: readonly unknown[];
  readonly provider: string | undefined;
  readonly providerClassification: unknown;
  readonly failureCode: string | null;
  readonly error: string | null;
  readonly usage: Record<string, unknown> | null;
  readonly analyzedThroughSeq: number | null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function seq(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

export function parseReport(content: string): ParsedReport | null {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const diagnosis = Array.isArray(r.diagnosis)
    ? r.diagnosis.flatMap((item) => {
        const d = item as Record<string, unknown> | null;
        const kind = str(d?.kind);
        const summary = str(d?.summary);
        return kind && summary && DIAGNOSIS_KINDS.has(kind) ? [{ kind, summary: summary.trim() }] : [];
      })
    : [];
  return {
    reviewRunId: str(r.reviewRunId)?.trim() ?? null,
    ok: r.ok === true,
    status: str(r.status),
    verdict: str(r.verdict),
    reason: str(r.reason)?.trim() ?? null,
    diagnosis,
    suggestions: Array.isArray(r.suggestions) ? r.suggestions : [],
    provider: str(r.provider) ?? undefined,
    providerClassification: r.providerClassification,
    failureCode: str(r.failureCode),
    error: str(r.error),
    usage:
      r.usage && typeof r.usage === 'object' && !Array.isArray(r.usage) ? (r.usage as Record<string, unknown>) : null,
    analyzedThroughSeq: seq(r.analyzedThroughSeq),
  };
}

export function toCandidate(value: unknown, sessionId: string): SuggestionCandidate {
  const s = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const evidence = Array.isArray(s.evidence)
    ? s.evidence.map((item) => {
        const e = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
        return {
          sessionId,
          messageSeq: typeof e.messageSeq === 'number' ? e.messageSeq : Number.NaN,
          quote: typeof e.quote === 'string' ? e.quote : '',
        };
      })
    : [];
  const rawSkill = s.skill && typeof s.skill === 'object' ? (s.skill as Record<string, unknown>) : null;
  const skill: SuggestionSkill | null = rawSkill
    ? {
        name: typeof rawSkill.name === 'string' ? rawSkill.name.trim() : '',
        description: typeof rawSkill.description === 'string' ? rawSkill.description.trim() : '',
        body: typeof rawSkill.body === 'string' ? rawSkill.body : '',
      }
    : null;
  return {
    category: (typeof s.category === 'string' ? s.category : '') as SuggestionCategory,
    body: typeof s.body === 'string' ? s.body.trim() : '',
    scope: typeof s.scope === 'string' ? s.scope.trim() : '',
    evidence,
    targetId: str(s.supersedes)?.trim() ?? null,
    skill,
  };
}

function successfulVerdict(report: ParsedReport): 'suggest' | 'no_change' | null {
  if (!report.ok || report.status !== 'ok' || !report.reason) return null;
  if (report.verdict === 'no_change') return 'no_change';
  if (report.verdict === 'suggest' && report.suggestions.length > 0) return 'suggest';
  return null;
}

function retryFailureClass(report: ParsedReport | null): ReviewRetryWriteFailureClass {
  switch (report?.failureCode) {
    case 'invalid_result':
      return 'invalid_proposal';
    case 'timeout':
      return 'timeout';
    case 'provider_error':
      return 'provider';
  }
  return report?.status === 'timeout' ? 'timeout' : 'unknown';
}

function recordUsage(run: ReviewRun, report: ParsedReport): void {
  if (!report.usage) return;
  const usage = report.usage;
  const numberOrNull = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  const usageJson = JSON.stringify(usage);
  const cache = cacheTokensFromUsageJson(usageJson);
  insertUsageTurn({
    usage_uuid: `review:${run.id}:analysis`,
    created_at: new Date().toISOString(),
    agent_group_id: run.agentGroupId,
    session_id: run.sessionId,
    turn_id: run.id,
    kind: 'review_fork',
    channel: 'background-review',
    provider: typeof usage.provider === 'string' ? usage.provider : (report.provider ?? run.provider),
    model_id: typeof usage.modelId === 'string' ? usage.modelId : null,
    tokens_in: numberOrNull(usage.tokensIn),
    tokens_out: numberOrNull(usage.tokensOut),
    cache_read_tokens: cache.cacheReadTokens,
    cache_write_tokens: cache.cacheWriteTokens,
    cost_usd: numberOrNull(usage.costUsd),
    cost_estimated: usage.costEstimated === true ? 1 : 0,
    usage_json: usageJson,
  });
}

export interface SuccessOutcome {
  readonly verdict: 'suggest' | 'no_change';
  readonly created: readonly string[];
  readonly duplicates: readonly string[];
  readonly refused: ReadonlyArray<{ index: number; category: string; reason: string; detail: string | null }>;
}

const HOST_ACTOR = { kind: 'host', id: 'retrospective' } as const;

function settleSuccess(
  run: ReviewRun,
  report: ParsedReport,
  verdict: 'suggest' | 'no_change',
  admission: AdmissionResult,
  reportMessageId: string,
): SuccessOutcome | null {
  const db = getDb();
  return db.transaction((): SuccessOutcome | null => {
    const settled = settleReviewRunByReportMessageId({
      runId: run.id,
      reportMessageId,
      status: 'settled',
      verdict,
      provider: report.provider,
      requestedCount: report.suggestions.length,
      stagedCount: 0,
      appliedCount: 0,
      rejectedCount: admission.refused.length,
      reason: report.reason,
    });
    if (settled.replayed) return null;
    const created: string[] = [];
    const duplicates: string[] = [];
    for (const candidate of admission.accepted) {
      const result = createSuggestion({
        agentGroupId: run.agentGroupId,
        runId: run.id,
        category: candidate.category,
        body: candidate.body,
        skill: candidate.skill,
        scope: candidate.scope,
        evidence: candidate.evidence,
        targetId: candidate.targetId,
        actor: HOST_ACTOR,
      });
      (result.outcome === 'created' ? created : duplicates).push(result.suggestion.id);
    }
    db.prepare('UPDATE review_runs SET staged_count = ? WHERE id = ?').run(created.length, run.id);
    const outcome: SuccessOutcome = {
      verdict,
      created,
      duplicates,
      refused: admission.refused.map((item) => ({
        index: item.index,
        category: String(item.candidate.category),
        reason: item.reason,
        detail: item.detail,
      })),
    };
    writeRunReportJson(run.id, {
      diagnosis: report.diagnosis,
      ...outcome,
      analyzedThroughSeq: report.analyzedThroughSeq,
    });
    recordUsage(run, report);
    clearReviewSnapshotRetry(run.sessionId, run.snapshotSeq);
    if (report.analyzedThroughSeq !== null) {
      advanceSessionReviewAnalysis(run.sessionId, Math.min(report.analyzedThroughSeq, run.snapshotSeq));
    }
    return outcome;
  })();
}

function settleFailure(run: ReviewRun, report: ParsedReport | null, reportMessageId: string): boolean {
  const timedOut = report?.status === 'timeout';
  const error = report?.error ?? 'review-report did not contain a successful verdict';
  const db = getDb();
  return db.transaction((): boolean => {
    const settled = settleReviewRunByReportMessageId({
      runId: run.id,
      reportMessageId,
      status: timedOut ? 'timeout' : 'failed',
      verdict: 'failed',
      provider: report?.provider,
      reason: report?.reason,
      error,
    });
    if (settled.replayed) return false;
    if (report) {
      writeRunReportJson(run.id, { diagnosis: report.diagnosis, failureCode: report.failureCode });
      recordUsage(run, report);
    }
    return true;
  })();
}

export interface ReportHandlingDeps {
  readonly withLookup: <T>(agentGroupId: string, sessionId: string, fn: (lookup: MessageLookup) => T) => T;
}

export const defaultReportHandlingDeps: ReportHandlingDeps = { withLookup: withSessionMessageLookup };

export type ReportHandling =
  | { readonly kind: 'untracked' | 'replayed' | 'scope-mismatch' | 'conflict' }
  | { readonly kind: 'settled'; readonly run: ReviewRun; readonly success: SuccessOutcome | null };

export function handleRetrospectiveReport(
  row: Pick<OutboundKindRow, 'id' | 'content'>,
  context: Pick<OutboundKindContext, 'agentGroupId' | 'sessionId'>,
  deps: ReportHandlingDeps = defaultReportHandlingDeps,
): ReportHandling {
  const report = parseReport(row.content);
  const run = report?.reviewRunId ? getReviewRun(report.reviewRunId) : null;
  if (!run) {
    log.warn('Ignoring a review-report without a known run', {
      sessionId: context.sessionId,
      messageId: row.id,
      reviewRunId: report?.reviewRunId,
    });
    return { kind: 'untracked' };
  }
  if (run.sessionId !== context.sessionId || run.agentGroupId !== context.agentGroupId) {
    log.error('review-report names a run of another session', {
      reviewRunId: run.id,
      expected: `${run.agentGroupId}/${run.sessionId}`,
      received: `${context.agentGroupId}/${context.sessionId}`,
      messageId: row.id,
    });
    return { kind: 'scope-mismatch' };
  }
  if (run.reportMessageId === row.id) return { kind: 'replayed' };
  if (run.reportMessageId) {
    log.error('review-report conflicts with the report that already settled its run', {
      reviewRunId: run.id,
      messageId: row.id,
      settledBy: run.reportMessageId,
    });
    return { kind: 'conflict' };
  }

  try {
    const verdict = report ? successfulVerdict(report) : null;
    if (report && verdict) {
      const candidates = report.suggestions.map((value) => toCandidate(value, run.sessionId));
      const admission =
        candidates.length === 0
          ? { accepted: [], refused: [] }
          : deps.withLookup(run.agentGroupId, run.sessionId, (lookup) =>
              admitSuggestions(candidates, lookup, REVIEW_REPORT_CATEGORIES),
            );
      const success = settleSuccess(run, report, verdict, admission, row.id);
      if (!success) return { kind: 'replayed' };
      const settled = getReviewRun(run.id)!;
      recordRuntimeEvent({
        severity: 'info',
        summary:
          verdict === 'suggest'
            ? `Retrospective suggested ${success.created.length} new item(s)`
            : `Retrospective found nothing to suggest: ${report.reason}`,
        agentGroupId: run.agentGroupId,
        sessionId: run.sessionId,
        detail: {
          kind: 'agent.review-fork-completed',
          reviewRunId: run.id,
          status: 'ok',
          verdict,
          provider: report.provider ?? run.provider ?? undefined,
          suggestedCount: report.suggestions.length,
          createdCount: success.created.length,
          duplicateCount: success.duplicates.length,
          refusedCount: success.refused.length,
          diagnosisCount: report.diagnosis.length,
          reason: report.reason ?? undefined,
        },
      });
      return { kind: 'settled', run: settled, success };
    }

    const claimedSuccess = report?.ok === true;
    const failureReport: ParsedReport | null =
      report && claimedSuccess
        ? {
            ...report,
            failureCode: 'invalid_result',
            error: 'review-report did not satisfy the outcome contract',
          }
        : report;
    const alreadyRecorded = wasClosedWithoutReport(run.id);
    if (!settleFailure(run, failureReport, row.id)) return { kind: 'replayed' };
    const settled = getReviewRun(run.id)!;
    if (!alreadyRecorded) {
      const error = failureReport?.error ?? 'review-report did not contain a successful verdict';
      recordRunSnapshotFailure(settled, retryFailureClass(failureReport), error);
      recordRunFailureEvent(run, {
        status: failureReport?.status === 'timeout' ? 'timeout' : 'failed',
        error,
        provider: failureReport?.provider,
        classification: failureClassification(failureReport?.providerClassification),
      });
    }
    return { kind: 'settled', run: settled, success: null };
  } catch (err) {
    if (err instanceof ReviewReportConflictError) return { kind: 'conflict' };
    throw err;
  }
}

async function settleRow(
  row: OutboundKindRow,
  handling: ReportHandling,
  withInboundDb: WithSessionInboundDb,
): Promise<void> {
  if (handling.kind === 'scope-mismatch' || handling.kind === 'conflict') {
    await withInboundDb((inDb) => cancelDelivery(inDb, row.id, `review-report ${handling.kind}`));
    return;
  }
  await withInboundDb((inDb) => markDelivered(inDb, row.id, null));
}

export function retrospectiveReportKind(deps: ReportHandlingDeps = defaultReportHandlingDeps): OutboundKindHandler {
  return {
    kind: REVIEW_REPORT_KIND,
    async handle(row, context, withInboundDb) {
      let handling: ReportHandling;
      try {
        handling = handleRetrospectiveReport(row, context, deps);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (context.attempts + 1 >= MAX_HANDLER_ATTEMPTS) {
          log.error('Giving up on a review-report the Host could not settle', {
            messageId: row.id,
            sessionId: context.sessionId,
            err,
          });
          await withInboundDb((inDb) => cancelDelivery(inDb, row.id, `review-report failed on the Host: ${message}`));
          return;
        }
        log.warn('review-report settlement failed; retrying', { messageId: row.id, sessionId: context.sessionId, err });
        await context.scheduleRetry(message);
        return;
      }
      await settleRow(row, handling, withInboundDb);
    },
  };
}

export const RETIRED_VERIFICATION_REPORT_KIND = 'review-verification-report';

export const retiredVerificationReportKind: OutboundKindHandler = {
  kind: RETIRED_VERIFICATION_REPORT_KIND,
  async handle(row, context, withInboundDb) {
    log.info('Ignoring retired review-verification-report', { messageId: row.id, sessionId: context.sessionId });
    await withInboundDb((inDb) => markDelivered(inDb, row.id, null));
  },
};
