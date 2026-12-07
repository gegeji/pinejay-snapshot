import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { getWritableDb } from './connection.js';
import { ChronicleInvalidInputError } from './helpers.js';
import { updateField } from './updates-deletes.js';
import { resolveWriteArgv } from './write-contract.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';
import {
  addPendingTopic,
  resolvePendingTopic,
  addClarificationRequest,
  markClarificationAsked,
  resolveClarificationRequest,
  updateClarificationRequest,
  addSourceDocument,
  TOPICS_OPS,
  type ClarificationResolutionStatus,
} from './writes-topics.js';

let testDir: string;

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('writes-topics-'));
});

afterEach(() => {
  teardownChronicleTestDb(testDir);
});

function lastAudit(
  table: string,
  rowId: string,
):
  | { actor: string; action: string; reason: string | null; new_values: string | null; old_values: string | null }
  | undefined {
  const db = getWritableDb();
  return db
    .prepare(
      `SELECT actor, action, reason, new_values, old_values
         FROM audit_log
        WHERE table_name = ? AND row_id = ?
        ORDER BY id DESC LIMIT 1`,
    )
    .get(table, rowId) as
    | { actor: string; action: string; reason: string | null; new_values: string | null; old_values: string | null }
    | undefined;
}

function auditCount(table: string, rowId: string): number {
  const db = getWritableDb();
  return (
    db.prepare(`SELECT COUNT(*) AS c FROM audit_log WHERE table_name = ? AND row_id = ?`).get(table, rowId) as {
      c: number;
    }
  ).c;
}

