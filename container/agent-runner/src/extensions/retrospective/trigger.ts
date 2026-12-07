import fs from 'fs';

import { isCapabilityAvailable } from '../../core/capabilities.js';
import type { ContainerActiveProvider, ContainerToolWatchdog } from '../../shared/container-extensions.js';
import { writeMessageOut } from '../../core/db/messages-out.js';
import type { MessageInRow } from '../../core/db/messages-in.js';
import type { ProviderErrorClassification, ProviderUsage } from '../../shared/providers/types.js';
import { newId } from '@shared/ids.js';
import {
  InvalidRetrospectiveResultError,
  runRetrospectiveAnalysis,
  type AnalysisInput,
  type AnalysisOutput,
  type ExistingEntry,
  type RetrospectiveResult,
} from './analysis.js';
import { loadConversationWindow, type WindowMessage } from './conversation-window.js';

function log(msg: string): void {
  console.error(`[retrospective] ${msg}`);
}

const DEFAULT_TIMEOUT_SECONDS = 90;

export const RETROSPECTIVE_CLEANUP_GRACE_MS = 10_000;

/**
 * The tool name declared to the Host watchdog. The Host widens its stuck
 * tolerance only for a fixed list of trusted names, and this is the one it
 * trusts for review work; renaming it would let the Host kill a healthy run.
 */
export const RETROSPECTIVE_WATCHDOG_TOOL = 'review_fork';

const ANALYSIS_CWD = '/tmp/nanoclaw-review-workspace';

export interface RetrospectiveTrigger {
  readonly reviewRunId: string;
  readonly snapshotSeq?: number;
  readonly fromSeq?: number;
  readonly timeoutSeconds: number;
  readonly focus?: string;
  readonly existing: readonly ExistingEntry[];
}

export interface RetrospectiveReport {
  readonly reviewRunId: string;
  readonly ok: boolean;
  readonly status: 'ok' | 'failed' | 'timeout';
  readonly verdict: RetrospectiveResult['verdict'] | 'failed';
  readonly reason?: string;
  readonly diagnosis: RetrospectiveResult['diagnosis'];
  readonly suggestions: RetrospectiveResult['suggestions'];
  readonly provider?: string;
  readonly providerClassification?: ProviderErrorClassification;
  readonly failureCode?: 'window_error' | 'invalid_result' | 'provider_error' | 'timeout';
  readonly error?: string;
  readonly usage?: ProviderUsage;
  readonly triggerSnapshotSeq?: number;
  readonly analyzedThroughSeq?: number;
}

export interface RetrospectiveDeps {
  readonly provider: ContainerActiveProvider | null;
  readonly watchdog: ContainerToolWatchdog;
  readonly analyse?: (input: AnalysisInput, abortSignal: AbortSignal) => Promise<AnalysisOutput>;
  readonly loadWindow?: typeof loadConversationWindow;
}

function optionalInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function parseExisting(value: unknown): ExistingEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const { id, category, body, status } = item as Record<string, unknown>;
    if ([id, category, body, status].some((field) => typeof field !== 'string')) return [];
    return [{ id, category, body, status } as ExistingEntry];
  });
}

function legacyReviewRunId(triggerMessageId: string): string {
  const safe = triggerMessageId
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 120);
  return safe ? `legacy-review-${safe}` : newId('review');
}

