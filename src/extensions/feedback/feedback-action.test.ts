import Database from 'better-sqlite3';
import fs from 'fs';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { tmpdir } from 'os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migration007CreateFeedback } from '../feeds/migrations/007-feedback-table.js';
import { migration008AddUniqueActiveFeedbackIndex } from '../feeds/migrations/008-feedback-unique-index.js';
import { EXISTING_NO_ID_SENTINEL, handleRecordFeedback } from './feedback-action.js';
import { migratedCentralDbImage } from '../../shared/db/__tests__/migrated-test-db.js';

let tmp: string;
let centralDb: Database.Database;
let feedDb: Database.Database;
let curationRulesPath: string;

const FIXED_NOW = '2026-05-15T12:00:00.000Z';

function seedCurationRules(extras: { manual?: string; auto?: string; consolidated?: string } = {}): void {
  const manualBody = extras.manual ? `\n${extras.manual}\n` : '\n';
  const autoBody = extras.auto ? `\n${extras.auto}\n` : '\n';
  const consolidatedBody = extras.consolidated ? `\n${extras.consolidated}\n` : '\n';
  writeFileSync(
    curationRulesPath,
    `# CR\n\n## 手写规则${manualBody}\n## 反馈自动追加${autoBody}\n## Hermes 综合归档${consolidatedBody}`,
  );
}

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), 'feedback-action-'));
  curationRulesPath = path.join(tmp, 'curation_rules.md');
  seedCurationRules();

  centralDb = new Database(migratedCentralDbImage());

  feedDb = new Database(':memory:');
  migration007CreateFeedback.up(feedDb);
});