describe('addPendingTopic', () => {
  it('inserts a pending_topic with defaults and writes one audit row', () => {
    const r = addPendingTopic({ topic: '想找时间聊聊新项目' }, '编纂官');
    expect(r.id).toBeGreaterThan(0);
    expect(r.message).toBe(`Pending topic added (id=${r.id}): 想找时间聊聊新项目`);

    const db = getWritableDb();
    const row = db.prepare(`SELECT * FROM pending_topics WHERE id = ?`).get(r.id) as Record<string, unknown>;
    expect(row.topic).toBe('想找时间聊聊新项目');
    expect(row.context).toBeNull();
    expect(row.status).toBe('pending');
    expect(row.priority).toBe('normal');
    expect(row.conversation_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const audit = lastAudit('pending_topics', String(r.id));
    expect(audit?.action).toBe('INSERT');
    expect(audit?.reason).toBe('add-pending-topic');
    expect(audit?.actor).toBe('编纂官');
  });

  it('persists context, entity_ids, typed targets, explicit priority + conv_date', () => {
    const r = addPendingTopic(
      {
        topic: 'follow up on X',
        context: 'mentioned at dinner',
        sourceFragmentId: null,
        relatedEntityIds: '[3,4]',
        relatedTargets: '[{"type":"day","date":"2024-12-01"}]',
        priority: 'high',
        conversationDate: '2024-12-01',
      },
      'actor',
    );
    const db = getWritableDb();
    const row = db.prepare(`SELECT * FROM pending_topics WHERE id = ?`).get(r.id) as Record<string, unknown>;
    expect(row.context).toBe('mentioned at dinner');
    expect(row.related_entity_ids).toBe('[3,4]');
    expect(JSON.parse(String(row.related_targets))).toEqual([{ type: 'day', date: '2024-12-01' }]);
    expect(row.priority).toBe('high');
    expect(row.conversation_date).toBe('2024-12-01');
  });

  it('rejects empty topic', () => {
    expect(() => addPendingTopic({ topic: '' }, 'a')).toThrow(/topic required/);
  });

  it('rejects new legacy event references on every topic/request write boundary', () => {
    const request = {
      requestType: 'person_name',
      riskLevel: 'low' as const,
      question: 'Name?',
      sourceFragmentIds: '[]',
    };
    expect(() => addPendingTopic({ topic: 't', relatedEventIds: '[7]' }, 'a')).toThrow('retired');
    expect(() => addClarificationRequest({ ...request, relatedEventIds: '[7]' }, 'a')).toThrow('retired');
    const topic = addPendingTopic({ topic: 't' }, 'a').id;
    const id = addClarificationRequest(request, 'a').id;
    expect(() =>
      updateField({ table: 'pending_topics', id: topic, field: 'related_event_ids', value: '[7]' }, 'a'),
    ).toThrow('not allowed');
    expect(() => updateClarificationRequest({ id, field: 'related_event_ids', value: '[7]' }, 'a')).toThrow(
      'not allowed',
    );
    expect(() => addSourceDocument({ documentType: 'other', rawContent: 'x', relatedEventIds: '[7]' }, 'a')).toThrow(
      'retired',
    );
    expect(() =>
      updateClarificationRequest({ id, field: 'related_targets', value: '[{"type":"day","date":"2025-02-30"}]' }, 'a'),
    ).toThrow('valid');
    expect(() => addPendingTopic({ topic: 'invalid', relatedTargets: '[{"type":"none"}]' }, 'a')).toThrow('note');
    expect(() => addPendingTopic({ topic: 'invalid', relatedTargets: '[{"type":"entity","id":999999}]' }, 'a')).toThrow(
      'not found',
    );
    updateClarificationRequest(
      { id, field: 'related_targets', value: '[{"type":"none","note":"No occurrence"}]' },
      'a',
    );
    expect(getWritableDb().prepare('SELECT related_targets FROM clarification_requests WHERE id=?').get(id)).toEqual({
      related_targets: '[{"type":"none","note":"No occurrence"}]',
    });
  });
});

describe('resolvePendingTopic', () => {
  it('marks status=resolved and audits the transition', () => {
    const created = addPendingTopic({ topic: 't' }, 'a');
    const r = resolvePendingTopic({ id: created.id, resolutionFragmentId: null }, 'a');
    expect(r.message).toBe(`Pending topic #${created.id} resolved`);

    const db = getWritableDb();
    const row = db.prepare(`SELECT status, resolved_at FROM pending_topics WHERE id = ?`).get(created.id) as Record<
      string,
      unknown
    >;
    expect(row.status).toBe('resolved');
    expect(typeof row.resolved_at).toBe('string');

    const audit = lastAudit('pending_topics', String(created.id));
    expect(audit?.action).toBe('UPDATE');
    expect(audit?.reason).toBe('resolve-pending-topic');
    expect(audit?.old_values).not.toBeNull();
    expect(audit?.new_values).not.toBeNull();
  });

  it('throws when topic id is missing', () => {
    expect(() => resolvePendingTopic({ id: 99999 }, 'a')).toThrow(/pending_topic#99999 not found/);
  });
});

describe('addClarificationRequest — atomic insert-or-existing', () => {
  it('first call inserts a new row + one audit row', () => {
    const r = addClarificationRequest(
      {
        requestType: 'entity_merge',
        riskLevel: 'medium',
        question: '同学A 是张三还是李四？',
        sourceFragmentIds: '[12,15]',
      },
      'editor',
    );
    expect(r.inserted).toBe(true);
    expect(r.id).toBeGreaterThan(0);
    expect(r.message).toMatch(/Clarification request added/);

    const db = getWritableDb();
    const row = db.prepare(`SELECT * FROM clarification_requests WHERE id = ?`).get(r.id) as Record<string, unknown>;
    expect(row.request_type).toBe('entity_merge');
    expect(row.risk_level).toBe('medium');
    expect(row.status).toBe('open');
    expect(row.source_fragment_ids).toBe('[12,15]');
    expect(row.related_entity_ids).toBe('[]');

    expect(auditCount('clarification_requests', String(r.id))).toBe(1);
    const audit = lastAudit('clarification_requests', String(r.id));
    expect(audit?.action).toBe('INSERT');
    expect(audit?.reason).toBe('add-clarification-request');
  });

  it('second call with same key while status="open" returns existing row + no new audit', () => {
    const first = addClarificationRequest(
      {
        requestType: 'entity_merge',
        riskLevel: 'medium',
        question: 'dup-question',
        sourceFragmentIds: '[1]',
      },
      'editor',
    );
    expect(first.inserted).toBe(true);
    const before = auditCount('clarification_requests', String(first.id));

    const second = addClarificationRequest(
      {
        requestType: 'entity_merge',
        riskLevel: 'high',
        question: 'dup-question',
        sourceFragmentIds: '[1]',
      },
      'editor',
    );
    expect(second.inserted).toBe(false);
    expect(second.id).toBe(first.id);
    expect(second.message).toBe(`Clarification request already open (id=${first.id})`);

    expect(auditCount('clarification_requests', String(first.id))).toBe(before);
    const db = getWritableDb();
    const count = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM clarification_requests
             WHERE request_type='entity_merge' AND question='dup-question' AND source_fragment_ids='[1]'`,
        )
        .get() as { c: number }
    ).c;
    expect(count).toBe(1);
  });

  it('after resolving the first, a new call with the same key DOES insert (index only covers open/asked)', () => {
    const first = addClarificationRequest(
      {
        requestType: 'entity_merge',
        riskLevel: 'medium',
        question: 'recurring-question',
        sourceFragmentIds: '[5]',
      },
      'editor',
    );
    resolveClarificationRequest({ id: first.id, status: 'resolved' }, 'editor');

    const second = addClarificationRequest(
      {
        requestType: 'entity_merge',
        riskLevel: 'medium',
        question: 'recurring-question',
        sourceFragmentIds: '[5]',
      },
      'editor',
    );
    expect(second.inserted).toBe(true);
    expect(second.id).not.toBe(first.id);

    const db = getWritableDb();
    const all = db
      .prepare(
        `SELECT id, status FROM clarification_requests
           WHERE request_type='entity_merge' AND question='recurring-question' AND source_fragment_ids='[5]'
           ORDER BY id ASC`,
      )
      .all() as Array<{ id: number; status: string }>;
    expect(all.length).toBe(2);
    expect(all[0]!.status).toBe('resolved');
    expect(all[1]!.status).toBe('open');
  });

  it('rejects invalid risk_level', () => {
    expect(() =>
      addClarificationRequest(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { requestType: 'date_conflict', riskLevel: 'critical' as any, question: 'q', sourceFragmentIds: '[1]' },
        'a',
      ),
    ).toThrow(/risk_level must be one of high, medium, low/);
  });

  it('rejects malformed next_ask_after', () => {
    expect(() =>
      addClarificationRequest(
        {
          requestType: 'date_conflict',
          riskLevel: 'low',
          question: 'q',
          sourceFragmentIds: '[1]',
          nextAskAfter: 'tomorrow',
        },
        'a',
      ),
    ).toThrow(/ISO timestamp/);
  });

  it('also dedupes when first row is in status="asked"', () => {
    const first = addClarificationRequest(
      { requestType: 'date_conflict', riskLevel: 'low', question: 'q-asked', sourceFragmentIds: '[9]' },
      'a',
    );
    markClarificationAsked({ id: first.id }, 'a');
    const second = addClarificationRequest(
      { requestType: 'date_conflict', riskLevel: 'low', question: 'q-asked', sourceFragmentIds: '[9]' },
      'a',
    );
    expect(second.inserted).toBe(false);
    expect(second.id).toBe(first.id);
  });
});

describe('markClarificationAsked', () => {
  it('moves open→asked, increments asked_count, defaults next_ask_after to +7d, audits', () => {
    const created = addClarificationRequest(
      { requestType: 'date_conflict', riskLevel: 'low', question: 'q', sourceFragmentIds: '[1]' },
      'a',
    );
    const r = markClarificationAsked({ id: created.id }, 'a');
    expect(r.message).toBe(`Clarification request #${created.id} marked asked`);

    const db = getWritableDb();
    const row = db.prepare(`SELECT * FROM clarification_requests WHERE id = ?`).get(created.id) as Record<
      string,
      unknown
    >;
    expect(row.status).toBe('asked');
    expect(row.asked_count).toBe(1);
    expect(typeof row.last_asked_at).toBe('string');
    expect(typeof row.next_ask_after).toBe('string');
    const next = new Date(String(row.next_ask_after)).getTime();
    expect(next - Date.now()).toBeGreaterThan(6 * 24 * 3600 * 1000);
    expect(next - Date.now()).toBeLessThan(8 * 24 * 3600 * 1000);

    const audit = lastAudit('clarification_requests', String(created.id));
    expect(audit?.action).toBe('UPDATE');
    expect(audit?.reason).toBe('mark-clarification-asked');
  });

  it('honours an explicit next_ask_after timestamp', () => {
    const created = addClarificationRequest(
      { requestType: 'date_conflict', riskLevel: 'low', question: 'q2', sourceFragmentIds: '[1]' },
      'a',
    );
    markClarificationAsked({ id: created.id, nextAskAfter: '2030-01-01T00:00:00Z' }, 'a');
    const db = getWritableDb();
    const row = db.prepare(`SELECT next_ask_after FROM clarification_requests WHERE id = ?`).get(created.id) as {
      next_ask_after: string;
    };
    expect(row.next_ask_after).toBe('2030-01-01T00:00:00Z');
  });

  it('rejects when current status is not open/asked', () => {
    const created = addClarificationRequest(
      { requestType: 'date_conflict', riskLevel: 'low', question: 'q3', sourceFragmentIds: '[1]' },
      'a',
    );
    resolveClarificationRequest({ id: created.id, status: 'resolved' }, 'a');
    expect(() => markClarificationAsked({ id: created.id }, 'a')).toThrow(/cannot be marked asked/);
  });

  it('throws when id missing', () => {
    expect(() => markClarificationAsked({ id: 999 }, 'a')).toThrow(/clarification_request#999 not found/);
  });

  it('rejects invalid next_ask_after', () => {
    const created = addClarificationRequest(
      { requestType: 'date_conflict', riskLevel: 'low', question: 'q4', sourceFragmentIds: '[1]' },
      'a',
    );
    expect(() => markClarificationAsked({ id: created.id, nextAskAfter: 'soon' }, 'a')).toThrow(/ISO timestamp/);
  });
});

describe('resolveClarificationRequest', () => {
  it('closes as resolved + writes audit', () => {
    const created = addClarificationRequest(
      { requestType: 'date_conflict', riskLevel: 'low', question: 'q', sourceFragmentIds: '[1]' },
      'a',
    );
    const r = resolveClarificationRequest({ id: created.id, status: 'resolved', note: 'user confirmed' }, 'a');
    expect(r.message).toBe(`Clarification request #${created.id} closed as resolved`);
    const db = getWritableDb();
    const row = db.prepare(`SELECT * FROM clarification_requests WHERE id = ?`).get(created.id) as Record<
      string,
      unknown
    >;
    expect(row.status).toBe('resolved');
    expect(row.resolution_note).toBe('user confirmed');
    expect(typeof row.resolved_at).toBe('string');

    const audit = lastAudit('clarification_requests', String(created.id));
    expect(audit?.action).toBe('UPDATE');
    expect(audit?.reason).toBe('resolve-clarification-request');
  });

  it('rejects invalid status', () => {
    const created = addClarificationRequest(
      { requestType: 'date_conflict', riskLevel: 'low', question: 'q', sourceFragmentIds: '[1]' },
      'a',
    );
    expect(() =>
      resolveClarificationRequest(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { id: created.id, status: 'closed' as any },
        'a',
      ),
    ).toThrow(/resolution status must be resolved, user_unknown, or dismissed/);
  });

  it('throws when row missing', () => {
    expect(() => resolveClarificationRequest({ id: 12345, status: 'dismissed' }, 'a')).toThrow(/not found/);
  });

  it('refuses to resolve a request that is already closed and keeps its note', () => {
    const created = addClarificationRequest(
      { requestType: 'date_conflict', riskLevel: 'low', question: 'q', sourceFragmentIds: '[1]' },
      'a',
    );
    resolveClarificationRequest({ id: created.id, status: 'resolved', note: 'first' }, 'a');
    expect(() =>
      resolveClarificationRequest({ id: created.id, status: 'dismissed', note: 'late', callerSessionId: 's' }, 'a'),
    ).toThrow(ChronicleInvalidInputError);
    const row = getWritableDb()
      .prepare(`SELECT status, resolution_note FROM clarification_requests WHERE id = ?`)
      .get(created.id);
    expect(row).toEqual({ status: 'resolved', resolution_note: 'first' });
  });

  describe('with a stored panel answer', () => {
    function answered(status: 'pending' | 'failed', sessionId: string | null): { id: number; note: string } {
      const created = addClarificationRequest(
        { requestType: 'date_conflict', riskLevel: 'low', question: 'q', sourceFragmentIds: '[1]' },
        'a',
      );
      const note = JSON.stringify({ kind: 'panel-answer', text: '是姑甲', status, operationId: 'op', sessionId });
      updateClarificationRequest({ id: created.id, field: 'resolution_note', value: note }, 'panel');
      return { id: created.id, note };
    }
    const row = (id: number) =>
      getWritableDb().prepare(`SELECT status, resolution_note FROM clarification_requests WHERE id = ?`).get(id);

    it.each([
      ['another adjudication session', 'pending', 'answer-session', 'round-session'],
      ['an unstamped agent call', 'pending', 'answer-session', ''],
      ['any agent before the answer task is recorded', 'pending', null, ''],
      ['another session after the answer task failed', 'failed', 'answer-session', 'round-session'],
    ] as const)('refuses %s and changes nothing', (_label, status, owner, caller) => {
      const { id, note } = answered(status, owner);
      const before = auditCount('clarification_requests', String(id));
      expect(() =>
        resolveClarificationRequest({ id, status: 'resolved', note: '核查官裁定', callerSessionId: caller }, '核查官'),
      ).toThrow(/panel answer/);
      expect(() =>
        TOPICS_OPS['resolve-clarification-request']!([String(id), 'dismissed', '', 'x', caller], 'a'),
      ).toThrow(/panel answer/);
      expect(() => TOPICS_OPS['update-clarification-request']!([String(id), 'resolution_note', 'x'], '编纂官')).toThrow(
        /panel answer/,
      );
      expect(row(id)).toEqual({ status: 'open', resolution_note: note });
      expect(auditCount('clarification_requests', String(id))).toBe(before);
    });

    it('lets the session handling the answer close the request', () => {
      const { id } = answered('pending', 'answer-session');
      TOPICS_OPS['resolve-clarification-request']!(
        [String(id), 'resolved', '', '按用户回答修正', 'answer-session'],
        '核查官',
      );
      expect(row(id)).toEqual({ status: 'resolved', resolution_note: '按用户回答修正' });
    });

    it("lets Host code acting on the user's own decision close the request", () => {
      const { id } = answered('pending', 'answer-session');
      resolveClarificationRequest({ id, status: 'dismissed', note: '用户不同意' }, 'panel');
      expect(row(id)).toEqual({ status: 'dismissed', resolution_note: '用户不同意' });
    });

    it('leaves other agent calls alone when the note is not a panel answer', () => {
      const created = addClarificationRequest(
        { requestType: 'date_conflict', riskLevel: 'low', question: 'q', sourceFragmentIds: '[1]' },
        'a',
      );
      updateClarificationRequest({ id: created.id, field: 'resolution_note', value: '{"kind":"other"}' }, 'a');
      resolveClarificationRequest({ id: created.id, status: 'resolved', note: 'ok', callerSessionId: 'round' }, 'a');
      expect(row(created.id)).toEqual({ status: 'resolved', resolution_note: 'ok' });
    });
  });
});

describe('updateClarificationRequest', () => {
  it('updates an allowlisted scalar field + writes per-field diff audit', () => {
    const created = addClarificationRequest(
      { requestType: 'date_conflict', riskLevel: 'low', question: 'q', sourceFragmentIds: '[1]' },
      'a',
    );
    const r = updateClarificationRequest({ id: created.id, field: 'context', value: 'extra background' }, 'a');
    expect(r.message).toBe(`Updated clarification_requests#${created.id}: context = extra background`);

    const db = getWritableDb();
    const row = db.prepare(`SELECT context FROM clarification_requests WHERE id = ?`).get(created.id) as {
      context: string;
    };
    expect(row.context).toBe('extra background');

    const audit = lastAudit('clarification_requests', String(created.id));
    expect(audit?.action).toBe('UPDATE');
    const oldDiff = JSON.parse(audit?.old_values ?? '{}');
    const newDiff = JSON.parse(audit?.new_values ?? '{}');
    expect(oldDiff).toEqual({ context: null });
    expect(newDiff).toEqual({ context: 'extra background' });
  });

  describe('resolution_note on a closed request', () => {
    const row = (id: number) =>
      getWritableDb().prepare(`SELECT status, resolution_note FROM clarification_requests WHERE id = ?`).get(id);
    function closed(status: ClarificationResolutionStatus): number {
      const created = addClarificationRequest(
        { requestType: 'date_conflict', riskLevel: 'low', question: 'q', sourceFragmentIds: '[1]' },
        'a',
      );
      resolveClarificationRequest({ id: created.id, status, note: '按用户回答修正' }, 'panel');
      return created.id;
    }

    it.each(['resolved', 'user_unknown', 'dismissed'] as const)(
      'refuses agent rewrites once %s and changes nothing',
      (status) => {
        const id = closed(status);
        const before = auditCount('clarification_requests', String(id));
        expect(() =>
          TOPICS_OPS['update-clarification-request']!([String(id), 'resolution_note', '编辑改写'], '编纂官'),
        ).toThrow(ChronicleInvalidInputError);
        expect(() =>
          TOPICS_OPS['update-clarification-request']!([String(id), 'resolution_note', 'NULL'], '编纂官'),
        ).toThrow(/already/);
        expect(() =>
          updateClarificationRequest(
            { id, field: 'resolution_note', value: 'x', callerSessionId: 'answer-session' },
            '核查官',
          ),
        ).toThrow(/already/);
        expect(row(id)).toEqual({ status, resolution_note: '按用户回答修正' });
        expect(auditCount('clarification_requests', String(id))).toBe(before);
      },
    );

    it("still lets Host code acting on the user's own decision rewrite it", () => {
      const id = closed('resolved');
      updateClarificationRequest({ id, field: 'resolution_note', value: '用户补充说明' }, 'panel');
      expect(row(id)).toEqual({ status: 'resolved', resolution_note: '用户补充说明' });
    });

    it('leaves other fields and open or asked requests editable by agents', () => {
      const id = closed('resolved');
      TOPICS_OPS['update-clarification-request']!([String(id), 'context', '补充背景'], '编纂官');
      const open = addClarificationRequest(
        { requestType: 'date_conflict', riskLevel: 'low', question: 'q2', sourceFragmentIds: '[1]' },
        'a',
      ).id;
      TOPICS_OPS['update-clarification-request']!([String(open), 'resolution_note', '草稿'], '编纂官');
      getWritableDb().prepare(`UPDATE clarification_requests SET status = 'asked' WHERE id = ?`).run(open);
      TOPICS_OPS['update-clarification-request']!([String(open), 'resolution_note', '追问后'], '编纂官');
      expect(row(open)).toEqual({ status: 'asked', resolution_note: '追问后' });
    });
  });

  it('NULL literal sets column to NULL', () => {
    const created = addClarificationRequest(
      { requestType: 'date_conflict', riskLevel: 'low', question: 'q', sourceFragmentIds: '[1]', context: 'initial' },
      'a',
    );
    updateClarificationRequest({ id: created.id, field: 'context', value: 'NULL' }, 'a');
    const db = getWritableDb();
    const row = db.prepare(`SELECT context FROM clarification_requests WHERE id = ?`).get(created.id) as {
      context: string | null;
    };
    expect(row.context).toBeNull();
  });

  it('validates risk_level value', () => {
    const created = addClarificationRequest(
      { requestType: 'date_conflict', riskLevel: 'low', question: 'q', sourceFragmentIds: '[1]' },
      'a',
    );
    expect(() => updateClarificationRequest({ id: created.id, field: 'risk_level', value: 'urgent' }, 'a')).toThrow(
      /risk_level must be one of high, medium, low/,
    );
  });

  it('validates next_ask_after ISO timestamp', () => {
    const created = addClarificationRequest(
      { requestType: 'date_conflict', riskLevel: 'low', question: 'q', sourceFragmentIds: '[1]' },
      'a',
    );
    expect(() => updateClarificationRequest({ id: created.id, field: 'next_ask_after', value: 'soon' }, 'a')).toThrow(
      /UTC timestamp/,
    );
    expect(() =>
      updateClarificationRequest({ id: created.id, field: 'next_ask_after', value: 'NULL' }, 'a'),
    ).not.toThrow();
  });

  it('rejects fields outside the allowlist', () => {
    const created = addClarificationRequest(
      { requestType: 'date_conflict', riskLevel: 'low', question: 'q', sourceFragmentIds: '[1]' },
      'a',
    );
    expect(() => updateClarificationRequest({ id: created.id, field: 'status', value: 'resolved' }, 'a')).toThrow(
      /not allowed for clarification_requests/,
    );
    expect(() => updateClarificationRequest({ id: created.id, field: 'asked_count', value: '5' }, 'a')).toThrow(
      /not allowed for clarification_requests/,
    );
  });

  it('throws when row missing', () => {
    expect(() => updateClarificationRequest({ id: 9999, field: 'context', value: 'x' }, 'a')).toThrow(/not found/);
  });
});

describe('addSourceDocument', () => {
  it('inserts a source_document with minimal fields and writes audit', () => {
    const r = addSourceDocument({ documentType: 'article', rawContent: 'body of text' }, 'a');
    expect(r.id).toBeGreaterThan(0);
    expect(r.message).toBe(`Source document added (id=${r.id}, type=article)`);

    const db = getWritableDb();
    const row = db.prepare(`SELECT * FROM source_documents WHERE id = ?`).get(r.id) as Record<string, unknown>;
    expect(row.document_type).toBe('article');
    expect(row.raw_content).toBe('body of text');
    expect(row.title).toBeNull();
    expect(row.metadata).toBeNull();
    expect(row.conversation_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const audit = lastAudit('source_documents', String(r.id));
    expect(audit?.action).toBe('INSERT');
    expect(audit?.reason).toBe('add-source-document');
  });

  it('persists optional metadata fields', () => {
    const r = addSourceDocument(
      {
        title: 'Some article',
        author: 'Jane',
        publication: 'Magazine',
        originalDate: '2020-01-15',
        documentType: 'article',
        rawContent: 'body',
        summary: 'short summary',
        url: 'https://example.com',
        relatedEntityIds: '[3]',
        relatedEventIds: '[]',
        sourceFragmentId: null,
        conversationDate: '2024-02-02',
      },
      'a',
    );
    const db = getWritableDb();
    const row = db.prepare(`SELECT * FROM source_documents WHERE id = ?`).get(r.id) as Record<string, unknown>;
    expect(row.title).toBe('Some article');
    expect(row.author).toBe('Jane');
    expect(row.publication).toBe('Magazine');
    expect(row.original_date).toBe('2020-01-15');
    expect(row.summary).toBe('short summary');
    expect(row.url).toBe('https://example.com');
    expect(row.related_entity_ids).toBe('[3]');
    expect(row.conversation_date).toBe('2024-02-02');
  });

  it('rejects missing document_type and raw_content', () => {
    expect(() => addSourceDocument({ documentType: '', rawContent: 'x' }, 'a')).toThrow(/document_type required/);
    expect(() => addSourceDocument({ documentType: 'article', rawContent: '' }, 'a')).toThrow(/raw_content required/);
  });
});

describe('TOPICS_OPS argv dispatch', () => {
  it('add-pending-topic accepts positional args', () => {
    const out = TOPICS_OPS['add-pending-topic']!(
      ['lunch with X', 'mentioned twice', '', '[2]', '', 'high', '2024-05-01'],
      'argv',
    );
    expect(out.message).toMatch(/Pending topic added/);
  });

  it('add-clarification-request roundtrips through argv → handler', () => {
    const out = TOPICS_OPS['add-clarification-request']!(
      ['entity_merge', 'medium', '同学A 是谁？', 'context-text', '[12]', '[3]', '', ''],
      'argv',
    );
    expect(out.message).toMatch(/Clarification request added/);

    const dup = TOPICS_OPS['add-clarification-request']!(
      ['entity_merge', 'medium', '同学A 是谁？', 'context-text', '[12]', '[3]', '', ''],
      'argv',
    );
    expect(dup.message).toMatch(/already open/);
  });

  it('mark-clarification-asked + resolve-clarification-request via argv', () => {
    const made = TOPICS_OPS['add-clarification-request']!(['date_conflict', 'low', 'q', '', '[1]', '', '', ''], 'argv');
    const idMatch = /id=(\d+)/.exec(made.message);
    expect(idMatch).not.toBeNull();
    const id = idMatch![1]!;

    const asked = TOPICS_OPS['mark-clarification-asked']!([id], 'argv');
    expect(asked.message).toBe(`Clarification request #${id} marked asked`);

    const resolved = TOPICS_OPS['resolve-clarification-request']!([id, 'resolved', '', 'note text'], 'argv');
    expect(resolved.message).toBe(`Clarification request #${id} closed as resolved`);
  });

  it('update-clarification-request via argv', () => {
    const made = TOPICS_OPS['add-clarification-request']!(['date_conflict', 'low', 'q', '', '[1]', '', '', ''], 'argv');
    const id = /id=(\d+)/.exec(made.message)![1]!;
    const out = TOPICS_OPS['update-clarification-request']!([id, 'context', 'new context'], 'argv');
    expect(out.message).toBe(`Updated clarification_requests#${id}: context = new context`);
  });

  it('add-source-document via argv', () => {
    const out = TOPICS_OPS['add-source-document']!(
      ['T', 'A', 'P', '2020-01-01', 'article', 'body', 'sum', 'https://x', '[]', '[]', '', ''],
      'argv',
    );
    expect(out.message).toMatch(/Source document added/);
  });

  it('resolve-pending-topic via argv', () => {
    const created = TOPICS_OPS['add-pending-topic']!(['topic-x'], 'argv');
    const id = /id=(\d+)/.exec(created.message)![1]!;
    const out = TOPICS_OPS['resolve-pending-topic']!([id, ''], 'argv');
    expect(out.message).toBe(`Pending topic #${id} resolved`);
  });
});

describe('addClarificationRequest — same question on the same fragments, any wording', () => {
  const ask = (over: Partial<Parameters<typeof addClarificationRequest>[0]> = {}, actor = 'editor') =>
    addClarificationRequest(
      {
        requestType: 'person_name',
        riskLevel: 'high',
        question: '示例读书会上“他们”是谁？',
        sourceFragmentIds: '[3976,3977]',
        proposerSessionId: 'sess-a',
        ...over,
      },
      actor,
    );
  const rows = () =>
    getWritableDb().prepare(`SELECT id, status FROM clarification_requests ORDER BY id`).all() as Array<{
      id: number;
      status: string;
    }>;

  it('returns the waiting request when another session words the same question differently', () => {
    const first = ask({ proposerSessionId: 'sess-a' });
    const second = ask({ question: '请问读书会里说话的“他们”指哪几位？', proposerSessionId: 'sess-b' });

    expect(second).toMatchObject({ id: first.id, inserted: false });
    expect(second.message).toContain(`id=${first.id}`);
    expect(rows()).toEqual([{ id: first.id, status: 'open' }]);
    expect(auditCount('clarification_requests', String(first.id))).toBe(1);
  });

  it('also matches an asked request, and a reordered or repeated fragment list', () => {
    const first = ask();
    markClarificationAsked({ id: first.id }, 'editor');

    const again = ask({ question: '换一种问法', sourceFragmentIds: '[3977, 3976, 3977]' });
    expect(again).toMatchObject({ id: first.id, inserted: false });
    expect(rows()).toHaveLength(1);
  });

  it('keeps overlapping but unequal fragment sets as separate questions', () => {
    const a = ask({ sourceFragmentIds: '[3976]' });
    const b = ask({ sourceFragmentIds: '[3976,3977]', question: '另一问' });
    const c = ask({ sourceFragmentIds: '[3977,3978]', question: '再一问' });
    expect(new Set([a.id, b.id, c.id]).size).toBe(3);
    expect(rows()).toHaveLength(3);
  });

  it('keeps different request types and requests naming different entities apart', () => {
    const name = ask();
    const pairA = ask({ requestType: 'person_merge', question: '甲和乙？', relatedEntityIds: '[2,3]' });
    const pairB = ask({ requestType: 'person_merge', question: '丙和丁？', relatedEntityIds: '[4,5]' });
    expect(new Set([name.id, pairA.id, pairB.id]).size).toBe(3);

    const loose = ask({ requestType: 'person_merge', question: '另问' });
    expect(loose).toMatchObject({ id: pairA.id, inserted: false });
    const specific = ask({ requestType: 'entity_merge', question: '泛问' });
    const later = ask({ requestType: 'entity_merge', question: '具体问', relatedEntityIds: '[7,8]' });
    expect(later).toMatchObject({ id: specific.id, inserted: false });
  });

  it('never folds requests that have no source fragments', () => {
    const a = ask({
      requestType: 'entity_merge',
      sourceFragmentIds: '[]',
      question: '甲与乙？',
      relatedEntityIds: '[2,3]',
    });
    const b = ask({
      requestType: 'entity_merge',
      sourceFragmentIds: '[]',
      question: '丙与丁？',
      relatedEntityIds: '[4,5]',
    });
    const c = ask({ requestType: 'entity_merge', sourceFragmentIds: '[]', question: '戊与己？' });
    expect(new Set([a.id, b.id, c.id]).size).toBe(3);
  });

  it('does not fold a request a Host rule files, which keys its own requests', () => {
    const first = ask();
    const rule = ask({ question: '规则提出的另一问', proposerSessionId: null }, 'host-rule');
    expect(rule.inserted).toBe(true);
    expect(rule.id).not.toBe(first.id);
  });

  it('carries the pending statements of a folded proposal to the request that stays', () => {
    const pending = (n: number) => ({ fragment_id: n, excerpt: '示例', kind: 'happened', content: '待填 ' + n });
    const context = (statements: unknown[]) => JSON.stringify({ evidence: '无', pending_statements: statements });
    const first = ask({ context: context([pending(1)]) });
    const second = ask({
      question: '另一种问法',
      context: context([pending(1), pending(2)]),
      proposerSessionId: 'sess-b',
    });

    expect(second).toMatchObject({ id: first.id, inserted: false });
    const stored = getWritableDb().prepare('SELECT context FROM clarification_requests WHERE id = ?').get(first.id) as {
      context: string;
    };
    expect(JSON.parse(stored.context).pending_statements).toEqual([pending(1), pending(2)]);
    expect(auditCount('clarification_requests', String(first.id))).toBe(2);
  });

  it('folds into a request that holds a panel answer without touching the answer', () => {
    const first = ask({ context: JSON.stringify({ pending_statements: [] }) });
    const answer = JSON.stringify({ kind: 'panel-answer', text: '示例回答', status: 'pending', operationId: 'op-1' });
    getWritableDb().prepare('UPDATE clarification_requests SET resolution_note = ? WHERE id = ?').run(answer, first.id);
    const second = ask({ question: '另问', context: JSON.stringify({ pending_statements: [{ fragment_id: 3 }] }) });
    expect(second).toMatchObject({ id: first.id, inserted: false });
    const row = getWritableDb()
      .prepare('SELECT context, resolution_note FROM clarification_requests WHERE id = ?')
      .get(first.id) as {
      context: string;
      resolution_note: string;
    };
    expect(row.resolution_note).toBe(answer);
    expect(JSON.parse(row.context).pending_statements).toEqual([{ fragment_id: 3 }]);
  });

  it('keeps a proposal as its own request when the waiting context is not readable', () => {
    const first = ask({ context: 'not json' });
    const second = ask({ question: '另问', context: JSON.stringify({ pending_statements: [{ fragment_id: 3 }] }) });
    expect(second.inserted).toBe(true);
    expect(second.id).not.toBe(first.id);
  });

  it('asks again once the earlier request is closed', () => {
    const first = ask();
    resolveClarificationRequest({ id: first.id, status: 'resolved', note: '已答' }, 'editor');
    const next = ask({ question: '新的问法' });
    expect(next.inserted).toBe(true);
    expect(next.id).not.toBe(first.id);
  });

  it('answers through the write op with the existing id', () => {
    const first = TOPICS_OPS['add-clarification-request'](
      ['person_name', 'high', '问法一', '', '[3976,3977]'],
      'editor',
    );
    const second = TOPICS_OPS['add-clarification-request'](
      ['person_name', 'high', '问法二', '', '[3976,3977]', '', '', '', '', 'sess-b'],
      'editor',
    );
    const id = /id=(\d+)/.exec(first.message)?.[1];
    expect(second.message).toContain(`id=${id}`);
    expect(second.message).not.toMatch(/added/);
  });
});

describe('add-clarification-request — source fragment ids that cannot be compared', () => {
  const propose = (fields: Record<string, unknown>, sessionId: string) => {
    const argv = resolveWriteArgv('add-clarification-request', undefined, {
      request_type: 'person_name',
      risk_level: 'high',
      question: '示例读书会上“他们”是谁？',
      ...fields,
    });
    while (argv.length < 9) argv.push('');
    argv[9] = sessionId;
    return TOPICS_OPS['add-clarification-request']!(argv, 'chronicle_compiler');
  };
  const count = () =>
    (getWritableDb().prepare(`SELECT COUNT(*) AS n FROM clarification_requests`).get() as { n: number }).n;

  it.each([
    ['a comma list', '3976,3977'],
    ['a bare number', 3976],
    ['an object', { ids: [3976, 3977] }],
    ['an array of non-ids', ['甲', '乙']],
    ['a JSON array written as a string inside a string', JSON.stringify(JSON.stringify([3976, 3977]))],
  ])('refuses %s instead of asking the waiting question again', (_label, sourceFragmentIds) => {
    propose({ source_fragment_ids: [3976, 3977] }, 'sess-a');
    expect(count()).toBe(1);

    expect(() =>
      propose({ source_fragment_ids: sourceFragmentIds, question: '请问读书会里说话的“他们”指哪几位？' }, 'sess-b'),
    ).toThrow(ChronicleInvalidInputError);
    expect(count()).toBe(1);
  });

  it('still folds the same fragments written as strings or in another order', () => {
    const first = propose({ source_fragment_ids: [3976, 3977] }, 'sess-a');
    const again = propose({ source_fragment_ids: '["3977", "3976"]', question: '换一种问法' }, 'sess-b');
    const id = /id=(\d+)/.exec(first.message)![1];
    expect(again.message).toContain(`already open (id=${id})`);
    expect(count()).toBe(1);
  });
});
