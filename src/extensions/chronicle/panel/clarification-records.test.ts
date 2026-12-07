import { describe, expect, it } from 'vitest';

import { withClarificationRecords } from './clarification-records.js';

const row = {
  id: 12,
  request_type: 'person_name',
  risk_level: 'high',
  status: 'open',
  question: 'Who is Sam?',
  context: null,
  source_fragment_ids: '[4,5]',
  related_entity_ids: '[3]',
  related_event_ids: '[9]',
  related_targets: '[{"type":"occurrence","id":7},{"type":"day","date":"2026-05-01"}]',
  related_entities:
    '[{"id":3,"label":"实体 #3","sub":null,"type":null,"name":null,"canonical_name":null},{"id":7,"label":"Sam","sub":"Samuel","type":"person","name":"Sam","canonical_name":"Samuel"}]',
  related_events: '[{"id":9,"label":"事件 #9","sub":null,"title":null}]',
  created_at: '2026-05-02T00:00:00Z',
  last_asked_at: null,
  next_ask_after: null,
  asked_count: 0,
  resolved_at: null,
  resolution_fragment_id: null,
  resolution_note: null,
  created_by: '审计官',
  status_actor: '审计官',
  status_changed_at: '2026-05-02T00:00:00Z',
  status_reason: 'create',
  auditor_run_id: 31,
  total_count: 1,
};

describe('clarification request records', () => {
  it('adds typed records with id arrays and stored names beside the table rows', () => {
    const table = { columns: Object.keys(row), rows: [row] };
    const payload = withClarificationRecords(table) as typeof table & { requests: unknown[] };
    expect(payload.rows).toBe(table.rows);
    expect(payload.requests).toEqual([
      {
        id: 12,
        requestType: 'person_name',
        riskLevel: 'high',
        status: 'open',
        question: 'Who is Sam?',
        context: null,
        sourceFragmentIds: [4, 5],
        relatedEntityIds: [3],
        relatedEventIds: [9],
        relatedTargets: [
          { type: 'occurrence', id: 7, date: null, note: null },
          { type: 'day', id: null, date: '2026-05-01', note: null },
        ],
        relatedEntities: [
          { id: 3, name: null, canonicalName: null, type: null },
          { id: 7, name: 'Sam', canonicalName: 'Samuel', type: 'person' },
        ],
        relatedEvents: [{ id: 9, title: null, date: null }],
        createdAt: '2026-05-02T00:00:00Z',
        lastAskedAt: null,
        nextAskAfter: null,
        askedCount: 0,
        resolvedAt: null,
        resolutionFragmentId: null,
        resolutionNote: null,
        createdBy: '审计官',
        statusActor: '审计官',
        statusChangedAt: '2026-05-02T00:00:00Z',
        statusReason: 'create',
        auditorRunId: 31,
      },
    ]);
  });

  it('adds the page of a with_total read and leaves unreadable JSON as empty lists', () => {
    const broken = { ...row, source_fragment_ids: 'not json', related_entities: '{"id":1}' };
    const payload = withClarificationRecords({
      sections: [
        { heading: 'Clarification requests', table: { columns: [], rows: [broken] } },
        {
          heading: 'Clarification requests page',
          table: { columns: [], rows: [{ limit: 1, offset: 0, total: 4, has_more: 1 }] },
        },
      ],
    }) as { requests: Array<{ sourceFragmentIds: number[]; relatedEntities: unknown[] }>; page: unknown };
    expect(payload.page).toEqual({ limit: 1, offset: 0, total: 4, hasMore: true });
    expect(payload.requests[0]!.sourceFragmentIds).toEqual([]);
    expect(payload.requests[0]!.relatedEntities).toEqual([]);
  });
});
