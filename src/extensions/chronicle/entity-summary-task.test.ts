import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { setupChronicleTestDb, teardownChronicleTestDb } from './db/test-support.js';
import { getWritableDb } from './db/connection.js';
import { _resetForTest } from './chronicle-writer.js';
import { setEntitySummary } from './db/entity-summaries.js';

const mocks = vi.hoisted(() => ({ task: vi.fn() }));
vi.mock('./host.js', () => ({ chronicleHost: () => ({ agent: { runTask: mocks.task } }) }));
import { entitySummaryPrompt, requestPanelSummary } from './entity-summary-task.js';

let testDir: string;
let person: number;
beforeEach(() => {
  _resetForTest();
  ({ testDir } = setupChronicleTestDb('entity-summary-task-'));
  vi.clearAllMocks();
  mocks.task.mockReturnValue({ sessionId: 's1', taskId: 't1', created: true });
  const db = getWritableDb();
  person = Number(
    db
      .prepare(
        `INSERT INTO entities(type,canonical_name,display_name,first_mentioned,last_updated) VALUES ('person','示例甲','示例甲','2026-01-01','2026-01-01')`,
      )
      .run().lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO fragments(raw_text, conversation_date, created_at) VALUES ('合成', '2026-09-01', '2026-09-01')`,
  ).run();
  const insert = db.prepare(
    `INSERT INTO statements (fragment_id, span_start, span_end, excerpt, subject_id, kind, content, holder_id, said_at, rank, created_at, created_by)
     VALUES (1, 0, 2, '合成', ?, 'fact', ?, 1, '2026-09-01', 'normal', '2026-10-01', 'test')`,
  );
  const ids = Array.from({ length: 20 }, (_, i) => Number(insert.run(person, `内容${i}`).lastInsertRowid));
  setEntitySummary([String(person), '示例甲的概要。', JSON.stringify(ids.slice(0, 2)), '', ''], '编纂官');
});
afterEach(() => {
  _resetForTest();
  teardownChronicleTestDb(testDir);
});

describe('requestPanelSummary', () => {
  it('marks the entity, then asks the compiler for it in its own run', async () => {
    const result = await requestPanelSummary(person, 'operation-1', 'alice');
    expect(result).toMatchObject({ queued: true, requestedAt: expect.any(String) });
    expect(getWritableDb().prepare('SELECT regen_requested_at FROM entity_summaries').get()).toEqual({
      regen_requested_at: (result as { requestedAt: string }).requestedAt,
    });
    expect(mocks.task).toHaveBeenCalledWith(
      'chronicle_compiler',
      expect.objectContaining({
        prompt: entitySummaryPrompt(person),
        recurrence: null,
        route: null,
        suppressResultText: true,
        dedupe: 'task-id',
        session: expect.objectContaining({ kind: 'isolated-run' }),
      }),
    );
    expect(entitySummaryPrompt(person)).toContain(`实体 ${person}`);
  });

  it('keeps the request when the task cannot be queued, and refuses an entity with no summary', async () => {
    mocks.task.mockImplementationOnce(() => {
      throw new Error('queue unavailable');
    });
    expect(await requestPanelSummary(person, 'operation-2', 'alice')).toMatchObject({ queued: false });
    expect(getWritableDb().prepare('SELECT regen_requested_at FROM entity_summaries').get()).toEqual({
      regen_requested_at: expect.any(String),
    });
    expect(await requestPanelSummary(9999, 'operation-3', 'alice')).toMatchObject({ notFound: true });
    expect(mocks.task).toHaveBeenCalledTimes(1);
  });
});
