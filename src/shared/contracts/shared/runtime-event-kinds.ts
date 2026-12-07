import type { SoulJudgement, SoulWakeSourceEntry } from './agent-runs-wire.js';

export type RuntimeEventSeverity = 'info' | 'warn' | 'error' | 'critical';

export const SDK_ERROR_CLASSIFICATIONS = [
  'quota',
  'rate-limit',
  'capacity',
  'network',
  'auth',
  'context-overflow',
  'client-error',
  'unknown',
] as const;
export type SdkErrorClassification = (typeof SDK_ERROR_CLASSIFICATIONS)[number];

export type UpstreamCrashClassification = 'network' | 'rate-limit' | 'capacity';

export function isUpstreamCrashClassification(value: unknown): value is UpstreamCrashClassification {
  return value === 'network' || value === 'rate-limit' || value === 'capacity';
}

export const TURN_CRASH_MAX_TRIES = 5;

export interface UpstreamCrash {
  classification: UpstreamCrashClassification;
  message: string;
}

export type RuntimeEventDetail =
  | {
      kind: 'extension.handler-failed';
      componentId: string;
      hook: string;
      failureClass: 'input' | 'upstream-transient' | 'upstream-quota' | 'config' | 'internal';
      error: string;
      gated: boolean;
      handler?: string;
      category?: 'observer' | 'transform' | 'directive' | 'gate';
      reason?: 'error' | 'timeout';
      suppressedSinceLast?: number;
    }
  | {
      kind: 'extension.service-start-failed';
      componentId: string;
      service: string;
      phase: 'prepare' | 'listen' | 'background' | 'ingress';
      failurePolicy: 'fail-start' | 'degrade';
      error: string;
    }
  | {
      kind: 'extension.started';
      componentId: string;
      service: string;
      phase: 'prepare' | 'listen' | 'background' | 'ingress';
    }
  | {
      kind: 'extension.service-stop-timeout';
      componentId: string;
      service: string;
      phase: 'prepare' | 'listen' | 'background' | 'ingress';
      reason: 'timeout';
      timeoutMs: number;
    }
  | {
      kind: 'extension.service-skipped';
      componentId: string;
      service: string;
      phase: 'prepare' | 'listen' | 'background' | 'ingress';
      unmet: string[];
    }
  | {
      kind: 'extension.service-stop-failed';
      componentId: string;
      service: string;
      phase: 'prepare' | 'listen' | 'background' | 'ingress';
      reason: 'seal' | 'error' | 'truncated';
      error: string;
    }
  | {
      kind: 'weather.source-degraded';
      source: string;
      operation: string;
      failures: number;
      failedSince: string | null;
      lastSuccessAt: string | null;
      error: string;
    }
  | {
      kind: 'weather.source-recovered';
      source: string;
      operation: string;
      failures: number;
      failedSince: string | null;
      lastSuccessAt: string | null;
      error: string;
    }
  | {
      kind: 'weather.digest-data-missing';
      place: string;
      part: string;
      error: string;
    }
  | {
      kind: 'weather.digest-data-recovered';
      place: string;
      part: string;
      error: string;
    }
  | {
      kind: 'weather.wechat-mirror-failed';
      scope: 'digest' | 'alert';
      reason: 'no-target' | 'multiple-targets' | 'send-failed';
      error: string;
    }
  | {
      kind: 'weather.wechat-mirror-queued';
      scope: 'digest' | 'alert';
    }
  | {
      kind: 'weather.budget-warning';
      account: string;
      month: string;
      used: number;
      limit: number;
      operation: string;
      error: string;
    }
  | {
      kind: 'weather.budget-exhausted';
      account: string;
      month: string;
      used: number;
      limit: number;
      operation: string;
      error: string;
    }
  | {
      kind: 'word-daily.queued';
      date: string;
      targetChannelId: string;
      itemCount: number;
      messageIds: string[];
    }
  | {
      kind: 'word-daily.target-unavailable';
      date: string;
      targetChannelId: string;
      reason: 'no-channel' | 'no-binding' | 'no-messaging-group';
    }
  | {
      kind: 'backup.stale';
      target: 'nmem-snapshot' | 'mac-pull';
      reason: 'failed' | 'overdue' | 'oversized';
      lastRunAt: string | null;
      ageHours: number | null;
      error: string;
    }
  | {
      kind: 'backup.recovered';
      target: 'nmem-snapshot' | 'mac-pull';
      lastRunAt: string | null;
      ageHours: number | null;
      error: string;
    }
  | {
      kind: 'session.chat-blocked-by-task';
      blockingTaskId: string;
      blockingTaskRaw: string;
      oldestInboundId: string;
      oldestWaitMs: number;
      queuedInboundCount: number;
      oldestInboundAt?: string;
      blockingStartedAt?: string;
      blockingSeriesId?: string | null;
      waitingMessages?: Array<{ id: string; timestamp: string; channelType: string | null }>;
      phase?: 'initial' | 'observation' | 'upgrade';
      blockingLevel?: 'warn' | 'error';
      blockingTaskActive?: boolean;
      episodeStartedAt?: string;
    }
  | {
      kind: 'session.chat-block-cleared';
      blockingTaskId: string;
      oldestInboundId: string;
      reason: 'reply-delivered' | 'task-ended-queue-empty';
      waitingMessages?: Array<{ id: string; timestamp: string; channelType: string | null; repliedAt: string | null }>;
    }
  | {
      kind: 'observability.snapshot-source-checked';
      source: 'inbound';
      error: string;
      result: 'absent-during-reply-lookup';
    }
  | {
      kind: 'container.image-missing';
      image: string;
      runtime: string;
      repairCommand: string;
    }
  | {
      kind: 'container.spawned';
      incarnationId: string;
      image: string;
      argsHead: string;
      mountCount: number;
    }
  | {
      kind: 'container.exited';
      code: number;
      signal?: string;
      durationMs: number;
      incarnationId: string;
      reason?: string;
      oomSuspected?: boolean;
    }
  | {
      kind: 'container.killed';
      reason: 'absolute-ceiling' | 'claim-stuck' | 'idle-ceiling' | 'manual';
      ageMs: number;
      ceilingMs?: number;
      toleranceMs?: number;
      wallClockAgeMs?: number;
      unobservedMs?: number;
      incarnationId: string;
      messageId?: string;
    }
  | {
      kind: 'container.creation-record-cleared';
      containerName: string;
      state: 'reserved' | 'not-started' | 'wrapper-completed' | 'wrapper-interrupted';
      reservedAt: string;
      exitCode?: number;
      signal?: string;
    }
  | {
      kind: 'container.heartbeat-stale';
      lastSeenAt: string;
      staleForMs: number;
      thresholdMs: number;
      incarnationId?: string;
    }
  | {
      kind: 'container.spawn-failed';
      operation: 'wake';
      error: string;
      consecutiveFailures: number;
      firstFailedAt: string;
    }
  | {
      kind: 'delivery.retry-scheduled';
      messageId: string;
      attempts: number;
      nextAttemptAt: string;
      errorClass: string;
      channelType?: string;
      throwSite: string;
      errorMessage: string;
    }
  | {
      kind: 'delivery.attachment-missing';
      messageId: string;
      filenames: string[];
      missingCount: number;
      reason: string;
    }
  | {
      kind: 'delivery.permanent-cancelled';
      messageId: string;
      reason: string;
      errorClass: string;
      throwSite: string;
      attempts: number;
      underlyingReason?: string;
      operationType?: string;
      courseKey?: string;
      operationId?: string;
      preconditionObserved?: string | number;
      preconditionRequired?: string | number;
    }
  | {
      kind: 'delivery.delivered';
      messageId: string;
      channelType: string;
      latencyMs: number;
      attempts: number;
    }
  | {
      kind: 'delivery.test-captured';
      messageId: string;
      channelType: string;
    }
  | {
      kind: 'learning.preflight-rejected';
      messageId: string;
      contentType: string;
      courseKey: string;
      reason: string;
      errorMessage: string;
      stack?: string;
      preconditionObserved?: string | number;
      preconditionRequired?: string | number;
    }
  | {
      kind: 'routing.dropped';
      reason: 'no-binding' | 'denied-by-owner' | 'gate-filtered' | 'not-engaged';
      messagingGroupId: string;
      channelType: string;
      platformId?: string;
      threadId?: string;
    }
  | {
      kind: 'routing.access-gate-failed';
      gate: 'accessGate' | 'senderScopeGate';
      failureClass: 'input' | 'upstream-transient' | 'upstream-quota' | 'config' | 'internal';
      error: string;
    }
  | {
      kind: 'routing.adapter-failed';
      channelType: string;
      threadId?: string;
      op: 'subscribe' | 'send';
      error: string;
    }
  | {
      kind: 'agent.sdk-error';
      classification: SdkErrorClassification;
      model?: string;
      requestId?: string;
      retryAfterMs?: number;
      rawMessage: string;
      provider?: string;
      retryStreak?: number;
      retryInFlight?: boolean;
    }
  | {
      kind: 'agent.mcp-tool-succeeded';
      tool: string;
      durationMs: number;
    }
  | {
      kind: 'agent.mcp-tool-not-selected';
      tool: string;
    }
  | {
      kind: 'group-config.tool-mention-gap';
      missingTools: string[];
      fragments: string[];
    }
  | {
      kind: 'group-config.tool-mentions-matched';
    }
  | {
      kind: 'agent.mcp-tool-error';
      tool: string;
      argsRedacted: Record<string, unknown>;
      exceptionMessage: string;
      stackTop: string;
      durationMs: number;
      failureMode?: 'unknown-tool' | 'returned-error' | 'threw';
      errorCode?: string;
      validationErrors?: string[];
    }
  | {
      kind: 'agent.review-fork-failed';
      reviewRunId?: string;
      pin: string;
      errorMessage: string;
      status: 'failed' | 'timeout';
      provider?: string;
      classification?: SdkErrorClassification;
    }
  | {
      kind: 'agent.review-fork-completed';
      reviewRunId?: string;
      status: 'ok' | 'partial';
      verdict: 'suggest' | 'no_change' | 'changed' | 'pending_approval';
      provider?: string;
      suggestedCount?: number;
      createdCount?: number;
      duplicateCount?: number;
      refusedCount?: number;
      diagnosisCount?: number;
      reason?: string;
      requestedCount?: number;
      appliedCount?: number;
      stagedCount?: number;
      approvalReceiptIds?: string[];
      rejectedCount?: number;
      targets?: string[];
    }
  | {
      kind: 'agent.review-fork-dispatched';
      reviewRunId?: string;
      sessionId: string;
      snapshotSeq: number;
      source: 'sweep' | 'manual';
    }
  | {
      kind: 'agent.chronicle-ingest-failed';
      messageId: string;
      errorMessage: string;
      batchSize: number;
    }
  | {
      kind: 'agent.turn-hook-failed';
      hookName: string;
      hookOwner: string;
      componentId?: string;
      phase: 'onTurnStart' | 'onTurnEnd';
      rawError: string;
      stack?: string;
      turnHookFailureCount: number;
    }
  | {
      kind: 'agent.unknown-destination';
      toName: string;
      droppedBodyPreview: string;
      channelType?: string;
      platformId?: string;
      threadId?: string;
    }
  | {
      kind: 'agent.no-message-blocks';
      turnClassification?: 'task' | 'chat' | 'ambiguous' | 'no-turn';
      sourceTaskId?: string;
      droppedTextLength: number;
      droppedTextPreview: string;
      channelType?: string;
      platformId?: string;
      threadId?: string;
    }
  | {
      kind: 'agent.outbound-write-degraded';
      stage: 'inbound-seq-read' | 'outbound-reopen';
      rawError: string;
      errorCode?: string;
      recovered: boolean;
      seq?: number;
      messageKind: string;
      attempts?: number;
    }
  | {
      kind: 'agent.tool-guard-start-failed';
      provider: string;
      attempts: string[];
    }
  | {
      kind: 'agent.tool-guard-started';
      provider: string;
    }
  | {
      kind: 'agent.inbound-read-verified';
      stage: 'inbound-seq-read';
      seq: number;
      inboundMaxSeq: number;
      retries: number;
      elapsedMs: number;
      incarnationId: string;
    }
  | {
      kind: 'maintenance.skill-gc';
      requestedCount: number;
      appliedCount: number;
    }
  | {
      kind: 'chronicle.applied';
      messageId: string;
      op: string;
      durationMs: number;
    }
  | {
      kind: 'chronicle.apply-failed';
      messageId: string;
      op: string;
      sourceMessageIds?: string | null;
      code: string;
      failureClass?: 'upstream-transient' | null;
      error: string;
      attempts?: number;
      noticeSent?: boolean;
      stderr?: string;
      exitCode?: number;
    }
  | {
      kind: 'chronicle.apply-retry-scheduled';
      messageId: string;
      op: string;
      sourceMessageIds: string | null;
      code: string;
      error: string;
      attempts: number;
      nextAttemptAt: string;
    }
  | {
      kind: 'chronicle.dispatch-malformed';
      messageId: string;
      reason: string;
    }
  | {
      kind: 'chronicle.access-denied';
      route: 'bridge-write' | 'bridge-query' | 'outbound-command';
      op: string;
      reason: string;
      messageId: string | null;
    }
  | {
      kind: 'chronicle.actor-overridden';
      route: 'bridge-write' | 'outbound-command';
      op: string;
      claimedActor: string;
      actor: string;
      messageId: string | null;
    }
  | {
      kind: 'chronicle.finding-case-stalled';
      reason: 'review-backlog' | 'daily-limit' | 'failed-repeatedly';
      count: number;
      oldestAgeHours: number | null;
      thresholdHours: number;
    }
  | {
      kind: 'security.mount-denied';
      requestedPath: string;
      containerPath: string;
      reason: string;
    }
  | {
      kind: 'security.unauthorized-clicker';
      approvalId: string;
      clickerId: string;
      expectedApprover: string;
    }
  | {
      kind: 'security.channel-request';
      outcome: 'card-sent' | 'card-limit' | 'ignored' | 'connected' | 'approve-refused';
      messagingGroupId: string;
      channelType: string;
      chatKind: 'dm' | 'group';
      senderName?: string;
      agentGroupId?: string;
      actor?: string;
      messagesBefore?: number;
    }
  | {
      kind: 'security.public-requests-rejected';
      windowStart: string;
      windowEnd: string;
      total: number;
      byReason: Partial<Record<'host' | 'origin' | 'unauthenticated' | 'not-configured', number>>;
      clients: Array<{ clientIp: string; count: number; paths: string[] }>;
      untrackedRequests: number;
    }
  | {
      kind: 'security.attachment-rejected';
      rawName: string;
      messageId: string;
      reason: 'traversal' | 'size' | 'rate';
      observed?: number;
      limit?: number;
    }
  | {
      kind: 'attachment.gc';
      sessionId: string;
      messageId: string;
      bytes: number;
      reason: 'ttl' | 'size-cap';
    }
  | {
      kind: 'host.event-loop-stall';
      lagMs: number;
      active: string[];
    }
  | {
      kind: 'host.sweep-slow';
      totalMs: number;
      slowest: Array<{ step: string; ms: number }>;
    }
  | {
      kind: 'host.build-started';
      commit: string | null;
      commitError: string | null;
      previousCommit: string | null;
      previousStartedAt: string | null;
      pid: number;
    }
  | {
      kind: 'schedule.task-failed-after-max-retries';
      messageId: string;
      reason: string;
      tries: number;
      upstreamClassification?: UpstreamCrashClassification;
      upstreamMessage?: string;
      maxTries?: number;
    }
  | {
      kind: 'schedule.failure-receipt-undeliverable';
      messageId: string;
      failureReason: string;
      receiptError: 'no-resolvable-destination';
      tries: number;
    }
  | {
      kind: 'schedule.task-reset-with-backoff';
      messageId: string;
      nextAt: string;
      claimAgeMs: number;
      upstreamClassification?: UpstreamCrashClassification;
    }
  | {
      kind: 'schedule.recurrence-compute-failed';
      messageId: string;
      recurrence: string;
      error: string;
    }
  | {
      kind: 'schedule.task-parked';
      messageId: string;
      reason: string;
      tries: number;
    }
  | {
      kind: 'self-mod.install-failed';
      packages: string[];
      error: string;
    }
  | {
      kind: 'self-mod.rebuild-failed';
      image: string;
      error: string;
    }
  | {
      kind: 'observability.snapshot-parse-error';
      source: 'inbound' | 'outbound' | 'heartbeat';
      error: string;
    }
  | {
      kind: 'observability.event-write-failed';
      originalKind: string;
      error: string;
    }
  | {
      kind: 'observability.accept-probe-failed';
      portName: string;
      port: number;
      elapsedMs: number;
      consecutiveFailures: number;
      error: string;
    }
  | {
      kind: 'observability.accept-probe-succeeded';
      portName: string;
      port: number;
      elapsedMs: number;
    }
  | {
      kind: 'observability.upstream-degraded';
      source: string;
      host: string;
      failureClass: string;
      failures: number;
      failedSince: string | null;
      lastSuccessAt: string | null;
      status: number | null;
      suppressedEarlier: number;
      error: string;
    }
  | {
      kind: 'observability.upstream-recovered';
      source: string;
      host: string;
      failures: number;
      failedSince: string | null;
      lastSuccessAt: string | null;
      error: string;
    }
  | {
      kind: 'storage.db-vacuumed';
      database: string;
      sizeBeforeBytes: number;
      sizeAfterBytes: number;
      reclaimableBytes: number;
      elapsedMs: number;
    }
  | {
      kind: 'storage.db-vacuum-skipped';
      database: string;
      reason: 'low-disk' | 'failed';
      error: string;
      directory: string;
      sizeBytes: number;
      reclaimableBytes: number;
      requiredFreeBytes: number;
      availableFreeBytes: number;
      elapsedMs: number;
    }
  | {
      kind: 'storage.duplicate-keys';
      index: string;
      keys: string[];
      duplicateKeyCount: number;
    }
  | {
      kind: 'agent.tool-outcome-unknown';
      effectId: string;
      toolName: string;
      messageId: string | null;
      startedAt: string;
    }
  | {
      kind: 'delivery.outcome-unknown';
      messageId: string;
      effectId: string;
      channelType: string | null;
      startedAt: string;
    }
  | {
      kind: 'widget.start-failed';
      error: string;
      operation: 'listen';
      host: string;
      port: number;
      affectedCapabilities: string[];
      affectedCapabilityCount: number;
    }
  | {
      kind: 'widget.started';
      host: string;
      port: number;
    }
  | {
      kind: 'task.outcome';
      seriesId: string | null;
      outcomeStatus?: 'completed' | 'failed' | 'cancelled' | 'unknown';
      artifacts: Array<{
        type: 'file_changed' | 'mcp_tool_call' | 'message_sent' | 'external_call' | 'no_change';
        target: string;
        detail: string;
      }>;
      empty: boolean;
      durationMs: number;
    }
  | {
      kind: 'aggregator.silent-streak';
      seriesId: string;
      streakN: number;
      taskIds: string[];
      windowStartedAt: string;
      windowEndedAt: string;
    }
  | {
      kind: 'aggregator.error-streak';
      seriesId: string;
      streakN: number;
      taskIds: string[];
      windowStartedAt: string;
      windowEndedAt: string;
    }
  | {
      kind: 'aggregator.daily-summary';
      seriesId: string;
      windowStartedAt: string;
      windowEndedAt: string;
      totalRuns: number;
      emptyRuns: number;
      errorRuns: number;
    }
  | {
      kind: 'inbound.journal-write-failed';
      channelType: string;
      platformMessageId: string;
      idemKey: string;
      spooled: boolean;
      error: string;
    }
  | {
      kind: 'inbound.replay-dead-letter';
      idemKey: string;
      attempts: number;
      error: string;
    }
  | {
      kind: 'inbound.replay-deferred';
      reason: 'runtime-lock-held' | 'network-offline' | 'disabled';
      bootId: string;
      pendingRows: number;
    }
  | {
      kind: 'inbound.route-failed';
      channelType: string;
      idemKey: string;
      attempts: number;
      retryInMs: number;
      error: string;
    }
  | {
      kind: 'inbound.route-recovered';
      channelType: string;
      idemKey: string;
      attempts: number;
    }
  | {
      kind: 'feed.score-write-failed';
      itemId: number;
      attempts: number;
      error: string;
      errorCode?: string;
    }
  | {
      kind: 'email.digest-evidence-downgraded';
      operationId: string;
      emailIds: string;
      downgradedCount: number;
      coveredCount: number;
      issues: string;
    }
  | {
      kind: 'email.fetch-stale';
      reason: 'config-missing' | 'no-successful-fetch';
      lastSuccessfulFetchAt: string | null;
      staleHours: number | null;
      configPath: string;
      accounts: string;
      error: string;
    }
  | {
      kind: 'email.fetch-completed';
      accounts: Array<{
        account: string;
        type: string;
        status: 'ok' | 'cooldown' | 'failed' | 'rate-limited';
        fetched: number;
        listed: number | null;
        alreadyStored: number | null;
        deferred: number;
        failedMessages: number;
        cooldownMs: number | null;
      }>;
      inserted: number;
      complete: boolean;
      lookbackHours: number;
      durationMs: number;
    }
  | {
      kind: 'email.fetch-recovered';
      reason: 'config-missing' | 'no-successful-fetch';
      lastSuccessfulFetchAt: string | null;
      staleHours: number | null;
      configPath: string;
      accounts: string;
    }
  | {
      kind: 'email.gate-failed';
      emailId: number;
      attempts: number;
      model: string;
      error: string;
    }
  | {
      kind: 'hermes.review-handed';
      item: string;
      text: string;
    }
  | {
      kind: 'soul.mail-wake';
      emails: number;
      sent: number;
    }
  | {
      kind: 'soul.mail-wake-failed';
      mailCheck: string;
      emails: number;
      sent: number;
      reason: 'task-failed' | 'task-missing' | 'stalled' | 'no-private-chat' | 'insert-failed';
      error: string;
    }
  | {
      kind: 'soul.judgement';
      judgement: SoulJudgement;
    }
  | {
      kind: 'soul.wake';
      sources: SoulWakeSourceEntry[];
      decision: 'sent' | 'not-sent';
      judgement: SoulJudgement | null;
      sent: number;
    }
  | {
      kind: 'soul.wake-failed';
      wake: string;
      sources: SoulWakeSourceEntry[];
      sent: number;
      reason: 'task-failed' | 'task-missing' | 'stalled' | 'no-private-chat' | 'insert-failed';
      error: string;
    }
  | {
      kind: 'wiki.memory-written';
      pageId: string;
      operation: 'write' | 'remove';
      memoryId: string;
      pageVersion: number | null;
      parts?: number;
    }
  | {
      kind: 'wiki.memory-writeback-failed';
      pageId: string;
      pageVersion?: number | null;
      operation: 'write' | 'remove';
      reason: 'cli-failed' | 'missing-cli' | 'label-mismatch' | 'render-failed' | 'rejected';
      error: string;
      failures: number;
    }
  | {
      kind: 'capability.unavailable-invoked';
      capability: 'browser' | 'x_scrape' | 'retrospective';
      entryPoint: string;
      operation: string;
      error: string;
    }
  | {
      kind: 'x-auth.session-expired';
      entryPoint: string;
      url: string;
      error: string;
      affectedUrls: number;
    }
  | {
      kind: 'channel.session-expired';
      channelType: string;
      accountId: string;
      error: string;
    }
  | {
      kind: 'channel.session-restored';
      channelType: string;
      accountId: string;
    }
  | {
      kind: 'runtime.route-invalid';
      routeId?: string;
      runtime?: string;
      operation: 'resolve-before-spawn';
      error: string;
      blockedMessageCount: number;
    }
  | {
      kind: 'nmem.cli-repaired';
      reason: 'missing' | 'checksum-mismatch';
      container: string;
      binPath: string;
      containerDigest: string;
      previousDigest: string | null;
      version: string | null;
    }
  | {
      kind: 'nmem.cli-repair-failed';
      reason: 'missing' | 'checksum-mismatch';
      container: string;
      binPath: string;
      stage: 'extract' | 'install';
      error: string;
    };