export function parseRetrospectiveTrigger(msg: MessageInRow): RetrospectiveTrigger | null {
  let parsed: Record<string, unknown> = {};
  try {
    const value = JSON.parse(msg.content ?? '{}') as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch {}
  if (parsed.mode === 'curator') return null;
  const limits = (parsed.limits && typeof parsed.limits === 'object' ? parsed.limits : {}) as Record<string, unknown>;
  const timeoutSeconds =
    typeof limits.timeoutSeconds === 'number' && limits.timeoutSeconds > 0
      ? limits.timeoutSeconds
      : DEFAULT_TIMEOUT_SECONDS;
  const reviewRunId =
    typeof parsed.reviewRunId === 'string' && parsed.reviewRunId.trim()
      ? parsed.reviewRunId.trim()
      : legacyReviewRunId(msg.id);
  const focus = typeof parsed.focus === 'string' && parsed.focus.trim() ? parsed.focus.trim() : undefined;
  return {
    reviewRunId,
    snapshotSeq: optionalInteger(parsed.snapshotSeq),
    fromSeq: optionalInteger(parsed.fromSeq),
    timeoutSeconds,
    ...(focus ? { focus } : {}),
    existing: parseExisting(parsed.existing),
  };
}

function failedReport(
  trigger: RetrospectiveTrigger,
  provider: string | undefined,
  failure: Pick<RetrospectiveReport, 'failureCode' | 'error' | 'providerClassification' | 'usage'>,
): RetrospectiveReport {
  return {
    reviewRunId: trigger.reviewRunId,
    ok: false,
    status: failure.failureCode === 'timeout' ? 'timeout' : 'failed',
    verdict: 'failed',
    diagnosis: [],
    suggestions: [],
    provider,
    triggerSnapshotSeq: trigger.snapshotSeq,
    ...failure,
  };
}

export async function runRetrospective(
  trigger: RetrospectiveTrigger,
  deps: RetrospectiveDeps,
): Promise<RetrospectiveReport> {
  const providerName = deps.provider?.name;
  let conversation: WindowMessage[];
  let analyzedThroughSeq: number | undefined;
  try {
    const window = (deps.loadWindow ?? loadConversationWindow)({
      fromSeq: trigger.fromSeq,
      throughSeq: trigger.snapshotSeq,
    });
    conversation = window.messages;
    analyzedThroughSeq = window.analyzedThroughSeq;
  } catch (err) {
    return failedReport(trigger, providerName, {
      failureCode: 'window_error',
      error: `could not read the conversation: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  if (!conversation.some((message) => message.role === 'user')) {
    return {
      reviewRunId: trigger.reviewRunId,
      ok: true,
      status: 'ok',
      verdict: 'no_change',
      reason: 'no user messages since the last analysis',
      diagnosis: [],
      suggestions: [],
      provider: providerName,
      triggerSnapshotSeq: trigger.snapshotSeq,
      ...(analyzedThroughSeq !== undefined ? { analyzedThroughSeq } : {}),
    };
  }

  const analyse =
    deps.analyse ??
    (deps.provider
      ? (input: AnalysisInput, abortSignal: AbortSignal) => {
          fs.mkdirSync(ANALYSIS_CWD, { recursive: true });
          return runRetrospectiveAnalysis({ provider: deps.provider!.provider, cwd: ANALYSIS_CWD, input, abortSignal });
        }
      : null);
  if (!analyse) {
    return failedReport(trigger, providerName, { failureCode: 'provider_error', error: 'no active provider' });
  }

  const controller = new AbortController();
  const timeoutError = new Error(`retrospective timed out after ${trigger.timeoutSeconds}s`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(timeoutError);
      reject(timeoutError);
    }, trigger.timeoutSeconds * 1000);
  });
  try {
    const out = await Promise.race([
      analyse({ conversation, existing: trigger.existing, focus: trigger.focus }, controller.signal),
      deadline,
    ]);
    return {
      reviewRunId: trigger.reviewRunId,
      ok: true,
      status: 'ok',
      verdict: out.result.verdict,
      reason: out.result.reason,
      diagnosis: out.result.diagnosis,
      suggestions: out.result.suggestions,
      provider: providerName,
      ...(out.usage ? { usage: out.usage } : {}),
      triggerSnapshotSeq: trigger.snapshotSeq,
      ...(analyzedThroughSeq !== undefined ? { analyzedThroughSeq } : {}),
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    if (controller.signal.aborted) return failedReport(trigger, providerName, { failureCode: 'timeout', error });
    if (err instanceof InvalidRetrospectiveResultError) {
      return failedReport(trigger, providerName, {
        failureCode: 'invalid_result',
        error,
        ...(err.usage ? { usage: err.usage } : {}),
      });
    }
    const classification = (err as { classification?: ProviderErrorClassification }).classification;
    return failedReport(trigger, providerName, {
      failureCode: 'provider_error',
      error,
      ...(classification ? { providerClassification: classification } : {}),
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function handleRetrospectiveTrigger(msg: MessageInRow, deps: RetrospectiveDeps): Promise<void> {
  if (!isCapabilityAvailable('retrospective')) {
    log(`retrospective disabled by deployment; acknowledging ${msg.id} without running it`);
    return;
  }
  const trigger = parseRetrospectiveTrigger(msg);
  if (!trigger) {
    log(`ignoring retired curator trigger ${msg.id}`);
    return;
  }

  deps.watchdog.setToolInFlight(
    RETROSPECTIVE_WATCHDOG_TOOL,
    trigger.timeoutSeconds * 1000 + RETROSPECTIVE_CLEANUP_GRACE_MS,
  );
  try {
    log(`starting run ${trigger.reviewRunId}`);
    const report = await runRetrospective(trigger, deps);
    writeMessageOut({ id: newId('msg'), kind: 'review-report', content: JSON.stringify(report) });
    log(
      report.ok
        ? `run ${trigger.reviewRunId} finished: ${report.verdict}, ${report.suggestions.length} suggestion(s)`
        : `run ${trigger.reviewRunId} failed (${report.failureCode}): ${report.error ?? ''}`,
    );
  } catch (err) {
    log(`could not write the report for ${trigger.reviewRunId}: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    deps.watchdog.clearToolInFlight();
  }
}
