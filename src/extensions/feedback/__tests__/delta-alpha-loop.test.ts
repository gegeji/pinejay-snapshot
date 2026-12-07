import Database from 'better-sqlite3';
import fs from 'fs';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { tmpdir } from 'os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyMigrations as applyFeedMigrations } from '../../feeds/migrations/index.js';
import { handlePromoteAutoRuleToManual } from '../../hermes/curation-actions.js';
import { handleRecordFeedback } from '../feedback-action.js';
import { migratedCentralDbImage } from '../../../shared/db/__tests__/migrated-test-db.js';

let tmp: string;
let curationRulesPath: string;
let centralDb: Database.Database;
let feedDb: Database.Database;

const FIXED_NOW = '2026-05-15T12:00:00.000Z';

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), 'delta-alpha-'));
  curationRulesPath = path.join(tmp, 'curation_rules.md');
  writeFileSync(
    curationRulesPath,
    [
      '# Curation Rules',
      '',
      '## 手写规则',
      '',
      '### 全局规则',
      '',
      '### Email 摘要专项',
      '',
      '## 反馈自动追加',
      '',
      '## Hermes 综合归档',
      '',
    ].join('\n'),
  );

  centralDb = new Database(migratedCentralDbImage());
  feedDb = new Database(':memory:');
  applyFeedMigrations(feedDb);
});

afterEach(() => {
  centralDb.close();
  feedDb.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe('δ→α loop', () => {
  it('after hermes promotes "丢弃 Gurobi" to ## 手写规则, a second α reply with the same rule_text reuses the existing id and does NOT append a duplicate', async () => {
    const ruleText = '丢弃：Gurobi 等运筹/优化软件供应商 webinar';

    await handleRecordFeedback({
      centralDb,
      feedDb,
      payload: {
        source: 'alpha',
        kind: 'negative',
        item_ids: [101],
        raw_text: '以后忽略 Gurobi 这类邮件',
        channel: 'telegram',
        user_id: 'telegram:owner',
        original_message_id: 'tg-msg-1',
        digest_briefing_id: 7,
        derived_rule: { rule_id: 'fb-aaaaaa', rule_text: ruleText, scope: 'Email' },
      },
      operation_id: 'op-alpha-1',
      curationRulesPath,
      now: () => FIXED_NOW,
    });

    let txt = fs.readFileSync(curationRulesPath, 'utf-8');
    const autoIdx = txt.indexOf('## 反馈自动追加');
    const consolidatedIdx = txt.indexOf('## Hermes 综合归档');
    expect(txt.slice(autoIdx, consolidatedIdx)).toMatch(/Gurobi/);

    feedDb
      .prepare(
        `INSERT INTO feedback (source, kind, derived_rule_id, channel, user_id, ts) VALUES
         ('alpha','negative','fb-aaaaaa','telegram','telegram:owner','2026-05-13T10:00:00Z'),
         ('alpha','negative','fb-aaaaaa','telegram','telegram:owner','2026-05-14T10:00:00Z')`,
      )
      .run();

    await handlePromoteAutoRuleToManual({
      centralDb,
      feedDb,
      payload: { rule_id: 'fb-aaaaaa' },
      operation_id: 'op-promote-1',
      curationRulesPath,
      now: () => FIXED_NOW,
    });

    txt = fs.readFileSync(curationRulesPath, 'utf-8');
    const autoSection = txt.slice(txt.indexOf('## 反馈自动追加'), txt.indexOf('## Hermes 综合归档'));
    const manualSection = txt.slice(0, txt.indexOf('## 反馈自动追加'));
    expect(autoSection).not.toContain('Gurobi');
    expect(manualSection).toContain('Gurobi');
    expect(manualSection).toContain('promoted_by=hermes');
    expect(manualSection).toContain('fired=3');

    await handleRecordFeedback({
      centralDb,
      feedDb,
      payload: {
        source: 'alpha',
        kind: 'negative',
        item_ids: [102],
        raw_text: '又是 Gurobi 的会议邀请',
        channel: 'telegram',
        user_id: 'telegram:owner',
        original_message_id: 'tg-msg-2',
        digest_briefing_id: 8,
        derived_rule: { rule_id: 'fb-bbbbbb', rule_text: ruleText, scope: 'Email' },
      },
      operation_id: 'op-alpha-2',
      curationRulesPath,
      now: () => FIXED_NOW,
    });

    txt = fs.readFileSync(curationRulesPath, 'utf-8');
    const autoSectionAfter = txt.slice(txt.indexOf('## 反馈自动追加'), txt.indexOf('## Hermes 综合归档'));
    expect(autoSectionAfter).not.toContain('Gurobi');
    expect(autoSectionAfter).not.toContain('fb-bbbbbb');

    expect((txt.match(/Gurobi/g) ?? []).length).toBe(1);

    const fbRow = feedDb
      .prepare(`SELECT derived_rule_id FROM feedback WHERE raw_text = ?`)
      .get('又是 Gurobi 的会议邀请') as { derived_rule_id: string } | undefined;
    expect(fbRow?.derived_rule_id).toBe('fb-aaaaaa');

    const total = feedDb.prepare(`SELECT COUNT(*) AS n FROM feedback`).get() as { n: number };
    expect(total.n).toBe(4);
  });
});
