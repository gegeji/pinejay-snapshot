import { recordAuditEvent } from '../../shared/db/audit-events.js';
import type { DeliveryActionContext, DeliveryActionSession } from '../../shared/contracts/delivery-action.js';
import type { AuditRedactionLevel, AuditStatus } from '../../shared/types.js';

const VALID_STATUSES = new Set<AuditStatus>(['requested', 'succeeded', 'failed', 'rejected', 'partial']);
const VALID_REDACTION_LEVELS = new Set<AuditRedactionLevel>(['standard', 'sensitive', 'secret-redacted']);

type SubmittedAuditEvent = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function nonEmptyStringValue(value: unknown): string | undefined {
  const str = stringValue(value);
  return str && str.trim().length > 0 ? str : undefined;
}

function validateSubmittedEvent(
  event: unknown,
): { ok: true; event: SubmittedAuditEvent } | { ok: false; reason: string } {
  if (!isRecord(event)) {
    return { ok: false, reason: 'missing event object' };
  }

  const missing: string[] = [];
  if (!nonEmptyStringValue(event.action)) missing.push('action');
  if (!nonEmptyStringValue(event.target_kind)) missing.push('target_kind');
  if (!nonEmptyStringValue(event.status)) missing.push('status');
  if (missing.length > 0) {
    return { ok: false, reason: `missing ${missing.join(', ')}` };
  }

  if (!VALID_STATUSES.has(event.status as AuditStatus)) {
    return { ok: false, reason: `invalid status: ${String(event.status)}` };
  }

  return { ok: true, event };
}

function trustedSessionContext(session: DeliveryActionSession): {
  sessionId: string;
  agentGroupId: string;
  messagingGroupId: string | null;
} {
  return {
    sessionId: session.id,
    agentGroupId: session.agent_group_id,
    messagingGroupId: session.messaging_group_id,
  };
}

function recordRejectedSubmission(reason: string, submittedEvent: unknown, session: DeliveryActionSession): void {
  recordAuditEvent({
    actorKind: 'system',
    actorId: 'delivery',
    action: 'record_audit_event',
    status: 'rejected',
    targetKind: 'audit_event',
    ...trustedSessionContext(session),
    summary: reason,
    metadata: { submitted_event: submittedEvent },
  });
}

function metadataFromSubmittedEvent(event: SubmittedAuditEvent): Record<string, unknown> {
  let metadata: Record<string, unknown>;

  if (isRecord(event.metadata)) {
    metadata = { ...event.metadata };
  } else if (isRecord(event.metadata_json)) {
    metadata = { ...event.metadata_json };
  } else if (typeof event.metadata_json === 'string') {
    try {
      const parsed = JSON.parse(event.metadata_json) as unknown;
      metadata = isRecord(parsed)
        ? parsed
        : {
            __audit_metadata_error: 'invalid metadata_json',
            submitted_metadata_json: event.metadata_json,
          };
    } catch {
      metadata = {
        __audit_metadata_error: 'invalid metadata_json',
        submitted_metadata_json: event.metadata_json,
      };
    }
  } else {
    metadata = {};
  }

  if (typeof event.causation_id === 'string') {
    metadata.submitted_causation_id = event.causation_id;
  }

  return metadata;
}

export async function handleRecordAuditEvent(
  content: Record<string, unknown>,
  session: DeliveryActionSession,
  context: DeliveryActionContext,
): Promise<void> {
  const validation = validateSubmittedEvent(content.event);
  if (!validation.ok) {
    recordRejectedSubmission(validation.reason, content.event, session);
    return;
  }

  const event = validation.event;
  const redactionLevel = VALID_REDACTION_LEVELS.has(event.redaction_level as AuditRedactionLevel)
    ? (event.redaction_level as AuditRedactionLevel)
    : 'standard';

  recordAuditEvent({
    actorKind: 'agent',
    actorId: session.agent_group_id,
    action: event.action as string,
    status: event.status as AuditStatus,
    targetKind: event.target_kind as string,
    ...trustedSessionContext(session),
    targetId: stringValue(event.target_id) ?? null,
    targetPath: stringValue(event.target_path) ?? null,
    targetLabel: stringValue(event.target_label) ?? null,
    operationId: stringValue(event.operation_id) ?? null,
    causationId: context.messageId,
    summary: stringValue(event.summary) ?? null,
    beforeDiff: stringValue(event.before_diff) ?? null,
    afterDiff: stringValue(event.after_diff) ?? null,
    beforeHash: stringValue(event.before_hash) ?? null,
    afterHash: stringValue(event.after_hash) ?? null,
    artifactPath: stringValue(event.artifact_path) ?? null,
    redactionLevel,
    metadata: metadataFromSubmittedEvent(event),
  });
}
