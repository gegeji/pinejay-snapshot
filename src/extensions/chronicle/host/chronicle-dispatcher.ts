import type Database from 'better-sqlite3';

import { apply as chronicleApply, type ChronicleApplyResult } from '../chronicle-writer.js';
import { flushPendingTraceStart } from './chronicle-trace-emit.js';
import { authorizeContainerWrite, containerWriteActor, CONTAINER_WRITE_GRANTS } from '../db/access-policy.js';
import { recordChronicleAccessDenied, recordChronicleActorOverridden } from './access-denied.js';
import { markDelivered, cancelDelivery } from '../../../shared/db/session-db.js';
import { recordRuntimeEvent } from '../../../shared/db/runtime-events.js';
import { settleUsageRecord } from '../../../core/delivery/delivery-usage-record.js';
import { log } from '../../../shared/log.js';

export const CHRONICLE_COMMAND_KIND = 'chronicle_command';

export const RECORD_USAGE_OP = 'record-usage';

export interface ChronicleOutboundRow {
  id: string;
  kind: string;
  content: string;
}

export interface ChronicleCommandPayload {
  op: string;
  argv: string[];
  actor: string;
}

export interface ChronicleDispatchContext {
  agentGroupId: string;
  sessionId: string;
}

export interface ChronicleCommandDispatchContext extends ChronicleDispatchContext {
  attempts: number;
  scheduleRetry: (lastError: string) => Promise<{ attempts: number; nextAttemptAt: string }>;
}

export const CHRONICLE_LOCK_RETRY_MAX_ATTEMPTS = 7;

export interface ChronicleCommandExhausted {
  agentGroupId: string;
  sessionId: string;
  outboundMessageId: string;
  op: string;
  sourceMessageIds: string[];
  rawText: string | null;
  attempts: number;
  error: string;
}

export interface ChronicleCommandDispatchHooks {
  onRetriesExhausted?: (failure: ChronicleCommandExhausted) => boolean;
}

const ADD_FRAGMENT_IF_NEW_OP = 'add-fragment-if-new';
const COMPLETE_TRACE_OP = 'complete-trace';

export type WithChronicleInboundDb = <T>(fn: (db: Database.Database) => T) => Promise<T>;