afterEach(() => {
  centralDb.close();
  feedDb.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe('handleRecordFeedback', () => {
  it('case 1: INSERTs feedback row when no derived_rule (kind=free_text); does not touch curation_rules.md', async () => {
    const before = fs.readFileSync(curationRulesPath, 'utf-8');
    await handleRecordFeedback({
      centralDb,
      feedDb,
      payload: {
        source: 'alpha',
        kind: 'free_text',
        channel: 'telegram',
        user_id: 'telegram:42',
        raw_text: 'just some thoughts',
      },
      operation_id: 'op-no-rule',
      curationRulesPath,
      now: () => FIXED_NOW,
    });

    const rows = feedDb.prepare(`SELECT * FROM feedback`).all() as Array<{
      kind: string;
      derived_rule_id: string | null;
      raw_text: string;
      ts: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('free_text');
    expect(rows[0].derived_rule_id).toBeNull();
    expect(rows[0].raw_text).toBe('just some thoughts');
    expect(rows[0].ts).toBe(FIXED_NOW);

    expect(fs.readFileSync(curationRulesPath, 'utf-8')).toBe(before);

    const ledger = centralDb.prepare(`SELECT operation_id FROM applied_feedback_operations`).all() as Array<{
      operation_id: string;
    }>;
    expect(ledger).toEqual([{ operation_id: 'op-no-rule' }]);
  });

  it('case 2: INSERTs feedback row + appends rule line under ## 反馈自动追加 with provenance comment', async () => {
    await handleRecordFeedback({
      centralDb,
      feedDb,
      payload: {
        source: 'alpha',
        kind: 'negative',
        channel: 'telegram',
        user_id: 'telegram:42',
        raw_text: '不要这种 webinar',
        item_ids: [101, 202],
        derived_rule: {
          rule_id: 'fb-abc123',
          rule_text: '丢弃：Gurobi 等运筹/优化软件供应商 webinar',
          scope: 'Email',
        },
      },
      operation_id: 'op-with-rule',
      curationRulesPath,
      now: () => FIXED_NOW,
    });

    const rows = feedDb.prepare(`SELECT * FROM feedback`).all() as Array<{
      derived_rule_id: string | null;
      item_ids: string | null;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].derived_rule_id).toBe('fb-abc123');
    expect(rows[0].item_ids).toBe(JSON.stringify([101, 202]));

    const fileText = fs.readFileSync(curationRulesPath, 'utf-8');
    expect(fileText).toMatch(/## 反馈自动追加[\s\S]*- 丢弃：Gurobi 等运筹\/优化软件供应商 webinar/);
    expect(fileText).toContain('src=feed_intel');
    expect(fileText).toContain('scope=Email');
    expect(fileText).toContain(`ts=${FIXED_NOW}`);
    expect(fileText).toContain('fb=abc123');
  });

  it('case 3: replay with same operation_id is a no-op (no second row, no second curation line)', async () => {
    const payload = {
      source: 'alpha' as const,
      kind: 'negative' as const,
      channel: 'telegram',
      user_id: 'telegram:42',
      derived_rule: {
        rule_id: 'fb-replay1',
        rule_text: 'drop noisy newsletter A',
        scope: 'Email',
      },
    };

    await handleRecordFeedback({
      centralDb,
      feedDb,
      payload,
      operation_id: 'op-replay',
      curationRulesPath,
      now: () => FIXED_NOW,
    });
    const afterFirst = fs.readFileSync(curationRulesPath, 'utf-8');

    await handleRecordFeedback({
      centralDb,
      feedDb,
      payload,
      operation_id: 'op-replay',
      curationRulesPath,
      now: () => FIXED_NOW,
    });

    const rows = feedDb.prepare(`SELECT COUNT(*) AS n FROM feedback`).get() as { n: number };
    expect(rows.n).toBe(1);
    expect(fs.readFileSync(curationRulesPath, 'utf-8')).toBe(afterFirst);

    const ledgerCount = centralDb.prepare(`SELECT COUNT(*) AS n FROM applied_feedback_operations`).get() as {
      n: number;
    };
    expect(ledgerCount.n).toBe(1);
  });

  it('G10: a second item-bearing α emit colliding on the unique index is an idempotent no-op', async () => {
    migration008AddUniqueActiveFeedbackIndex.up(feedDb);
    const payload = {
      source: 'alpha' as const,
      kind: 'negative' as const,
      channel: 'telegram',
      user_id: 'telegram:42',
      item_ids: [137428],
      raw_text: 'not this source',
    };

    await handleRecordFeedback({
      centralDb,
      feedDb,
      payload,
      operation_id: 'op-a',
      curationRulesPath,
      now: () => FIXED_NOW,
    });

    await expect(
      handleRecordFeedback({
        centralDb,
        feedDb,
        payload,
        operation_id: 'op-b',
        curationRulesPath,
        now: () => FIXED_NOW,
      }),
    ).resolves.toBeUndefined();

    expect((feedDb.prepare(`SELECT COUNT(*) AS n FROM feedback`).get() as { n: number }).n).toBe(1);
    expect((centralDb.prepare(`SELECT COUNT(*) AS n FROM applied_feedback_operations`).get() as { n: number }).n).toBe(
      2,
    );
  });

  it('case 4: dedup against existing rule in ## 反馈自动追加 — INSERTs row reusing existing fb-id, no new line', async () => {
    seedCurationRules({ auto: '- drop noisy newsletter X <!-- src=feed_intel scope=Email ts=old fb=existing -->' });
    const before = fs.readFileSync(curationRulesPath, 'utf-8');

    await handleRecordFeedback({
      centralDb,
      feedDb,
      payload: {
        source: 'gamma',
        kind: 'negative',
        channel: 'telegram',
        user_id: 'telegram:42',
        derived_rule: {
          rule_id: 'fb-newone',
          rule_text: 'Drop  Noisy Newsletter X',
          scope: 'Email',
        },
      },
      operation_id: 'op-dedup-auto',
      curationRulesPath,
      now: () => FIXED_NOW,
    });

    expect(fs.readFileSync(curationRulesPath, 'utf-8')).toBe(before);
    const row = feedDb.prepare(`SELECT derived_rule_id FROM feedback`).get() as {
      derived_rule_id: string;
    };
    expect(row.derived_rule_id).toBe('fb-existing');
  });

  it('case 5: dedup against ## 手写规则 (no fb= marker) — uses EXISTING_NO_ID_SENTINEL', async () => {
    seedCurationRules({ manual: '- 屏蔽 LinkedIn 周报' });
    const before = fs.readFileSync(curationRulesPath, 'utf-8');

    await handleRecordFeedback({
      centralDb,
      feedDb,
      payload: {
        source: 'alpha',
        kind: 'negative',
        channel: 'telegram',
        user_id: 'telegram:42',
        derived_rule: {
          rule_id: 'fb-handnew',
          rule_text: '屏蔽 LinkedIn 周报',
          scope: 'Email',
        },
      },
      operation_id: 'op-dedup-manual',
      curationRulesPath,
      now: () => FIXED_NOW,
    });

    expect(fs.readFileSync(curationRulesPath, 'utf-8')).toBe(before);
    const row = feedDb.prepare(`SELECT derived_rule_id FROM feedback`).get() as {
      derived_rule_id: string;
    };
    expect(row.derived_rule_id).toBe(EXISTING_NO_ID_SENTINEL);
  });

  it('case 6: dedup against ## Hermes 综合归档 — preserves consolidated rule id', async () => {
    seedCurationRules({
      consolidated:
        '- prefer in-depth essays over breaking news <!-- src=hermes scope=News ts=old fb=hermes-promoted -->',
    });
    const before = fs.readFileSync(curationRulesPath, 'utf-8');

    await handleRecordFeedback({
      centralDb,
      feedDb,
      payload: {
        source: 'delta',
        kind: 'elaborate',
        channel: 'telegram',
        user_id: 'telegram:42',
        derived_rule: {
          rule_id: 'fb-deltanew',
          rule_text: 'Prefer in-depth essays over breaking news',
          scope: 'News',
        },
      },
      operation_id: 'op-dedup-consolidated',
      curationRulesPath,
      now: () => FIXED_NOW,
    });

    expect(fs.readFileSync(curationRulesPath, 'utf-8')).toBe(before);
    const row = feedDb.prepare(`SELECT derived_rule_id FROM feedback`).get() as {
      derived_rule_id: string;
    };
    expect(row.derived_rule_id).toBe('fb-hermes-promoted');
  });

  it('case 7 (H-10): archived rule + new fb-id for same rule_text — no resurrection', async () => {
    const archivedLine =
      '- drop noisy newsletter Z <!-- src=feed_intel scope=Email ts=old fb=archived-original --> ' +
      '<!-- archived_by=hermes reason="too noisy" ts=archive-ts -->';
    seedCurationRules({ consolidated: archivedLine });
    const before = fs.readFileSync(curationRulesPath, 'utf-8');
    const autoBefore = before.slice(before.indexOf('## 反馈自动追加'), before.indexOf('## Hermes 综合归档'));

    await handleRecordFeedback({
      centralDb,
      feedDb,
      payload: {
        source: 'alpha',
        kind: 'negative',
        channel: 'telegram',
        user_id: 'telegram:42',
        derived_rule: {
          rule_id: 'fb-freshly-emitted',
          rule_text: 'Drop  Noisy  Newsletter  Z',
          scope: 'Email',
        },
      },
      operation_id: 'op-resurrection-guard',
      curationRulesPath,
      now: () => FIXED_NOW,
    });

    const after = fs.readFileSync(curationRulesPath, 'utf-8');
    expect(after).toBe(before);

    const autoAfter = after.slice(after.indexOf('## 反馈自动追加'), after.indexOf('## Hermes 综合归档'));
    expect(autoAfter).toBe(autoBefore);
    expect(autoAfter).not.toContain('fb-freshly-emitted');

    const row = feedDb.prepare(`SELECT derived_rule_id FROM feedback`).get() as { derived_rule_id: string };
    expect(row.derived_rule_id).toBe('fb-archived-original');
  });

  it('rejects invalid source enum loudly', async () => {
    await expect(
      handleRecordFeedback({
        centralDb,
        feedDb,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        payload: { source: 'bogus' as any, kind: 'negative', channel: 't', user_id: 'u' },
        operation_id: 'op-bad-source',
        curationRulesPath,
        now: () => FIXED_NOW,
      }),
    ).rejects.toThrow(/invalid source/);
  });

  it('case 8 (H-2): two concurrent record_feedback for the SAME rule_text append ONE auto-section line', async () => {
    const sharedRuleText = 'Drop  Noisy  Newsletter  Q';

    await Promise.all([
      handleRecordFeedback({
        centralDb,
        feedDb,
        payload: {
          source: 'alpha',
          kind: 'negative',
          channel: 'telegram',
          user_id: 'telegram:1',
          derived_rule: { rule_id: 'fb-race-a', rule_text: sharedRuleText, scope: 'Email' },
        },
        operation_id: 'op-race-a',
        curationRulesPath,
        now: () => FIXED_NOW,
      }),
      handleRecordFeedback({
        centralDb,
        feedDb,
        payload: {
          source: 'gamma',
          kind: 'negative',
          channel: 'telegram',
          user_id: 'telegram:2',
          derived_rule: { rule_id: 'fb-race-b', rule_text: sharedRuleText, scope: 'Email' },
        },
        operation_id: 'op-race-b',
        curationRulesPath,
        now: () => FIXED_NOW,
      }),
    ]);

    const fileText = fs.readFileSync(curationRulesPath, 'utf-8');
    const autoSlice = fileText.slice(fileText.indexOf('## 反馈自动追加'), fileText.indexOf('## Hermes 综合归档'));
    const matches = autoSlice.match(/drop {2}noisy {2}newsletter {2}q/gi) || [];
    expect(matches).toHaveLength(1);

    const rowCount = feedDb.prepare(`SELECT COUNT(*) AS n FROM feedback`).get() as { n: number };
    expect(rowCount.n).toBe(2);

    const rows = feedDb.prepare(`SELECT derived_rule_id FROM feedback ORDER BY id`).all() as Array<{
      derived_rule_id: string;
    }>;
    const ids = rows.map((r) => r.derived_rule_id);
    const winner = ids.find((id) => id === 'fb-race-a' || id === 'fb-race-b');
    expect(winner).toBeDefined();
    expect(ids.filter((id) => id === winner)).toHaveLength(2);
  });
});
