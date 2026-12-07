import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getWritableDb } from './db/connection.js';
import { addStatements, USER_ENTITY_ID } from './db/statements.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './db/test-support.js';

const mocks = vi.hoisted(() => ({ task: vi.fn() }));
vi.mock('./host.js', () => ({
  chronicleHost: () => ({ agent: { runTask: mocks.task } }),
  chronicleRunRuntime: (provider: string) => ({ provider, runtimeRouteId: provider }),
}));
import { memberReviewPrompt, requestMemberReview } from './member-review-task.js';

let testDir: string;
let fragment: number;

function entity(name: string, type = 'group'): number {
  return Number(
    getWritableDb()
      .prepare(
        `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated)
         VALUES (?, ?, ?, '2026-01-01', '2026-01-01')`,
      )
      .run(type, name, name).lastInsertRowid,
  );
}

function told(name: string, extra: Record<string, unknown> = {}): number {
  const id = entity(name);
  addStatements(
    [
      {
        fragment_id: fragment,
        holder_id: USER_ENTITY_ID,
        content: '…',
        excerpt: '合成',
        subject_id: id,
        kind: 'happened',
        ...extra,
      },
    ],
    null,
    'test',
  );
  return id;
}

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('member-review-'));
  vi.clearAllMocks();
  mocks.task.mockReturnValue({ sessionId: 's1', taskId: 't1', created: true });
  fragment = Number(
    getWritableDb()
      .prepare(
        `INSERT INTO fragments (raw_text, conversation_date, created_at) VALUES ('合成', '2026-03-01', '2026-03-01')`,
      )
      .run().lastInsertRowid,
  );
});

afterEach(() => {
  teardownChronicleTestDb(testDir);
});

describe('requestMemberReview', () => {
  it('lists collectives that are told about and have no person as a member', () => {
    const memberless = told('读书小组');
    const withMember = told('合唱团');
    entity('没有陈述的群体');
    const company = entity('示例公司', 'organization');
    addStatements(
      [
        {
          fragment_id: fragment,
          holder_id: USER_ENTITY_ID,
          content: '…',
          excerpt: '合成',
          subject_id: entity('甲某', 'person'),
          kind: 'fact',
          attribute: 'member_of',
          object_id: withMember,
        },
        {
          fragment_id: fragment,
          holder_id: USER_ENTITY_ID,
          content: '…',
          excerpt: '合成',
          subject_id: company,
          kind: 'happened',
        },
      ],
      null,
      'test',
    );
    const result = requestMemberReview({ dryRun: true }, 'operation-1');
    expect(result.groups.map((g) => g.id)).toEqual([memberless]);
    expect(result).toMatchObject({ batches: 1, queued: 0 });
    expect(mocks.task).not.toHaveBeenCalled();
  });

  it('narrows to the requested collectives and leaves the excluded ones out', () => {
    const [a, b, c] = [told('甲组'), told('乙组'), told('丙组')];
    expect(requestMemberReview({ groupIds: [a!, b!], dryRun: true }, 'o').groups.map((g) => g.id)).toEqual([a, b]);
    expect(requestMemberReview({ excludeGroupIds: [b!], dryRun: true }, 'o').groups.map((g) => g.id)).toEqual([a, c]);
  });

  it('spreads batches over time and keys each task on the operation', () => {
    const ids = Array.from({ length: 7 }, (_, i) => told(`组${i}`));
    const now = new Date('2026-11-06T00:00:00.000Z');
    expect(requestMemberReview({}, 'operation-1', now)).toMatchObject({ batches: 2, queued: 2 });
    const [first, second] = mocks.task.mock.calls.map((c) => c[1] as Record<string, unknown>);
    expect(mocks.task.mock.calls[0]![0]).toBe('chronicle_compiler');
    expect(first).toMatchObject({
      prompt: memberReviewPrompt(ids.slice(0, 5)),
      processAfter: '2026-11-06T00:00:00.000Z',
      dedupe: 'task-id',
      recurrence: null,
      suppressResultText: true,
      session: expect.objectContaining({ kind: 'isolated-run' }),
    });
    expect(second).toMatchObject({
      prompt: memberReviewPrompt(ids.slice(5)),
      processAfter: '2026-11-06T00:10:00.000Z',
    });
  });

  it('counts only tasks it created, so a repeat of the same list queues nothing', () => {
    told('甲组');
    expect(requestMemberReview({}, 'operation-1').queued).toBe(1);
    mocks.task.mockReturnValue({ sessionId: 's1', taskId: 't1', created: false });
    expect(requestMemberReview({}, 'operation-1')).toMatchObject({ batches: 1, queued: 0 });
    const [first, repeat] = mocks.task.mock.calls.map((c) => c[1] as { id: string });
    expect(repeat!.id).toBe(first!.id);
  });

  it('gives a shorter list new tasks, so a retry does not lose the collectives left', () => {
    const ids = Array.from({ length: 7 }, (_, i) => told(`组${i}`));
    requestMemberReview({}, 'operation-1');
    requestMemberReview({ excludeGroupIds: [ids[0]!, ids[1]!] }, 'operation-1');
    const seen = mocks.task.mock.calls.map((c) => c[1] as { id: string; prompt: string });
    expect(seen).toHaveLength(3);
    expect(new Set(seen.map((t) => t.id)).size).toBe(3);
    expect(seen[2]!.prompt).toBe(memberReviewPrompt(ids.slice(2)));
  });
});