export type RuntimeEventKind = RuntimeEventDetail['kind'];

export const ALL_KINDS: readonly RuntimeEventKind[] = [
  'extension.handler-failed',
  'extension.service-start-failed',
  'extension.started',
  'extension.service-stop-timeout',
  'extension.service-skipped',
  'extension.service-stop-failed',
  'nmem.cli-repaired',
  'nmem.cli-repair-failed',
  'weather.source-degraded',
  'weather.source-recovered',
  'weather.digest-data-missing',
  'weather.digest-data-recovered',
  'weather.wechat-mirror-failed',
  'weather.wechat-mirror-queued',
  'weather.budget-warning',
  'weather.budget-exhausted',
  'word-daily.queued',
  'word-daily.target-unavailable',
  'backup.stale',
  'backup.recovered',
  'container.image-missing',
  'container.spawned',
  'container.exited',
  'container.killed',
  'container.heartbeat-stale',
  'container.spawn-failed',
  'container.creation-record-cleared',
  'delivery.retry-scheduled',
  'delivery.permanent-cancelled',
  'delivery.attachment-missing',
  'delivery.delivered',
  'delivery.test-captured',
  'learning.preflight-rejected',
  'routing.dropped',
  'routing.adapter-failed',
  'routing.access-gate-failed',
  'agent.sdk-error',
  'agent.mcp-tool-error',
  'agent.mcp-tool-succeeded',
  'agent.mcp-tool-not-selected',
  'group-config.tool-mention-gap',
  'group-config.tool-mentions-matched',
  'agent.review-fork-failed',
  'agent.review-fork-completed',
  'agent.review-fork-dispatched',
  'agent.chronicle-ingest-failed',
  'agent.turn-hook-failed',
  'agent.unknown-destination',
  'agent.no-message-blocks',
  'agent.outbound-write-degraded',
  'agent.inbound-read-verified',
  'agent.tool-guard-start-failed',
  'agent.tool-guard-started',
  'session.chat-blocked-by-task',
  'session.chat-block-cleared',
  'observability.snapshot-source-checked',
  'maintenance.skill-gc',
  'chronicle.applied',
  'chronicle.apply-failed',
  'chronicle.apply-retry-scheduled',
  'chronicle.dispatch-malformed',
  'chronicle.access-denied',
  'chronicle.actor-overridden',
  'chronicle.finding-case-stalled',
  'security.mount-denied',
  'security.unauthorized-clicker',
  'security.channel-request',
  'security.attachment-rejected',
  'attachment.gc',
  'host.sweep-slow',
  'host.event-loop-stall',
  'host.build-started',
  'schedule.task-failed-after-max-retries',
  'schedule.failure-receipt-undeliverable',
  'schedule.task-reset-with-backoff',
  'schedule.recurrence-compute-failed',
  'schedule.task-parked',
  'self-mod.install-failed',
  'self-mod.rebuild-failed',
  'observability.snapshot-parse-error',
  'observability.event-write-failed',
  'observability.accept-probe-failed',
  'observability.accept-probe-succeeded',
  'observability.upstream-degraded',
  'observability.upstream-recovered',
  'storage.db-vacuumed',
  'storage.db-vacuum-skipped',
  'delivery.outcome-unknown',
  'agent.tool-outcome-unknown',
  'storage.duplicate-keys',
  'widget.start-failed',
  'widget.started',
  'task.outcome',
  'aggregator.silent-streak',
  'aggregator.error-streak',
  'aggregator.daily-summary',
  'inbound.journal-write-failed',
  'inbound.replay-dead-letter',
  'inbound.replay-deferred',
  'inbound.route-failed',
  'inbound.route-recovered',
  'feed.score-write-failed',
  'email.digest-evidence-downgraded',
  'email.fetch-stale',
  'email.fetch-completed',
  'email.fetch-recovered',
  'email.gate-failed',
  'hermes.review-handed',
  'soul.mail-wake',
  'soul.mail-wake-failed',
  'soul.judgement',
  'soul.wake',
  'soul.wake-failed',
  'wiki.memory-written',
  'wiki.memory-writeback-failed',
  'capability.unavailable-invoked',
  'x-auth.session-expired',
  'channel.session-expired',
  'channel.session-restored',
  'runtime.route-invalid',
] as const;

