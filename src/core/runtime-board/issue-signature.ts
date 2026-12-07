import { createHash } from 'crypto';

import type { EventKindSignatureField } from '../../shared/contracts/host-hooks.js';
import { registeredEventKind, registeredEventKinds } from './registered-event-kinds.js';
import type { EventView } from './types-v2.js';

export function classifyMcpToolFailure(detail: Record<string, unknown>): 'input' | 'service' | 'unknown' {
  const code = typeof detail.errorCode === 'string' ? detail.errorCode : '';
  const error = typeof detail.exceptionMessage === 'string' ? detail.exceptionMessage : '';
  if (
    /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)$/.test(code) ||
    /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b|fetch failed|connection refused|service unavailable|host .* unreachable/i.test(
      error,
    )
  )
    return 'service';
  if (
    ['CHRONICLE_INVALID_INPUT', 'CHRONICLE_NOT_FOUND', 'UNKNOWN_OP'].includes(code) ||
    /payload must be a JSON object|provide payload or argv, not both|argv must be an array|op is required|no such (?:column|table)|ambiguous column|syntax error|more than one statement|order by term|relation audit (?:verdict|result|lease|relation coverage)|requires source fragment evidence|evidence (?:ids\/excerpts length mismatch|excerpt is not present|fragment .* outside)/i.test(
      error,
    )
  )
    return 'input';
  return 'unknown';
}

const SIG_SEP = '\u0000';

const LEGACY_ACCESS_GATE_COMPONENT = 'core:permissions';

export function detailText(event: EventView, key: string): string {
  const value = event.detail[key];
  return typeof value === 'string' ? value.trim() : '';
}

export function failureClass(event: EventView): string {
  const explicit =
    detailText(event, 'classification') || detailText(event, 'failureClass') || detailText(event, 'errorClass');
  if (explicit) return explicit.toLowerCase();
  const diagnostic = [
    event.summary,
    detailText(event, 'errorMessage'),
    detailText(event, 'exceptionMessage'),
    detailText(event, 'error'),
  ].join(' ');
  if (/401|oauth|login|credential|token|authenticate|凭据|登录/i.test(diagnostic)) return 'auth';
  if (/timeout|timed out|deadline|超时/i.test(diagnostic)) return 'timeout';
  if (/rate.?limit|429/i.test(diagnostic)) return 'rate-limit';
  return 'runtime';
}

export function seriesFamily(seriesId: string): string {
  const tokens = seriesId.split('-');
  const cut = tokens.findIndex((token) => /\d{4,}/.test(token));
  if (cut <= 0) return seriesId;
  return tokens.slice(0, cut).join('-');
}

function signatureField(event: EventView, field: EventKindSignatureField): string {
  if (typeof field === 'string') return detailText(event, field);
  if ('scope' in field) return event[field.scope] ?? '';
  return detailText(event, field.detail) || field.whenEmpty;
}

