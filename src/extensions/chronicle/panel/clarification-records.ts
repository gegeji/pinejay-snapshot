import type {
  ChronicleClarificationPage,
  ChronicleClarificationRequest,
  ChronicleClarificationTarget,
  MultiSectionResult,
  QueryTable,
} from '../../../shared/contracts/shared/chronicle-wire.js';

function parsedArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function intOrNull(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) ? n : null;
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function ids(value: unknown): number[] {
  return parsedArray(value)
    .map(intOrNull)
    .filter((id): id is number => id !== null);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function targets(value: unknown): ChronicleClarificationTarget[] {
  return parsedArray(value).map((item) => {
    const target = record(item);
    return {
      type: textOrNull(target.type) ?? 'none',
      id: intOrNull(target.id),
      date: textOrNull(target.date),
      note: textOrNull(target.note),
    };
  });
}

export function clarificationRequestRecord(row: Record<string, unknown>): ChronicleClarificationRequest {
  return {
    id: intOrNull(row.id) ?? 0,
    requestType: textOrNull(row.request_type) ?? '',
    riskLevel: textOrNull(row.risk_level),
    status: textOrNull(row.status) ?? '',
    question: textOrNull(row.question) ?? '',
    context: textOrNull(row.context),
    sourceFragmentIds: ids(row.source_fragment_ids),
    relatedEntityIds: ids(row.related_entity_ids),
    relatedEventIds: ids(row.related_event_ids),
    relatedTargets: targets(row.related_targets),
    relatedEntities: parsedArray(row.related_entities).flatMap((item) => {
      const entity = record(item);
      const id = intOrNull(entity.id);
      return id === null
        ? []
        : [
            {
              id,
              name: textOrNull(entity.name),
              canonicalName: textOrNull(entity.canonical_name),
              type: textOrNull(entity.type),
            },
          ];
    }),
    relatedEvents: parsedArray(row.related_events).flatMap((item) => {
      const event = record(item);
      const id = intOrNull(event.id);
      return id === null ? [] : [{ id, title: textOrNull(event.title), date: textOrNull(event.sub) }];
    }),
    createdAt: textOrNull(row.created_at) ?? '',
    lastAskedAt: textOrNull(row.last_asked_at),
    nextAskAfter: textOrNull(row.next_ask_after),
    askedCount: intOrNull(row.asked_count) ?? 0,
    resolvedAt: textOrNull(row.resolved_at),
    resolutionFragmentId: intOrNull(row.resolution_fragment_id),
    resolutionNote: textOrNull(row.resolution_note),
    createdBy: textOrNull(row.created_by),
    statusActor: textOrNull(row.status_actor),
    statusChangedAt: textOrNull(row.status_changed_at),
    statusReason: textOrNull(row.status_reason),
    auditorRunId: intOrNull(row.auditor_run_id),
  };
}

const LIST_HEADING = 'Clarification requests';
const PAGE_HEADING = 'Clarification requests page';

export function withClarificationRecords(payload: unknown): unknown {
  const value = record(payload);
  if (Array.isArray(value.rows)) {
    const table = value as unknown as QueryTable;
    return { ...table, requests: table.rows.map(clarificationRequestRecord) };
  }
  if (Array.isArray(value.sections)) {
    const multi = value as unknown as MultiSectionResult;
    const list = multi.sections.find((section) => section.heading === LIST_HEADING)?.table.rows ?? [];
    const pageRow = record(multi.sections.find((section) => section.heading === PAGE_HEADING)?.table.rows[0]);
    const page: ChronicleClarificationPage = {
      limit: intOrNull(pageRow.limit) ?? 0,
      offset: intOrNull(pageRow.offset) ?? 0,
      total: intOrNull(pageRow.total) ?? 0,
      hasMore: pageRow.has_more === 1 || pageRow.has_more === true,
    };
    return { ...multi, requests: list.map(clarificationRequestRecord), page };
  }
  return payload;
}
