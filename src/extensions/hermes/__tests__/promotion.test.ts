import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migration007CreateFeedback } from '../../feeds/migrations/007-feedback-table.js';
import { handleRecordFeedback } from '../../feedback/feedback-action.js';
import { buildHermesWeeklyBundle } from '../bundle.js';
import { handlePromoteAutoRuleToManual } from '../curation-actions.js';
import { migratedCentralDbImage } from '../../../shared/db/__tests__/migrated-test-db.js';

const FIXED_NOW = '2026-05-15T12:00:00.000Z';

let tmp: string;
let curationRulesPath: string;
let feedDbPath: string;
let centralDb: Database.Database;
let feedDb: Database.Database;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'promotion-smoke-'));
  curationRulesPath = path.join(tmp, 'curation_rules.md');

  fs.writeFileSync(
    curationRulesPath,
    [
      '# Curation Rules',
      '',
      '## 手写规则',
      '',
      '### 全局规则',
      '',
      '### AI 频道专项',
      '',
      '### Deep 频道专项',
      '',
      '### News 频道专项',
      '',
      '### Email 摘要专项',
      '',
      '## 反馈自动追加',
      '',
      '',
      '## Hermes 综合归档',
      '',
      '<!-- 写者: hermes -->',
      '',
    ].join('\n'),
  );

  centralDb = new Database(migratedCentralDbImage());

  feedDbPath = path.join(tmp, 'feed.db');
  feedDb = new Database(feedDbPath);
  migration007CreateFeedback.up(feedDb);
});

afterEach(() => {
  centralDb.close();
  feedDb.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('N=3 promotion smoke', () => {
  it('3 active feedback rows for same rule → bundle surfaces 3 hits → promote moves rule from auto to manual sub-section', async () => {
    const ruleText = '丢弃: noisy source';
    for (let i = 1; i <= 3; i++) {
      await handleRecordFeedback({
        centralDb,
        feedDb,
        payload: {
          source: 'alpha',
          kind: 'negative',
          item_ids: [100 + i],
          raw_text: i === 1 ? 'ignore X' : `again ${i}`,
          channel: 'telegram',
          user_id: 'telegram:u',
          original_message_id: `m${i}`,
          digest_briefing_id: 7 + i,
          derived_rule: { rule_id: `fb-promo${i}`, rule_text: ruleText, scope: 'Email' },
        },
        operation_id: `op-${i}`,
        curationRulesPath,
        now: () => FIXED_NOW,
      });
    }

    feedDb
      .prepare(
        `INSERT INTO feedback (source, kind, derived_rule_id, channel, user_id, ts, undone_at, undone_reason)
         VALUES ('alpha', 'negative', 'fb-promo1', 'telegram', 'telegram:u', ?, ?, 'user_undo')`,
      )
      .run('2026-05-14T10:00:00Z', '2026-05-14T11:00:00Z');

    const activeRows = feedDb
      .prepare(
        `SELECT id FROM feedback
          WHERE derived_rule_id = 'fb-promo1' AND undone_at IS NULL`,
      )
      .all() as { id: number }[];
    expect(activeRows.length).toBe(3);

    const allRows = feedDb.prepare(`SELECT id FROM feedback WHERE derived_rule_id = 'fb-promo1'`).all();
    expect(allRows.length).toBe(4);

    const beforePromote = fs.readFileSync(curationRulesPath, 'utf-8');
    const autoBefore = beforePromote.slice(
      beforePromote.indexOf('## 反馈自动追加'),
      beforePromote.indexOf('## Hermes 综合归档'),
    );
    expect(autoBefore).toContain('丢弃: noisy source');
    expect(autoBefore).toContain('fb=promo1');
    expect(autoBefore).not.toContain('fb=promo2');
    expect(autoBefore).not.toContain('fb=promo3');

    const bundle = buildHermesWeeklyBundle({
      now: new Date(FIXED_NOW),
      chronicleDbPath: path.join(tmp, 'chronicle.db'),
      userProfilePath: path.join(tmp, 'user-profile.md'),
      feedDbPath,
      timezone: 'Asia/Shanghai',
      curationRulesPath,
    });

    expect(bundle.markdown).toContain('## Feedback 表回顾');
    const tableSection = bundle.markdown.slice(
      bundle.markdown.indexOf('## Feedback 表回顾'),
      bundle.markdown.indexOf('## 反馈自动追加 节当前内容'),
    );
    const promoMatches = tableSection.match(/fb-promo1/g) ?? [];
    expect(promoMatches.length).toBe(3);

    const autoEcho = bundle.markdown.slice(bundle.markdown.indexOf('## 反馈自动追加 节当前内容'));
    expect(autoEcho).toContain('丢弃: noisy source');

    await handlePromoteAutoRuleToManual({
      centralDb,
      feedDb,
      payload: { rule_id: 'fb-promo1' },
      operation_id: 'op-promote',
      curationRulesPath,
      now: () => FIXED_NOW,
    });

    const after = fs.readFileSync(curationRulesPath, 'utf-8');
    const autoAfter = after.slice(after.indexOf('## 反馈自动追加'), after.indexOf('## Hermes 综合归档'));
    expect(autoAfter).not.toContain('丢弃: noisy source');

    const manualSection = after.slice(after.indexOf('## 手写规则'), after.indexOf('## 反馈自动追加'));
    const emailSubIdx = manualSection.indexOf('### Email 摘要专项');
    expect(emailSubIdx).toBeGreaterThan(-1);
    const emailRest = manualSection.slice(emailSubIdx);
    const nextSubRel = emailRest.slice('### Email 摘要专项'.length).search(/\n### /);
    const emailSection = nextSubRel < 0 ? emailRest : emailRest.slice(0, '### Email 摘要专项'.length + nextSubRel);

    expect(emailSection).toContain('丢弃: noisy source');
    expect(emailSection).toContain('promoted_by=hermes');
    expect(emailSection).toContain('from=fb-promo1');
    expect(emailSection).toContain('fired=4');
  });
});
