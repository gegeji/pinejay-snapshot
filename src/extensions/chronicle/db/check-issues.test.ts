import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';
import { getWritableDb } from './connection.js';
import { addClarificationRequest } from './writes-topics.js';
import { checkIssue } from './check-issues.js';
import { updateField } from './updates-deletes.js';

let testDir: string;
let entityId: number;
beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('panel-check-'));
  entityId = Number(
    getWritableDb()
      .prepare(
        `INSERT INTO entities(type,canonical_name,display_name,first_mentioned,last_updated) VALUES ('person','A','A','2026-10-01','2026-10-01')`,
      )
      .run().lastInsertRowid,
  );
});
afterEach(() => teardownChronicleTestDb(testDir));
function issue(
  changes = [{ table: 'entities', id: entityId, field: 'display_name', before: 'A', after: 'B', label: '姓名' }],
) {
  return addClarificationRequest(
    {
      requestType: 'person_name',
      riskLevel: 'medium',
      question: '姓名是否有误？',
      context: JSON.stringify({ description: '原文依据', suggestion: { changes, explanation: '更正姓名' } }),
      sourceFragmentIds: '[]',
      relatedEntityIds: JSON.stringify([entityId]),
    },
    'auditor',
  ).id;
}
function status(id: number) {
  return (getWritableDb().prepare('SELECT status FROM clarification_requests WHERE id=?').get(id) as { status: string })
    .status;
}

describe('check request detail', () => {
  it('reads named typed references without duplicate entity ids or legacy event facts', () => {
    const id = addClarificationRequest(
      {
        requestType: 'person_name',
        riskLevel: 'low',
        question: 'Typed reference?',
        sourceFragmentIds: '[]',
        relatedTargets: JSON.stringify([
          { type: 'entity', id: entityId },
          { type: 'day', date: '2026-08-12' },
        ]),
      },
      'auditor',
    ).id;
    const row = checkIssue(id).rows[0];
    expect(JSON.parse(String(row.related_entities))).toEqual([expect.objectContaining({ id: entityId, label: 'A' })]);
    expect(JSON.parse(String(row.related_targets))).toContainEqual({ type: 'day', date: '2026-08-12' });
  });
  it('does not expose or confirm retired metadata suggestions, including direct Host field updates', () => {
    const id = issue([
      { table: 'entities', id: entityId, field: 'metadata', before: '', after: '{"gender":"female"}', label: '性别' },
    ]);
    expect(checkIssue(id).rows[0].suggestion).toBeNull();
    expect(() =>
      updateField({ table: 'entities', id: entityId, field: 'metadata', value: '{"gender":"female"}' }, 'host'),
    ).toThrow('not allowed');
    expect(getWritableDb().prepare('SELECT display_name FROM entities WHERE id=?').get(entityId)).toEqual({
      display_name: 'A',
    });
    expect(status(id)).toBe('open');
  });

  it('ignores event suggestions without closing the issue', () => {
    const eventId = 7;
    const id = addClarificationRequest(
      {
        requestType: 'date_conflict',
        riskLevel: 'medium',
        question: '日期是否正确？',
        sourceFragmentIds: '[]',
        context: JSON.stringify({
          suggestion: {
            changes: [
              { table: 'events', id: eventId, field: 'title', before: '旧标题', after: '新标题', label: '名称' },
            ],
          },
        }),
      },
      'auditor',
    ).id;
    expect(checkIssue(id).rows[0].suggestion).toBeNull();
    expect(() =>
      updateField({ table: 'events' as never, id: eventId, field: 'title', value: '新标题' }, 'host'),
    ).toThrow('unknown table');
    expect(status(id)).toBe('open');
  });
  it('does not expose arbitrary fields or unrelated records as executable suggestions', () => {
    const id = issue([
      { table: 'entities', id: entityId + 1, field: 'display_name', before: 'A', after: 'B', label: '姓名' },
    ]);
    expect(checkIssue(id).rows[0].suggestion).toBeNull();
  });
});
