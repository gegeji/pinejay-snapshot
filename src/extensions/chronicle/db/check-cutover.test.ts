import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { rejudgeWithContext, removeOldChecks } from './check-cutover.js';
import {
  addSuspects,
  budgetAllows,
  callBudget,
  recordCall,
  suspectRow,
  TIER_BACKLOG,
  TIER_MANUAL,
  TIER_NEW,
} from './check-suspects.js';
import { getWritableDb } from './connection.js';
import { addStatements } from './statements.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';

let testDir: string;
beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('check-cutover-'));
});
afterEach(() => teardownChronicleTestDb(testDir));

const db = () => getWritableDb();

function oldMachinery() {
  const f = Number(
    db()
      .prepare(
        `INSERT INTO fragments (raw_text, conversation_date, created_at) VALUES ('示例甲来了。', '2000-01-03', '2000-01-03T00:00:00Z')`,
      )
      .run().lastInsertRowid,
  );
  const [sid] = addStatements(
    [{ fragment_id: f, excerpt: '示例甲来了', subject_id: 1, kind: 'happened', content: '示例甲来了。', holder_id: 1 }],
    'test',
    'test',
  ).ids;
  db().exec(`
    CREATE TABLE finding_cases (id INTEGER PRIMARY KEY, target_id TEXT NOT NULL);
    CREATE TABLE check_records (id INTEGER PRIMARY KEY, check_kind TEXT);
    CREATE TABLE check_table_versions (name TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 0);
    CREATE TRIGGER check_version_statements_insert AFTER INSERT ON statements BEGIN
      INSERT OR REPLACE INTO check_table_versions (name, version) VALUES ('statements', 1);
    END;`);
  db().prepare(`INSERT INTO finding_cases (id, target_id) VALUES (7, ?)`).run(String(sid));
  const ask = (context: unknown, question: string) =>
    Number(
      db()
        .prepare(
          `INSERT INTO clarification_requests (request_type, risk_level, question, context, source_fragment_ids, status, created_at)
           VALUES ('correction_target', 'medium', ?, ?, ?, 'asked', '2000-01-04T00:00:00Z')`,
        )
        .run(question, JSON.stringify(context), JSON.stringify([f])).lastInsertRowid,
    );
  return {
    sid: sid!,
    oldFinding: ask({ finding_case_id: 7 }, '这条是否需要改？'),
    compilerQuestion: ask({ statement_ids: [sid] }, '被更正的是哪一条？'),
  };
}

describe('the system check cutover', () => {
  it('drops the old tables and triggers, and hands the requests old findings raised to the new check', () => {
    const { sid, oldFinding, compilerQuestion } = oldMachinery();
    const [message] = removeOldChecks(db());
    expect(message).toContain('1 open requests handed to the new check');
    const left = db()
      .prepare(
        `SELECT name FROM sqlite_master WHERE name IN ('finding_cases','check_records','check_table_versions','check_version_statements_insert')`,
      )
      .all();
    expect(left).toEqual([]);
    expect(db().prepare('SELECT status FROM clarification_requests WHERE id = ?').get(oldFinding)).toEqual({
      status: 'dismissed',
    });
    expect(db().prepare('SELECT status FROM clarification_requests WHERE id = ?').get(compilerQuestion)).toEqual({
      status: 'asked',
    });
    expect(db().prepare('SELECT tier, statement_ids, state FROM check_suspects').all()).toEqual([
      { tier: TIER_MANUAL, statement_ids: JSON.stringify([sid]), state: 'open' },
    ]);
    expect(
      db()
        .prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE table_name = 'clarification_requests' AND row_id = ?`)
        .get(String(oldFinding)),
    ).toEqual({ n: 1 });
    expect(removeOldChecks(db())).toEqual([]);
  });
});

describe('the daily call budget', () => {
  it('releases the backlog share hour by hour and keeps the rest of the day for manual and new fragments', () => {
    const at = new Date(2000, 0, 3, 0, 30);
    for (let i = 0; i < 1; i++)
      recordCall(db(), {
        stage: 'screen',
        target: `fragment:${i}`,
        model: 'm',
        tier: TIER_BACKLOG,
        startedAt: at.getTime(),
        durationMs: 1,
        inputTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        maxIdleMs: null,
        ok: true,
        error: null,
      });
    const budget = callBudget(db(), 48, at);
    expect(budget).toEqual({ limit: 48, usedToday: 1, releasedNow: 2 });
    expect(budgetAllows(budget, TIER_BACKLOG)).toBe(true);
    expect(budgetAllows({ ...budget, usedToday: 2 }, TIER_BACKLOG)).toBe(false);
    expect(budgetAllows({ ...budget, usedToday: 2 }, TIER_NEW)).toBe(true);
    expect(budgetAllows({ ...budget, usedToday: 48 }, TIER_MANUAL)).toBe(false);
    expect(budgetAllows(callBudget(db(), 0, at), TIER_MANUAL)).toBe(false);
  });
});

describe('judging again with context', () => {
  it('sends held fixes, rate-limited failures and questions worded from the old check back, once', () => {
    db().prepare(`DELETE FROM check_switches WHERE key = 'check_context.rejudged_at'`).run();
    const { sid } = oldMachinery();
    const add = (rule: string) =>
      addSuspects(db(), [
        { source: 'rule', rule, tier: TIER_BACKLOG, statementIds: [sid], aspect: 'content', note: '示例' },
      ])[0]!;
    const set = db().prepare(
      `UPDATE check_suspects SET state = @state, proposal = @proposal, error = @error, attempts = @attempts, request_id = @request WHERE id = @id`,
    );
    const held = add('held');
    set.run({ id: held, state: 'held', proposal: '{}', error: null, attempts: 0, request: null });
    const limited = add('limited');
    set.run({
      id: limited,
      state: 'failed',
      proposal: null,
      error: 'chronicle check propose failed (rate_limit): API Error: Server is temporarily limiting requests',
      attempts: 3,
      request: null,
    });
    const broken = add('broken');
    set.run({
      id: broken,
      state: 'failed',
      proposal: null,
      error: 'screen left out statements 1',
      attempts: 3,
      request: null,
    });
    const request = Number(
      db()
        .prepare(
          `INSERT INTO clarification_requests (request_type, risk_level, question, context, source_fragment_ids, status, created_at)
           VALUES ('system_check', 'low', '甲模型认为内容与原文不符。这条要怎么改？', '{}', '[]', 'asked', '2000-01-04T00:00:00Z')`,
        )
        .run().lastInsertRowid,
    );
    const legacy = add('legacy_request:5');
    set.run({ id: legacy, state: 'asked', proposal: '{}', error: null, attempts: 0, request });

    expect(rejudgeWithContext(db())).toEqual([
      'system check context: 1 held fixes, 1 rate-limited failures and 1 old-worded requests sent back to be judged again',
    ]);
    expect(suspectRow(db(), held)).toMatchObject({ state: 'open', proposal: null });
    expect(suspectRow(db(), limited)).toMatchObject({ state: 'open', attempts: 0, error: null });
    expect(suspectRow(db(), broken)).toMatchObject({ state: 'failed' });
    expect(suspectRow(db(), legacy)).toMatchObject({ state: 'open', request_id: null });
    expect(db().prepare('SELECT status FROM clarification_requests WHERE id = ?').get(request)).toEqual({
      status: 'dismissed',
    });
    set.run({ id: held, state: 'held', proposal: '{}', error: null, attempts: 0, request: null });
    expect(rejudgeWithContext(db())).toEqual([]);
    expect(suspectRow(db(), held)!.state).toBe('held');
  });
});