export interface EvidenceContract {
  error: readonly string[];
  context: readonly string[];
  magnitude: readonly string[];
  magnitudeNote?: string;
}

export const UNEXPECTED_ERROR_KINDS: ReadonlySet<RuntimeEventKind> = new Set<RuntimeEventKind>([
  'observability.event-write-failed',
]);

export const EVIDENCE_CONTRACTS: Partial<Record<RuntimeEventKind, EvidenceContract>> = {
  'extension.handler-failed': {
    error: ['error', 'failureClass'],
    context: ['componentId', 'hook', 'gated'],
    magnitude: [],
    magnitudeNote: 'One event is written for each failed invocation; counts come from matching event rows.',
  },
  'extension.service-start-failed': {
    error: ['error', 'failurePolicy'],
    context: ['componentId', 'service', 'phase'],
    magnitude: [],
    magnitudeNote: 'A service starts once per Host start; one event per failed start.',
  },
  'extension.service-stop-timeout': {
    error: ['reason'],
    context: ['componentId', 'service', 'phase'],
    magnitude: ['timeoutMs'],
  },
  'extension.service-skipped': {
    error: ['unmet'],
    context: ['componentId', 'service', 'phase'],
    magnitude: [],
    magnitudeNote: 'A service starts once per Host start; one event per skipped start.',
  },
  'extension.service-stop-failed': {
    error: ['reason', 'error'],
    context: ['componentId', 'service', 'phase'],
    magnitude: [],
    magnitudeNote: 'A service stops once per Host stop; one event per failed seal or stop.',
  },
  'nmem.cli-repair-failed': {
    error: ['error', 'stage', 'reason'],
    context: ['container', 'binPath'],
    magnitude: [],
    magnitudeNote: 'Binary repair is all-or-nothing; the actionable split is `stage`, not a count of attempts.',
  },

  'word-daily.target-unavailable': {
    error: ['reason'],
    context: ['targetChannelId', 'date'],
    magnitude: [],
    magnitudeNote: 'Recorded at most once per local day; each event is one missed daily push.',
  },
  'weather.source-degraded': {
    error: ['error'],
    context: ['source', 'operation'],
    magnitude: ['failures', 'failedSince'],
  },
  'weather.source-recovered': {
    error: ['error'],
    context: ['source', 'operation'],
    magnitude: ['failures', 'failedSince'],
  },
  'weather.digest-data-missing': {
    error: ['error'],
    context: ['place', 'part'],
    magnitude: [],
    magnitudeNote:
      'One event per place and part when a morning digest first misses it; later misses while open add none.',
  },
  'weather.digest-data-recovered': {
    error: ['error'],
    context: ['place', 'part'],
    magnitude: [],
    magnitudeNote: 'One event when a later morning digest reads a part that was missing.',
  },
  'weather.wechat-mirror-failed': {
    error: ['error', 'reason'],
    context: ['scope'],
    magnitude: [],
    magnitudeNote: 'One event per digest or warning change whose WeChat copy was not queued.',
  },
  'weather.budget-warning': {
    error: ['error'],
    context: ['account', 'month', 'operation'],
    magnitude: ['used', 'limit'],
  },
  'weather.budget-exhausted': {
    error: ['error'],
    context: ['account', 'month', 'operation'],
    magnitude: ['used', 'limit'],
  },

  'backup.stale': {
    error: ['reason', 'error'],
    context: ['target', 'lastRunAt'],
    magnitude: ['ageHours'],
  },
  'backup.recovered': {
    error: ['error'],
    context: ['target', 'lastRunAt'],
    magnitude: ['ageHours'],
  },

  'container.image-missing': {
    error: ['image'],
    context: ['runtime', 'repairCommand'],
    magnitude: [],
    magnitudeNote: 'A required image is absent; startup cannot become ready until it is restored.',
  },
  'container.exited': { error: ['code', 'signal'], context: ['incarnationId'], magnitude: ['durationMs'] },
  'container.killed': { error: ['reason'], context: ['incarnationId'], magnitude: ['ageMs'] },
  'container.heartbeat-stale': {
    error: ['lastSeenAt'],
    context: ['incarnationId'],
    magnitude: ['staleForMs'],
  },
  'container.spawn-failed': {
    error: ['error'],
    context: ['operation', 'firstFailedAt'],
    magnitude: ['consecutiveFailures'],
  },

  'delivery.retry-scheduled': {
    error: ['errorClass', 'errorMessage'],
    context: ['messageId'],
    magnitude: ['attempts'],
  },
  'delivery.permanent-cancelled': {
    error: ['errorClass', 'underlyingReason', 'preconditionObserved', 'preconditionRequired'],
    context: ['messageId', 'operationType', 'courseKey', 'operationId'],
    magnitude: ['attempts'],
  },
  'delivery.attachment-missing': {
    error: ['reason'],
    context: ['messageId', 'filenames'],
    magnitude: ['missingCount'],
  },

  'learning.preflight-rejected': {
    error: ['reason', 'errorMessage', 'preconditionObserved', 'preconditionRequired'],
    context: ['messageId', 'courseKey', 'contentType'],
    magnitude: [],
    magnitudeNote:
      'One deterministic verdict per outbound row — the row is cancelled, never re-queued, so no count or ' +
      'duration axis exists here. The retry count this row burned before reaching the verdict is on the ' +
      'delivery.permanent-cancelled event emitted for the same messageId by drainSession.',
  },

  'routing.dropped': {
    error: ['reason'],
    context: ['messagingGroupId'],
    magnitude: [],
    magnitudeNote:
      'Single deterministic routing-policy decision per message — no volume/duration axis exists; ' +
      'importance is already differentiated by the `reason` enum itself (denied-by-owner vs. gate-filtered).',
  },
  'routing.access-gate-failed': {
    error: ['error', 'failureClass'],
    context: ['gate'],
    magnitude: [],
    magnitudeNote: 'One event is written for each denied message; counts come from matching event rows.',
  },
  'routing.adapter-failed': {
    error: ['error'],
    context: ['channelType', 'threadId'],
    magnitude: [],
    magnitudeNote:
      'A single adapter.subscribe()/send() call per event, not a retry loop — no count/duration is tracked ' +
      'at either emit site in src/core/router.ts.',
  },

  'agent.sdk-error': {
    error: ['rawMessage', 'classification'],
    context: ['requestId', 'provider', 'retryInFlight'],
    magnitude: ['retryStreak'],
  },
  'agent.mcp-tool-error': {
    error: ['exceptionMessage', 'errorCode'],
    context: ['tool'],
    magnitude: ['durationMs'],
  },
  'agent.mcp-tool-not-selected': {
    error: ['tool'],
    context: ['tool'],
    magnitude: [],
    magnitudeNote: 'One event per refused call; repeats come from matching event rows.',
  },
  'group-config.tool-mention-gap': {
    error: ['missingTools'],
    context: ['fragments'],
    magnitude: [],
    magnitudeNote: 'One event per changed gap at container start, repeated daily while it lasts.',
  },
  'agent.review-fork-failed': {
    error: ['errorMessage'],
    context: ['pin', 'provider'],
    magnitude: [],
    magnitudeNote:
      'One event per retrospective run, written only by the Host (src/extensions/retrospective/run-ledger.ts) when the ' +
      'report or the abandonment sweep settles the run; no retry loop or duration is tracked there.',
  },
  'agent.chronicle-ingest-failed': {
    error: ['errorMessage'],
    context: ['messageId'],
    magnitude: ['batchSize'],
  },

  'agent.turn-hook-failed': {
    error: ['rawError', 'stack'],
    context: ['hookName', 'hookOwner', 'componentId', 'phase'],
    magnitude: ['turnHookFailureCount'],
  },
  'agent.unknown-destination': {
    error: ['toName'],
    context: ['channelType', 'threadId'],
    magnitude: ['droppedBodyPreview'],
  },
  'agent.no-message-blocks': {
    error: ['droppedTextPreview'],
    context: ['channelType', 'threadId', 'turnClassification', 'sourceTaskId'],
    magnitude: ['droppedTextLength'],
  },
  'agent.outbound-write-degraded': {
    error: ['rawError', 'errorCode'],
    context: ['stage', 'messageKind'],
    magnitude: ['attempts', 'seq'],
  },
  'agent.tool-guard-start-failed': {
    error: ['attempts'],
    context: ['provider'],
    magnitude: [],
    magnitudeNote: 'One event per turn that could not start; retries and repeats come from matching event rows.',
  },
  'session.chat-blocked-by-task': {
    error: ['blockingTaskRaw'],
    context: ['blockingTaskId', 'oldestInboundId'],
    magnitude: ['oldestWaitMs', 'queuedInboundCount'],
  },

  'security.mount-denied': {
    error: ['reason'],
    context: ['requestedPath', 'containerPath'],
    magnitude: [],
    magnitudeNote: 'Single mount-request denial — no retry/duration/content-volume axis at this emit site.',
  },
  'security.unauthorized-clicker': {
    error: ['clickerId'],
    context: ['approvalId', 'expectedApprover'],
    magnitude: [],
    magnitudeNote: 'Single click-mismatch event — no repeat-click counter is tracked at this emit site.',
  },
  'security.attachment-rejected': {
    error: ['reason'],
    context: ['messageId', 'rawName'],
    magnitude: ['observed'],
  },

  'schedule.task-failed-after-max-retries': {
    error: ['reason', 'upstreamMessage'],
    context: ['messageId', 'upstreamClassification'],
    magnitude: ['tries', 'maxTries'],
  },
  'schedule.failure-receipt-undeliverable': {
    error: ['receiptError', 'failureReason'],
    context: ['messageId'],
    magnitude: ['tries'],
  },
  'schedule.recurrence-compute-failed': {
    error: ['error'],
    context: ['messageId', 'recurrence'],
    magnitude: [],
    magnitudeNote: 'A cron expression either parses or does not — no retry count or duration exists to report.',
  },
  'schedule.task-parked': {
    error: ['reason'],
    context: ['messageId'],
    magnitude: ['tries'],
  },

  'self-mod.install-failed': {
    error: ['error'],
    context: ['packages'],
    magnitude: ['packages'],
  },
  'self-mod.rebuild-failed': {
    error: ['error'],
    context: ['image'],
    magnitude: [],
    magnitudeNote: 'Single image-rebuild attempt — no retry loop or duration is tracked at this emit site.',
  },

  'chronicle.finding-case-stalled': {
    error: ['reason'],
    context: ['thresholdHours'],
    magnitude: ['count', 'oldestAgeHours'],
  },
  'chronicle.apply-failed': {
    error: ['error', 'code', 'failureClass'],
    context: ['messageId', 'op', 'sourceMessageIds', 'noticeSent'],
    magnitude: ['attempts', 'exitCode'],
  },
  'chronicle.access-denied': {
    error: ['reason'],
    context: ['route', 'op', 'messageId'],
    magnitude: [],
    magnitudeNote: 'Each refused call is one event; repeated attempts show as repeated rows.',
  },
  'chronicle.actor-overridden': {
    error: ['claimedActor'],
    context: ['route', 'op', 'actor', 'messageId'],
    magnitude: [],
    magnitudeNote: 'Each replaced signature is one event; repeated writes show as repeated rows.',
  },
  'chronicle.dispatch-malformed': {
    error: ['reason'],
    context: ['messageId'],
    magnitude: [],
    magnitudeNote: 'Malformed-payload detection is binary — no volume/duration axis at this emit site.',
  },

  'observability.snapshot-parse-error': {
    error: ['error'],
    context: ['source'],
    magnitude: [],
    magnitudeNote: 'Single parse failure per snapshot read — no retry/duration/count axis at this emit site.',
  },
  'observability.accept-probe-failed': {
    error: ['error'],
    context: ['portName', 'port'],
    magnitude: ['elapsedMs', 'consecutiveFailures'],
  },
  'observability.upstream-degraded': {
    error: ['error', 'failureClass'],
    context: ['source', 'host'],
    magnitude: ['failures', 'failedSince', 'suppressedEarlier'],
  },

  'storage.db-vacuum-skipped': {
    error: ['reason', 'error'],
    context: ['database', 'directory'],
    magnitude: ['reclaimableBytes', 'requiredFreeBytes', 'availableFreeBytes'],
  },

  'storage.duplicate-keys': {
    error: ['index'],
    context: ['keys'],
    magnitude: ['duplicateKeyCount'],
  },

  'agent.tool-outcome-unknown': {
    error: ['toolName'],
    context: ['effectId', 'messageId'],
    magnitude: ['startedAt'],
  },

  'delivery.outcome-unknown': {
    error: ['effectId'],
    context: ['messageId', 'channelType'],
    magnitude: ['startedAt'],
  },

  'widget.start-failed': {
    error: ['error'],
    context: ['operation', 'host', 'port', 'affectedCapabilities'],
    magnitude: ['affectedCapabilityCount'],
  },

  'task.outcome': {
    error: ['empty'],
    context: ['seriesId'],
    magnitude: ['durationMs', 'artifacts'],
  },
  'aggregator.silent-streak': {
    error: ['taskIds'],
    context: ['seriesId'],
    magnitude: ['streakN'],
  },
  'aggregator.error-streak': {
    error: ['taskIds'],
    context: ['seriesId'],
    magnitude: ['streakN'],
  },

  'inbound.journal-write-failed': {
    error: ['error'],
    context: ['idemKey', 'platformMessageId'],
    magnitude: [],
    magnitudeNote:
      'recordObservedSafe (src/index.ts) always retries exactly once by construction before this emits — a ' +
      'fixed, not variable, count, so there is nothing to report; severity is fixed at critical because any ' +
      'journal-write failure risks permanent message loss regardless of magnitude.',
  },
  'inbound.replay-dead-letter': {
    error: ['error'],
    context: ['idemKey'],
    magnitude: ['attempts'],
  },
  'inbound.replay-deferred': {
    error: ['reason'],
    context: ['bootId'],
    magnitude: ['pendingRows'],
  },
  'inbound.route-failed': {
    error: ['error'],
    context: ['idemKey', 'channelType'],
    magnitude: ['attempts'],
  },

  'feed.score-write-failed': {
    error: ['error', 'errorCode'],
    context: ['itemId'],
    magnitude: ['attempts'],
  },

  'email.digest-evidence-downgraded': {
    error: ['issues'],
    context: ['operationId', 'emailIds'],
    magnitude: ['downgradedCount', 'coveredCount'],
  },
  'email.fetch-stale': {
    error: ['reason', 'error'],
    context: ['configPath', 'accounts', 'lastSuccessfulFetchAt'],
    magnitude: ['staleHours'],
  },
  'email.fetch-recovered': {
    error: ['reason'],
    context: ['configPath', 'accounts', 'lastSuccessfulFetchAt'],
    magnitude: ['staleHours'],
  },
  'email.gate-failed': {
    error: ['error'],
    context: ['emailId', 'model'],
    magnitude: ['attempts'],
  },
  'soul.mail-wake-failed': {
    error: ['reason', 'error'],
    context: ['mailCheck'],
    magnitude: ['emails', 'sent'],
  },
  'soul.wake-failed': {
    error: ['reason', 'error'],
    context: ['wake'],
    magnitude: ['sent'],
  },
  'wiki.memory-writeback-failed': {
    error: ['reason', 'error'],
    context: ['pageId', 'operation'],
    magnitude: ['failures'],
  },

  'capability.unavailable-invoked': {
    error: ['error', 'capability'],
    context: ['entryPoint', 'operation'],
    magnitude: [],
    magnitudeNote:
      'Each row is one refused invocation; the refusal is immediate and never retried, so there is no duration ' +
      'or attempt count. Importance is the number of rows per capability and entry point, counted across rows.',
  },

  'x-auth.session-expired': {
    error: ['error'],
    context: ['entryPoint', 'url'],
    magnitude: ['affectedUrls'],
  },

  'channel.session-expired': {
    error: ['error'],
    context: ['channelType', 'accountId'],
    magnitude: [],
    magnitudeNote: 'The whole channel is affected: no messages arrive until the login works again.',
  },

  'runtime.route-invalid': {
    error: ['error'],
    context: ['routeId', 'runtime', 'operation'],
    magnitude: ['blockedMessageCount'],
  },
};

export function getEvidenceContract(kind: string): EvidenceContract | undefined {
  return (EVIDENCE_CONTRACTS as Record<string, EvidenceContract>)[kind];
}