export async function dispatchChronicleCommandScoped(
  msg: ChronicleOutboundRow,
  ctx: ChronicleCommandDispatchContext,
  withInboundDb: WithChronicleInboundDb,
  hooks: ChronicleCommandDispatchHooks = {},
): Promise<void> {
  const parsed = parsePayload(msg.content);
  if (!parsed.ok) {
    recordMalformed(ctx, 'chronicle.dispatch-malformed', 'chronicle_command', msg.id, parsed.reason);
    await withInboundDb((inDb) => cancelDelivery(inDb, msg.id, `chronicle-malformed: ${parsed.reason}`));
    return;
  }

  const payload = parsed.value;

  if (payload.op === RECORD_USAGE_OP) {
    await settleUsageRecord(msg, payload.argv[0], ctx, withInboundDb);
    return;
  }

  const decision = authorizeContainerWrite({ op: payload.op, agentGroupId: ctx.agentGroupId, route: 'outbound' });
  if (!decision.ok) {
    recordChronicleAccessDenied({
      agentGroupId: ctx.agentGroupId,
      sessionId: ctx.sessionId,
      route: 'outbound-command',
      op: payload.op,
      reason: decision.reason,
      messageId: msg.id,
    });
    await withInboundDb((inDb) => cancelDelivery(inDb, msg.id, `chronicle-access-denied: ${decision.reason}`));
    return;
  }

  const sessionSlot = CONTAINER_WRITE_GRANTS[payload.op]?.sessionSlot;
  const argv =
    sessionSlot === undefined
      ? payload.argv
      : [...Array.from({ length: sessionSlot }, (_, i) => payload.argv[i] ?? ''), ctx.sessionId];

  const { actor, overridden } = containerWriteActor({
    op: payload.op,
    agentGroupId: ctx.agentGroupId,
    claimed: payload.actor,
  });

  const startLocked = payload.op === COMPLETE_TRACE_OP ? await flushPendingTraceStart(argv[0] ?? '') : null;
  const result = startLocked ?? (await chronicleApply({ op: payload.op, argv, actor }));

  if (result.ok) {
    await withInboundDb((inDb) => markDelivered(inDb, msg.id, null));
    if (overridden !== null) {
      recordChronicleActorOverridden({
        agentGroupId: ctx.agentGroupId,
        sessionId: ctx.sessionId,
        route: 'outbound-command',
        op: payload.op,
        claimedActor: overridden,
        actor,
        messageId: msg.id,
      });
    }
    recordCommandSuccess(msg, ctx, payload, result);
    return;
  }

  const attempts = ctx.attempts + 1;
  if (result.failureClass === 'upstream-transient') {
    if (attempts < CHRONICLE_LOCK_RETRY_MAX_ATTEMPTS) {
      const retry = await ctx.scheduleRetry(`chronicle-apply-${result.code}: ${result.error}`);
      recordCommandRetry(msg, ctx, payload, result, retry);
      return;
    }
    await withInboundDb((inDb) =>
      cancelDelivery(inDb, msg.id, `chronicle-apply-failed: ${result.code} after ${attempts} attempts (locked)`),
    );
    const noticeSent = notifyExhausted(msg, ctx, payload, result, attempts, hooks);
    recordCommandFailure(msg, ctx, payload, result, attempts, noticeSent);
    return;
  }

  recordCommandFailure(msg, ctx, payload, result, attempts, false);
  await withInboundDb((inDb) => cancelDelivery(inDb, msg.id, `chronicle-apply-failed: ${result.code}`));
}

