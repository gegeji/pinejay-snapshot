import { describe, expect, it } from 'vitest';

import { sameClarificationScope } from './clarification-scope.js';

const row = (targets?: unknown[]) => ({
  request_type: 'date_conflict',
  source_fragment_ids: '[3]',
  related_entity_ids: '[5]',
  ...(targets ? { related_targets: JSON.stringify(targets) } : {}),
});

describe('sameClarificationScope', () => {
  it('tells apart requests that differ only in the old event they are about', () => {
    const about = (id: number) => row([{ type: 'day', date: '2026-02-01', legacy_event_id: id }]);
    expect(sameClarificationScope(about(1), about(2))).toBe(false);
    expect(sameClarificationScope(about(1), about(1))).toBe(true);
  });

  it('treats a request without old events as compatible with one that has them', () => {
    expect(sameClarificationScope(row(), row([{ type: 'day', date: '2026-02-01', legacy_event_id: 1 }]))).toBe(true);
    expect(sameClarificationScope(row(), row())).toBe(true);
  });
});
