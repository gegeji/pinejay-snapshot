import { message, type MessageRef } from '../../../src/shared/i18n/messages';
import { renderDefaultMessage } from '../i18n';
type MessageRenderer = (reference: MessageRef) => string;
import type { EventView } from '../types-events';

export interface RuntimeEventCopy {
  headline: string;
  explanation?: string;
  impact?: string;
  recommendation?: string;
}

function detailText(event: EventView, key: string): string {
  const value = event.detail[key];
  return typeof value === 'string' ? value : '';
}

function validationErrors(event: EventView): string[] {
  const values = [event.detail.validationErrors, event.detail.containerValidationErrors];
  return values.flatMap((value) =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [],
  );
}

function diagnosticText(event: EventView): string {
  return [
    detailText(event, 'exceptionMessage'),
    detailText(event, 'errorMessage'),
    detailText(event, 'message'),
    detailText(event, 'error'),
    event.summary,
  ]
    .filter(Boolean)
    .join(' ');
}

function numberDetail(event: EventView, key: string): number | null {
  const value = event.detail[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function routingReason(reason: string, m: MessageRenderer): string {
  switch (reason) {
    case 'no-binding':
      return m(message('problemCopy.routingDiagnosis.no-binding', {}));
    case 'denied-by-owner':
      return m(message('problemCopy.routingDiagnosis.denied-by-owner', {}));
    case 'gate-filtered':
      return m(message('problemCopy.routingDiagnosis.gate-filtered', {}));
    case 'not-engaged':
      return m(message('problemCopy.routingDiagnosis.not-engaged', {}));
    default:
      return m(message('runtimeCopy.routingUnmatched', {}));
  }
}

export function runtimeEventCopy(event: EventView, m: MessageRenderer = renderDefaultMessage): RuntimeEventCopy {
  const diagnostic = diagnosticText(event);
  const tool = detailText(event, 'tool');
  const errors = validationErrors(event);

  if (event.kind === 'agent.unknown-destination') {
    const toName = detailText(event, 'toName');
    return {
      headline: toName
        ? m(message('runtimeCopy.destinationNamed', { toName }))
        : m(message('runtimeCopy.destinationUnknown', {})),
      explanation: m(message('runtimeCopy.destinationExplanation', {})),
      impact: m(message('runtimeCopy.destinationImpact', {})),
      recommendation: m(message('runtimeCopy.destinationRecommendation', {})),
    };
  }

  if (event.kind === 'chronicle.finding-case-stalled') {
    const reason = detailText(event, 'reason');
    const count = Number(event.detail.count) || 0;
    const hours = Number(event.detail.oldestAgeHours) || 0;
    const variant =
      reason === 'daily-limit' ? 'dailyLimit' : reason === 'failed-repeatedly' ? 'failedRepeatedly' : 'reviewBacklog';
    return {
      headline:
        variant === 'reviewBacklog'
          ? m(message('problemCopy.findingCaseStalled.diagnosis.reviewBacklog', { count, hours }))
          : m(message(`problemCopy.findingCaseStalled.diagnosis.${variant}`, { count })),
      explanation: m(message(`problemCopy.findingCaseStalled.title.${variant}`, {})),
      impact: m(message('problemCopy.findingCaseStalled.impact', {})),
      recommendation: m(message('problemCopy.findingCaseStalled.recommendation', {})),
    };
  }

  if (event.kind === 'agent.no-message-blocks') {
    return {
      headline: m(message('runtimeCopy.missingMessageHeadline', {})),
      explanation: m(message('problemCopy.noMessage.diagnosis', {})),
      impact: m(message('problemCopy.noMessage.impact', {})),
      recommendation: m(message('runtimeCopy.missingMessageRecommendation', {})),
    };
  }

  if (event.kind === 'task.outcome' && event.detail.empty === true) {
    const seriesId = detailText(event, 'seriesId');
    return {
      headline: m(message('runtimeCopy.emptyTaskHeadline', {})),
      explanation: seriesId
        ? m(message('runtimeCopy.emptyTaskNamed', { seriesId }))
        : m(message('runtimeCopy.emptyTaskExplanation', {})),
      impact: m(message('problemCopy.taskEmpty.impact', {})),
      recommendation: m(message('problemCopy.taskEmpty.recommendation', {})),
    };
  }

  if (event.kind === 'aggregator.silent-streak' || event.kind === 'aggregator.error-streak') {
    const seriesId = detailText(event, 'seriesId');
    const streakN = numberDetail(event, 'streakN');
    const silent = event.kind === 'aggregator.silent-streak';
    return {
      headline: silent
        ? m(message('runtimeCopy.silentStreakHeadline', {}))
        : m(message('runtimeCopy.errorStreakHeadline', {})),
      explanation: m(
        message(silent ? 'runtimeCopy.streakSilentExplanation' : 'runtimeCopy.streakErrorExplanation', {
          series: seriesId
            ? m(message('runtimeCopy.seriesNamed', { seriesId }))
            : m(message('runtimeCopy.thisSeries', {})),
          runs: streakN
            ? m(message('runtimeCopy.recentCount', { n: streakN }))
            : m(message('runtimeCopy.recentRuns', {})),
        }),
      ),
      impact: silent
        ? m(message('problemCopy.silentStreak.impact', {}))
        : m(message('problemCopy.errorStreak.impact', {})),
      recommendation: silent
        ? m(message('problemCopy.silentStreak.recommendation', {}))
        : m(message('problemCopy.errorStreak.recommendation', {})),
    };
  }

  if (event.kind === 'observability.accept-probe-failed') {
    const portName = detailText(event, 'portName');
    const consecutiveFailures = numberDetail(event, 'consecutiveFailures');
    return {
      headline: portName
        ? m(message('runtimeCopy.probePortNamed', { portName }))
        : m(message('runtimeCopy.probePortHeadline', {})),
      explanation: consecutiveFailures
        ? m(message('runtimeCopy.probePortCountExplanation', { n: consecutiveFailures }))
        : m(message('runtimeCopy.probePortExplanation', {})),
      impact: m(message('problemCopy.acceptProbe.impact', {})),
      recommendation: m(message('runtimeCopy.probePortRecommendation', {})),
    };
  }

  if (event.kind === 'delivery.retry-scheduled') {
    const attempts = numberDetail(event, 'attempts');
    return {
      headline: m(message('runtimeCopy.retryHeadline', {})),
      explanation: attempts
        ? m(message('runtimeCopy.retryCountExplanation', { n: attempts }))
        : m(message('runtimeCopy.retryExplanation', {})),
      impact: m(message('problemCopy.deliveryRetry.impact', {})),
      recommendation: m(message('problemCopy.deliveryRetry.recommendation', {})),
    };
  }

  if (event.kind === 'delivery.permanent-cancelled') {
    const attemptsExceeded = detailText(event, 'reason') === 'attempts-exceeded';
    return {
      headline: attemptsExceeded
        ? m(message('runtimeCopy.cancelledExhaustedHeadline', {}))
        : m(message('runtimeCopy.cancelledHeadline', {})),
      explanation: attemptsExceeded
        ? m(message('problemCopy.deliveryCancelled.diagnosis.exhausted', {}))
        : m(message('problemCopy.deliveryCancelled.diagnosis.other', {})),
      impact: m(message('problemCopy.deliveryCancelled.impact', {})),
      recommendation: m(message('problemCopy.deliveryCancelled.recommendation', {})),
    };
  }

  if (event.kind === 'container.exited') {
    const code = numberDetail(event, 'code');
    const deliberate = (code === 0 || Boolean(detailText(event, 'reason'))) && !event.detail.oomSuspected;
    return deliberate
      ? {
          headline: m(message('runtimeCopy.containerStoppedHeadline', {})),
          explanation: m(message('problemCopy.containerExited.diagnosis.planned', {})),
          impact: m(message('problemCopy.containerExited.impact.planned', {})),
        }
      : {
          headline: event.detail.oomSuspected
            ? m(message('runtimeCopy.containerOomHeadline', {}))
            : m(message('runtimeCopy.containerExitedHeadline', {})),
          explanation:
            code == null
              ? m(message('runtimeCopy.containerNoCode', {}))
              : m(message('runtimeCopy.containerCode', { code })),
          impact: m(message('problemCopy.containerExited.impact.unexpected', {})),
          recommendation: event.detail.oomSuspected
            ? m(message('problemCopy.containerExited.recommendation.oom', {}))
            : m(message('problemCopy.containerExited.recommendation.unexpected', {})),
        };
  }

  if (event.kind === 'container.killed') {
    const reason = detailText(event, 'reason');
    const reasonText: Record<string, string> = {
      'absolute-ceiling': m(message('runtimeCopy.killedAbsolute', {})),
      'claim-stuck': m(message('runtimeCopy.killedClaim', {})),
      'idle-ceiling': m(message('runtimeCopy.killedIdle', {})),
      manual: m(message('runtimeCopy.killedManual', {})),
    };
    return {
      headline: m(message('runtimeCopy.killedHeadline', {})),
      explanation: reasonText[reason] ?? m(message('runtimeCopy.killedExplanation', {})),
      impact: m(message('problemCopy.containerKilled.impact', {})),
      recommendation:
        reason === 'manual'
          ? m(message('problemCopy.containerKilled.recommendation.manual', {}))
          : m(message('problemCopy.containerKilled.recommendation.automatic', {})),
    };
  }

  if (event.kind === 'schedule.task-reset-with-backoff') {
    return {
      headline: m(message('runtimeCopy.taskResetHeadline', {})),
      explanation: m(message('runtimeCopy.taskResetExplanation', {})),
      impact: m(message('runtimeCopy.taskResetImpact', {})),
      recommendation: m(message('runtimeCopy.taskResetRecommendation', {})),
    };
  }

  if (event.kind === 'schedule.task-failed-after-max-retries') {
    return {
      headline: m(message('problemCopy.scheduleFailed.diagnosis', {})),
      explanation: m(message('runtimeCopy.taskExhaustedExplanation', {})),
      impact: m(message('runtimeCopy.taskExhaustedImpact', {})),
      recommendation: m(message('runtimeCopy.taskExhaustedRecommendation', {})),
    };
  }

  if (event.kind === 'routing.dropped') {
    return {
      headline: m(message('problemCopy.routingDropped.title.other', {})),
      explanation: routingReason(detailText(event, 'reason'), m),
      impact: m(message('problemCopy.routingDropped.impact', {})),
      recommendation: m(message('problemCopy.routingDropped.recommendation', {})),
    };
  }

  if (event.kind === 'routing.adapter-failed') {
    const op = detailText(event, 'op');
    return {
      headline:
        op === 'subscribe'
          ? m(message('runtimeCopy.adapterSubscribeHeadline', {}))
          : m(message('runtimeCopy.adapterSendHeadline', {})),
      explanation: m(message('runtimeCopy.adapterExplanation', {})),
      impact:
        op === 'subscribe'
          ? m(message('runtimeCopy.adapterSubscribeImpact', {}))
          : m(message('runtimeCopy.adapterSendImpact', {})),
      recommendation: m(message('runtimeCopy.adapterRecommendation', {})),
    };
  }

  if (event.kind === 'agent.sdk-error') {
    const classification = detailText(event, 'classification');
    const reason: Record<string, string> = {
      quota: m(message('problemCopy.sdkDiagnosis.quota', {})),
      'rate-limit': m(message('problemCopy.sdkDiagnosis.rate-limit', {})),
      capacity: m(message('problemCopy.sdkDiagnosis.capacity', {})),
      network: m(message('problemCopy.sdkDiagnosis.network', {})),
      auth: m(message('problemCopy.sdkDiagnosis.auth', {})),
      'context-overflow': m(message('problemCopy.sdkDiagnosis.context-overflow', {})),
      'client-error': m(message('problemCopy.sdkDiagnosis.client-error', {})),
      unknown: m(message('problemCopy.sdkDiagnosis.unknown', {})),
    };
    return {
      headline: m(message('runtimeCopy.sdkHeadline', {})),
      explanation: reason[classification] ?? m(message('problemCopy.sdkError.diagnosis', {})),
      impact: m(message('problemCopy.sdkError.impact', {})),
      recommendation:
        classification === 'rate-limit'
          ? m(message('problemCopy.sdkError.recommendation.rateLimit', {}))
          : classification === 'capacity'
            ? m(message('problemCopy.sdkError.recommendation.capacity', {}))
            : classification === 'auth'
              ? m(message('problemCopy.sdkError.recommendation.auth', {}))
              : m(message('problemCopy.sdkError.recommendation.other', {})),
    };
  }

  if (event.kind === 'agent.review-fork-failed') {
    const auth = /auth|login|credential|expired/i.test(diagnostic);
    return {
      headline: auth
        ? m(message('runtimeCopy.reviewAuthHeadline', {}))
        : m(message('runtimeCopy.reviewFailedHeadline', {})),
      explanation: auth
        ? m(message('runtimeCopy.reviewAuthExplanation', {}))
        : m(message('runtimeCopy.reviewFailedExplanation', {})),
      impact: m(message('runtimeCopy.reviewFailedImpact', {})),
      recommendation: auth
        ? m(message('runtimeCopy.reviewAuthRecommendation', {}))
        : m(message('runtimeCopy.reviewFailedRecommendation', {})),
    };
  }

  if (event.kind === 'agent.review-fork-completed') {
    const verdict = detailText(event, 'verdict');
    const status = detailText(event, 'status');
    const approvalReceiptIds = Array.isArray(event.detail.approvalReceiptIds)
      ? event.detail.approvalReceiptIds.filter(
          (value): value is string => typeof value === 'string' && value.length > 0,
        )
      : [];
    const hasEvidence =
      (status === 'ok' || status === 'partial') &&
      ((verdict === 'changed' && (numberDetail(event, 'appliedCount') ?? 0) > 0) ||
        (verdict === 'pending_approval' &&
          (numberDetail(event, 'stagedCount') ?? 0) > 0 &&
          approvalReceiptIds.length > 0) ||
        (verdict === 'no_change' && detailText(event, 'reason').trim().length > 0));
    if (!hasEvidence) {
      return {
        headline: m(message('runtimeCopy.reviewNoReceiptHeadline', {})),
        explanation: m(message('runtimeCopy.reviewNoReceiptExplanation', {})),
        impact: m(message('runtimeCopy.reviewNoReceiptImpact', {})),
        recommendation: m(message('runtimeCopy.reviewNoReceiptRecommendation', {})),
      };
    }
    const outcome =
      verdict === 'changed'
        ? m(message('runtimeCopy.reviewChangedExplanation', {}))
        : verdict === 'pending_approval'
          ? m(message('runtimeCopy.reviewPendingExplanation', {}))
          : m(message('runtimeCopy.reviewNoChangeExplanation', {}));
    return {
      headline: m(message('runtimeCopy.reviewCompletedHeadline', {})),
      explanation: outcome,
      impact:
        verdict === 'changed'
          ? m(message('runtimeCopy.reviewChangedImpact', {}))
          : m(message('runtimeCopy.reviewCompletedImpact', {})),
      recommendation:
        verdict === 'changed'
          ? m(message('runtimeCopy.reviewChangedRecommendation', {}))
          : verdict === 'pending_approval'
            ? m(message('runtimeCopy.reviewPendingRecommendation', {}))
            : m(message('runtimeCopy.reviewCompletedRecommendation', {})),
    };
  }

  if (event.kind === 'schedule.recurrence-compute-failed') {
    return {
      headline: m(message('runtimeCopy.recurrenceHeadline', {})),
      explanation: m(message('runtimeCopy.recurrenceExplanation', {})),
      impact: m(message('runtimeCopy.recurrenceImpact', {})),
      recommendation: m(message('runtimeCopy.recurrenceRecommendation', {})),
    };
  }

  if (event.kind === 'security.mount-denied') {
    return {
      headline: m(message('runtimeCopy.mountHeadline', {})),
      explanation: m(message('runtimeCopy.mountExplanation', {})),
      impact: m(message('runtimeCopy.mountImpact', {})),
      recommendation: m(message('runtimeCopy.mountRecommendation', {})),
    };
  }

  if (event.kind === 'security.unauthorized-clicker') {
    return {
      headline: m(message('runtimeCopy.approvalHeadline', {})),
      explanation: m(message('runtimeCopy.approvalExplanation', {})),
      impact: m(message('runtimeCopy.approvalImpact', {})),
      recommendation: m(message('runtimeCopy.approvalRecommendation', {})),
    };
  }

  if (event.kind === 'observability.snapshot-parse-error') {
    return {
      headline: m(message('runtimeCopy.snapshotHeadline', {})),
      explanation: m(message('runtimeCopy.snapshotExplanation', {})),
      impact: m(message('runtimeCopy.snapshotImpact', {})),
      recommendation: m(message('runtimeCopy.snapshotRecommendation', {})),
    };
  }

  if (event.kind === 'observability.event-write-failed') {
    const missingBlocks = /no message blocks/i.test(diagnostic);
    const uncaught = /uncaught|unhandled/i.test(diagnostic);
    return {
      headline: uncaught
        ? m(message('runtimeCopy.eventUncaughtHeadline', {}))
        : missingBlocks
          ? m(message('runtimeCopy.eventMissingMessageHeadline', {}))
          : m(message('runtimeCopy.eventWriteHeadline', {})),
      explanation: missingBlocks
        ? m(message('runtimeCopy.eventMissingMessageExplanation', {}))
        : m(message('runtimeCopy.eventWriteExplanation', {})),
      impact: m(message('runtimeCopy.eventWriteImpact', {})),
      recommendation: uncaught
        ? m(message('runtimeCopy.eventUncaughtRecommendation', {}))
        : m(message('runtimeCopy.eventWriteRecommendation', {})),
    };
  }

  if (/no such column:\s*resolution/i.test(diagnostic)) {
    return {
      headline: m(message('runtimeCopy.missingColumnHeadline', {})),
      explanation: m(message('runtimeCopy.missingColumnExplanation', {})),
      impact: m(message('runtimeCopy.missingColumnImpact', {})),
      recommendation: m(message('runtimeCopy.missingColumnRecommendation', {})),
    };
  }

  if (/kuzu error/i.test(diagnostic) && /unable to allocate memory|buffer pool is full/i.test(diagnostic)) {
    return {
      headline: m(message('runtimeCopy.graphMemoryHeadline', {})),
      explanation: m(message('runtimeCopy.graphMemoryExplanation', {})),
      impact: m(message('runtimeCopy.graphMemoryImpact', {})),
      recommendation: m(message('runtimeCopy.graphMemoryRecommendation', {})),
    };
  }

  if (
    tool === 'submit_memory_audit_result' ||
    /REPORT_SCHEMA_INVALID|report[_ ]validation|报告.*校验|validation failed/i.test(diagnostic)
  ) {
    return {
      headline: m(message('runtimeCopy.auditInvalidHeadline', {})),
      explanation: errors[0] ?? m(message('runtimeCopy.auditInvalidExplanation', {})),
      impact: m(message('runtimeCopy.auditInvalidImpact', {})),
      recommendation: m(message('runtimeCopy.auditInvalidRecommendation', {})),
    };
  }

  if (event.kind === 'agent.mcp-tool-error') {
    const genericSummary = /mcp tool returned iserror|tool call (?:error|failed)/i.test(event.summary);
    return {
      headline: genericSummary
        ? tool
          ? m(message('problemCopy.toolCall.title.named', { tool }))
          : m(message('problemCopy.toolCall.title.unnamed', {}))
        : event.summary,
      explanation: m(message('runtimeCopy.toolErrorExplanation', {})),
      impact: m(message('runtimeCopy.toolErrorImpact', {})),
      recommendation: m(message('runtimeCopy.toolErrorRecommendation', {})),
    };
  }

  return { headline: event.summary };
}

export function runtimeEventFingerprint(event: EventView): string {
  const errors = validationErrors(event).join('|');
  return [
    event.kind,
    detailText(event, 'tool'),
    detailText(event, 'errorCode'),
    detailText(event, 'exceptionMessage'),
    detailText(event, 'errorMessage'),
    errors,
    runtimeEventCopy(event).headline,
  ].join('\u0000');
}