export function issueSignature(event: EventView): string {
  const registered = registeredEventKind(event.kind)?.kind.issueSignature;
  if (registered) return [event.kind, ...registered.map((field) => signatureField(event, field))].join(SIG_SEP);
  if (event.kind === 'extension.handler-failed' && detailText(event, 'componentId') === LEGACY_ACCESS_GATE_COMPONENT) {
    return 'routing.access-gate-failed';
  }
  if (event.kind === 'extension.handler-failed') {
    return [event.kind, detailText(event, 'componentId') || 'unknown', detailText(event, 'hook') || 'unknown'].join(
      SIG_SEP,
    );
  }
  if (event.kind === 'agent.no-message-blocks') {
    const source = detailText(event, 'turnClassification');
    return source ? [event.kind, source].join(SIG_SEP) : event.kind;
  }
  if (event.kind === 'session.chat-blocked-by-task') {
    return [event.kind, event.sessionId ?? '', detailText(event, 'blockingTaskId')].join(SIG_SEP);
  }
  if (event.kind === 'agent.review-fork-failed') {
    const classification = failureClass(event);
    return [
      event.kind,
      detailText(event, 'provider') || 'unknown',
      classification,
      classification === 'auth' ? 'host' : event.agentGroupId || 'host',
    ].join(SIG_SEP);
  }
  if (event.kind === 'container.spawn-failed') {
    return [event.kind, event.agentGroupId || 'host'].join(SIG_SEP);
  }
  if (event.kind === 'agent.mcp-tool-not-selected') {
    return [event.kind, detailText(event, 'tool') || 'unknown', event.agentGroupId || 'host'].join(SIG_SEP);
  }
  if (event.kind === 'group-config.tool-mention-gap') {
    return [event.kind, event.agentGroupId || 'host'].join(SIG_SEP);
  }
  if (event.kind === 'agent.tool-guard-start-failed') {
    return [event.kind, detailText(event, 'provider') || 'unknown', event.agentGroupId || 'host'].join(SIG_SEP);
  }
  if (event.kind === 'agent.sdk-error') {
    const classification = failureClass(event);
    const hostLevel =
      classification === 'auth' ||
      classification === 'quota' ||
      classification === 'rate-limit' ||
      classification === 'capacity' ||
      classification === 'network';
    return [
      event.kind,
      detailText(event, 'provider') || 'unknown',
      classification,
      hostLevel ? 'host' : event.agentGroupId || 'host',
    ].join(SIG_SEP);
  }
  if (event.kind === 'container.killed') {
    return [event.kind, detailText(event, 'reason') || 'unknown'].join(SIG_SEP);
  }
  if (
    event.kind === 'schedule.task-failed-after-max-retries' ||
    event.kind === 'schedule.failure-receipt-undeliverable'
  ) {
    return [event.kind, seriesFamily(detailText(event, 'messageId')) || 'unknown'].join(SIG_SEP);
  }
  if (event.kind === 'container.exited') {
    const oom = event.detail.oomSuspected === true;
    const code = event.detail.code;
    const exitClass = oom ? 'oom-suspected' : code === 0 ? 'clean' : `code-${String(code ?? 'unknown')}`;
    return [event.kind, exitClass].join(SIG_SEP);
  }
  if (event.kind === 'agent.mcp-tool-error') {
    const argsRedacted = event.detail.argsRedacted;
    const op =
      argsRedacted && typeof argsRedacted === 'object' && !Array.isArray(argsRedacted)
        ? (argsRedacted as Record<string, unknown>).op
        : undefined;
    return [
      event.kind,
      detailText(event, 'tool') || 'unknown',
      detailText(event, 'errorCode') || failureClass(event),
      typeof op === 'string' && op.trim() ? op.trim() : 'unknown',
    ].join(SIG_SEP);
  }
  if (event.kind.startsWith('delivery.')) {
    return [
      'delivery.lifecycle',
      detailText(event, 'channel') || detailText(event, 'channelType') || 'unknown',
      failureClass(event),
    ].join(SIG_SEP);
  }
  if (
    event.kind === 'task.outcome' ||
    event.kind === 'aggregator.silent-streak' ||
    event.kind === 'aggregator.error-streak'
  ) {
    const seriesId = detailText(event, 'seriesId') || 'unknown';
    return [event.kind, seriesFamily(seriesId)].join(SIG_SEP);
  }
  return event.kind;
}

function keyOfSignature(signature: string): string {
  return `issue-v1-${createHash('sha256').update(signature).digest('hex').slice(0, 20)}`;
}

export function issueKey(event: EventView): string {
  return keyOfSignature(issueSignature(event));
}

const CORE_SPLIT_KINDS = ['extension.handler-failed'];

export function splitsRetiredKind(event: EventView, kind: string): boolean {
  return event.kind === kind && issueSignature(event).startsWith(kind + SIG_SEP);
}

export function kindOfRetiredIssueKey(issueId: string): string | null {
  for (const kind of CORE_SPLIT_KINDS) {
    if (keyOfSignature(kind) === issueId) return kind;
  }
  for (const { kind } of registeredEventKinds()) {
    if (kind.issueSignature && keyOfSignature(kind.kind) === issueId) return kind.kind;
  }
  return null;
}
