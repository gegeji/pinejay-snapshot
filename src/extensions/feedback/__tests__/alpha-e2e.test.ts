import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const emitted: { content: string }[] = [];
vi.mock('../../../../container/agent-runner/src/core/db/messages-out.js', () => ({
  writeMessageOut: (m: { content: string }) => {
    emitted.push(m);
    return 1;
  },
}));
vi.mock('../../../../container/agent-runner/src/shared/mcp-tools/server.js', () => ({
  registerModuleTools: () => undefined,
}));

import { recordFeedback as recordFeedbackTool } from '../../../../container/agent-runner/src/shared/mcp-tools/feedback.js';
import { migration007CreateFeedback } from '../../feeds/migrations/007-feedback-table.js';
import { handleRecordFeedback, type RecordFeedbackPayload } from '../feedback-action.js';
import { migratedCentralDbImage } from '../../../shared/db/__tests__/migrated-test-db.js';

const FIXED_NOW = '2026-05-15T12:00:00.000Z';

let tmp: string;
let curationRulesPath: string;
let centralDb: Database.Database;
let feedDb: Database.Database;

beforeEach(() => {
  emitted.length = 0;

  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-e2e-'));
  curationRulesPath = path.join(tmp, 'curation_rules.md');
  fs.writeFileSync(
    curationRulesPath,
    `# Curation Rules\n\n## 手写规则\n\n\n## 反馈自动追加\n\n\n## Hermes 综合归档\n\n`,
  );

  centralDb = new Database(migratedCentralDbImage());

  feedDb = new Database(':memory:');
  migration007CreateFeedback.up(feedDb);
});

afterEach(() => {
  centralDb.close();
  feedDb.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('α end-to-end (container emit → host apply)', () => {
  it('reply with derived_rule lands in feed.db + curation_rules.md, then replay is a no-op', async () => {
    const result = await recordFeedbackTool.handler({
      source: 'alpha',
      kind: 'negative',
      item_ids: [101, 102],
      raw_text: '以后忽略 Gurobi 这类邮件',
      channel: 'telegram',
      user_id: 'telegram:owner',
      original_message_id: 'tg-msg-999',
      digest_briefing_id: 7,
      derived_rule: {
        rule_text: '丢弃：Gurobi 等运筹/优化软件供应商 webinar',
        scope: 'Email',
      },
    });
    expect(result.isError).toBeFalsy();
    expect(emitted).toHaveLength(1);

    const envelope = JSON.parse(emitted[0].content) as {
      action: string;
      source: string;
      kind: string;
      item_ids: number[];
      raw_text: string;
      channel: string;
      user_id: string;
      original_message_id: string;
      digest_briefing_id: number;
      derived_rule: { rule_id: string; rule_text: string; scope: string };
    };
    expect(envelope.action).toBe('record_feedback');
    expect(envelope.derived_rule.rule_id).toMatch(/^fb-[a-z0-9]{6}$/);

    const ruleId = envelope.derived_rule.rule_id;

    const { action: _action, ...payload } = envelope;
    await handleRecordFeedback({
      centralDb,
      feedDb,
      payload: payload as RecordFeedbackPayload,
      operation_id: 'op-alpha-e2e-1',
      curationRulesPath,
      now: () => FIXED_NOW,
    });

    const fbRow = feedDb.prepare(`SELECT * FROM feedback`).get() as {
      source: string;
      kind: string;
      item_ids: string;
      raw_text: string;
      derived_rule_id: string;
      channel: string;
      user_id: string;
      original_message_id: string;
      digest_briefing_id: number;
      ts: string;
    };
    expect(fbRow.source).toBe('alpha');
    expect(fbRow.kind).toBe('negative');
    expect(JSON.parse(fbRow.item_ids)).toEqual([101, 102]);
    expect(fbRow.raw_text).toBe('以后忽略 Gurobi 这类邮件');
    expect(fbRow.derived_rule_id).toBe(ruleId);
    expect(fbRow.channel).toBe('telegram');
    expect(fbRow.user_id).toBe('telegram:owner');
    expect(fbRow.original_message_id).toBe('tg-msg-999');
    expect(fbRow.digest_briefing_id).toBe(7);
    expect(fbRow.ts).toBe(FIXED_NOW);

    const txt = fs.readFileSync(curationRulesPath, 'utf-8');
    const fbShort = ruleId.replace(/^fb-/, '');
    expect(txt).toMatch(
      new RegExp(
        `## 反馈自动追加[\\s\\S]*?- 丢弃：Gurobi 等运筹/优化软件供应商 webinar <!-- src=feed_intel scope=Email ts=${FIXED_NOW} fb=${fbShort} -->`,
      ),
    );

    const ledger = centralDb.prepare(`SELECT operation_id FROM applied_feedback_operations`).all() as {
      operation_id: string;
    }[];
    expect(ledger).toEqual([{ operation_id: 'op-alpha-e2e-1' }]);

    const txtBeforeReplay = fs.readFileSync(curationRulesPath, 'utf-8');
    await handleRecordFeedback({
      centralDb,
      feedDb,
      payload: payload as RecordFeedbackPayload,
      operation_id: 'op-alpha-e2e-1',
      curationRulesPath,
      now: () => FIXED_NOW,
    });
    const rowCount = feedDb.prepare(`SELECT count(*) AS c FROM feedback`).get() as { c: number };
    expect(rowCount.c).toBe(1);
    expect(fs.readFileSync(curationRulesPath, 'utf-8')).toBe(txtBeforeReplay);
    const occurrences = (txtBeforeReplay.match(/Gurobi 等运筹/g) ?? []).length;
    expect(occurrences).toBe(1);
    const ledgerCountAfterReplay = centralDb.prepare(`SELECT count(*) AS c FROM applied_feedback_operations`).get() as {
      c: number;
    };
    expect(ledgerCountAfterReplay.c).toBe(1);
  });
});