function sourceMessageIdsOf(payload: ChronicleCommandPayload): string[] {
  if (payload.op !== ADD_FRAGMENT_IF_NEW_OP) return [];
  try {
    const parsed: unknown = JSON.parse(payload.argv[1] ?? '');
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function notifyExhausted(
  msg: ChronicleOutboundRow,
  ctx: ChronicleDispatchContext,
  payload: ChronicleCommandPayload,
  result: Extract<ChronicleApplyResult, { ok: false }>,
  attempts: number,
  hooks: ChronicleCommandDispatchHooks,
): boolean {
  if (payload.op !== ADD_FRAGMENT_IF_NEW_OP || !hooks.onRetriesExhausted) return false;
  try {
    return hooks.onRetriesExhausted({
      agentGroupId: ctx.agentGroupId,
      sessionId: ctx.sessionId,
      outboundMessageId: msg.id,
      op: payload.op,
      sourceMessageIds: sourceMessageIdsOf(payload),
      rawText: payload.argv[0] ?? null,
      attempts,
      error: result.error,
    });
  } catch (err) {
    log.warn('chronicle ingest failure notice failed', {
      sessionId: ctx.sessionId,
      messageId: msg.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

function recordMalformed(
  ctx: ChronicleDispatchContext,
  kind: 'chronicle.dispatch-malformed',
  summaryLabel: string,
  messageId: string,
  reason: string,
): void {
  recordRuntimeEvent({
    severity: 'error',
    summary: `${summaryLabel} payload malformed: ${reason}`,
    agentGroupId: ctx.agentGroupId,
    sessionId: ctx.sessionId,
    detail: {
      kind,
      messageId,
      reason,
    },
  });
}

function recordCommandSuccess(
  msg: ChronicleOutboundRow,
  ctx: ChronicleDispatchContext,
  payload: ChronicleCommandPayload,
  result: Extract<ChronicleApplyResult, { ok: true }>,
): void {
  recordRuntimeEvent({
    severity: 'info',
    summary: `chronicle.${payload.op} applied`,
    agentGroupId: ctx.agentGroupId,
    sessionId: ctx.sessionId,
    detail: {
      kind: 'chronicle.applied',
      messageId: msg.id,
      op: payload.op,
      durationMs: result.durationMs,
    },
  });
}

function recordCommandRetry(
  msg: ChronicleOutboundRow,
  ctx: ChronicleDispatchContext,
  payload: ChronicleCommandPayload,
  result: Extract<ChronicleApplyResult, { ok: false }>,
  retry: { attempts: number; nextAttemptAt: string },
): void {
  const sourceMessageIds = sourceMessageIdsOf(payload);
  log.info('chronicle command locked out, retry scheduled', {
    sessionId: ctx.sessionId,
    agentGroupId: ctx.agentGroupId,
    messageId: msg.id,
    op: payload.op,
    sourceMessageIds,
    attempts: retry.attempts,
    nextAttemptAt: retry.nextAttemptAt,
    error: result.error,
  });
  recordRuntimeEvent({
    severity: 'info',
    summary: `chronicle.${payload.op} locked, retry ${retry.attempts}/${CHRONICLE_LOCK_RETRY_MAX_ATTEMPTS - 1} scheduled`,
    agentGroupId: ctx.agentGroupId,
    sessionId: ctx.sessionId,
    detail: {
      kind: 'chronicle.apply-retry-scheduled',
      messageId: msg.id,
      op: payload.op,
      sourceMessageIds: sourceMessageIds.length > 0 ? sourceMessageIds.join(',') : null,
      code: result.code,
      error: result.error,
      attempts: retry.attempts,
      nextAttemptAt: retry.nextAttemptAt,
    },
  });
}

function recordCommandFailure(
  msg: ChronicleOutboundRow,
  ctx: ChronicleDispatchContext,
  payload: ChronicleCommandPayload,
  result: Extract<ChronicleApplyResult, { ok: false }>,
  attempts: number,
  noticeSent: boolean,
): void {
  const sourceMessageIds = sourceMessageIdsOf(payload);
  const exhausted = result.failureClass === 'upstream-transient';
  log.warn(exhausted ? 'chronicle command lock retries exhausted' : 'chronicle command apply failed', {
    sessionId: ctx.sessionId,
    agentGroupId: ctx.agentGroupId,
    messageId: msg.id,
    op: payload.op,
    sourceMessageIds,
    attempts,
    code: result.code,
    error: result.error,
  });
  recordRuntimeEvent({
    severity: 'error',
    summary: exhausted
      ? `chronicle.${payload.op} still locked after ${attempts} attempts: ${result.code}`
      : `chronicle.${payload.op} apply failed: ${result.code}`,
    agentGroupId: ctx.agentGroupId,
    sessionId: ctx.sessionId,
    detail: {
      kind: 'chronicle.apply-failed',
      messageId: msg.id,
      op: payload.op,
      sourceMessageIds: sourceMessageIds.length > 0 ? sourceMessageIds.join(',') : null,
      code: result.code,
      failureClass: result.failureClass ?? null,
      error: result.error,
      attempts,
      noticeSent,
      stderr: result.stderr,
      exitCode: result.exitCode,
    },
  });
}

type ParseOutcome = { ok: true; value: ChronicleCommandPayload } | { ok: false; reason: string };

function parsePayload(raw: string): ParseOutcome {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, reason: `json-parse: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (parsed === null || typeof parsed !== 'object') {
    return { ok: false, reason: 'not-object' };
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.op !== 'string' || obj.op.length === 0) {
    return { ok: false, reason: 'missing-op' };
  }
  if (!Array.isArray(obj.argv)) {
    return { ok: false, reason: 'missing-argv' };
  }
  if (!obj.argv.every((a) => typeof a === 'string')) {
    return { ok: false, reason: 'argv-non-string-element' };
  }
  if (typeof obj.actor !== 'string' || obj.actor.length === 0) {
    return { ok: false, reason: 'missing-actor' };
  }
  return { ok: true, value: { op: obj.op, argv: obj.argv as string[], actor: obj.actor } };
}
