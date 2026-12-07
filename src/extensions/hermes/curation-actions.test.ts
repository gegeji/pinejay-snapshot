import Database from 'better-sqlite3';
import fs from 'fs';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { tmpdir } from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DeliveryActionContext, DeliveryActionSession } from '../../shared/contracts/delivery-action.js';
import { log } from '../../shared/log.js';
import { handleRecordFeedback } from '../feedback/feedback-action.js';
import { migration007CreateFeedback } from '../feeds/migrations/007-feedback-table.js';
import type { Session } from '../../shared/types.js';
import { handlePromoteAutoRuleToManual, handlePromoteDeliveryAction } from './curation-actions.js';
import { migratedCentralDbImage } from '../../shared/db/__tests__/migrated-test-db.js';

let tmp: string;
let centralDb: Database.Database;
let feedDb: Database.Database;
let curationRulesPath: string;

const FIXED_NOW = '2026-05-15T12:00:00.000Z';

interface SeedExtras {
  manual?: string;
  auto?: string;
  consolidated?: string;
}

function seedCurationRules(extras: SeedExtras = {}): void {
  const manualBody = extras.manual
    ? extras.manual
    : `\n### 全局规则\n- existing-global\n\n### AI 频道专项\n- existing-ai\n\n### Deep 频道专项\n- existing-deep\n\n### News 频道专项\n- existing-news\n\n### Email 摘要专项\n- existing-email\n`;
  const autoBody = extras.auto ? `\n${extras.auto}\n` : '\n';
  const consolidatedBody = extras.consolidated
    ? `\n<!-- 写者: hermes -->\n${extras.consolidated}\n`
    : `\n<!-- 写者: hermes -->\n`;
  writeFileSync(
    curationRulesPath,
    `# CR\n\n## 手写规则${manualBody}\n## 反馈自动追加${autoBody}\n## Hermes 综合归档${consolidatedBody}`,
  );
}

function readSlices(): { manual: string; auto: string; consolidated: string; full: string } {
  const txt = fs.readFileSync(curationRulesPath, 'utf-8');
  const a = txt.indexOf('## 手写规则');
  const b = txt.indexOf('## 反馈自动追加');
  const c = txt.indexOf('## Hermes 综合归档');
  return {
    full: txt,
    manual: txt.slice(a, b),
    auto: txt.slice(b, c),
    consolidated: txt.slice(c),
  };
}

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), 'hermes-curation-'));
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

function seedFeedbackHits(ruleId: string, count: number, source: 'alpha' | 'gamma' | 'delta' = 'alpha'): void {
  for (let i = 0; i < count; i++) {
    const day = String(i + 1).padStart(2, '0');
    feedDb
      .prepare(`INSERT INTO feedback (source, kind, channel, user_id, derived_rule_id, ts) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(source, 'negative', 'telegram', `telegram:${i}`, ruleId, `2026-05-${day}T00:00:00Z`);
  }
}

describe('handlePromoteAutoRuleToManual', () => {
  it('happy path: moves rule from 反馈自动追加 to ## 手写规则 / ### Email 摘要专项 with promotion provenance', async () => {
    seedCurationRules({
      auto: '- 屏蔽 X 周报 <!-- src=feed_intel scope=Email ts=t1 fb=abc123 -->',
    });
    seedFeedbackHits('fb-abc123', 3);

    await handlePromoteAutoRuleToManual({
      centralDb,
      feedDb,
      payload: { rule_id: 'fb-abc123' },
      operation_id: 'op-promote-1',
      curationRulesPath,
      now: () => FIXED_NOW,
    });

    const slices = readSlices();
    expect(slices.auto).not.toContain('fb=abc123');
    expect(slices.auto).not.toContain('屏蔽 X 周报');
    expect(slices.manual).toContain('### Email 摘要专项');
    expect(slices.manual).toMatch(
      /- 屏蔽 X 周报 <!-- promoted_by=hermes from=fb-abc123 fired=3 ts=2026-05-15T12:00:00\.000Z -->/,
    );
  });

  it('uses edited_text when provided', async () => {
    seedCurationRules({
      auto: '- raw text <!-- src=feed_intel scope=AI ts=t1 fb=ed1 -->',
    });
    seedFeedbackHits('fb-ed1', 3);
    await handlePromoteAutoRuleToManual({
      centralDb,
      feedDb,
      payload: { rule_id: 'fb-ed1', edited_text: 'polished text' },
      operation_id: 'op-promote-edit',
      curationRulesPath,
      now: () => FIXED_NOW,
    });
    const slices = readSlices();
    expect(slices.manual).toMatch(/### AI 频道专项[\s\S]*- polished text <!-- promoted_by=hermes from=fb-ed1/);
    expect(slices.manual).not.toContain('- raw text');
  });

  it('idempotency: replay with same operation_id is a no-op', async () => {
    seedCurationRules({
      auto: '- only one <!-- src=feed_intel scope=Email ts=t fb=once -->',
    });
    seedFeedbackHits('fb-once', 3);
    await handlePromoteAutoRuleToManual({
      centralDb,
      feedDb,
      payload: { rule_id: 'fb-once' },
      operation_id: 'op-replay',
      curationRulesPath,
      now: () => FIXED_NOW,
    });
    const after1 = fs.readFileSync(curationRulesPath, 'utf-8');

    await handlePromoteAutoRuleToManual({
      centralDb,
      feedDb,
      payload: { rule_id: 'fb-once' },
      operation_id: 'op-replay',
      curationRulesPath,
      now: () => FIXED_NOW,
    });
    expect(fs.readFileSync(curationRulesPath, 'utf-8')).toBe(after1);

    const ledger = centralDb.prepare(`SELECT COUNT(*) AS n FROM applied_feedback_operations`).get() as { n: number };
    expect(ledger.n).toBe(1);
  });

  it('source-section dedup: missing source rule is treated as no-op (file untouched, ledger marked)', async () => {
    seedCurationRules();
    seedFeedbackHits('fb-ghost', 3);
    const before = fs.readFileSync(curationRulesPath, 'utf-8');
    await handlePromoteAutoRuleToManual({
      centralDb,
      feedDb,
      payload: { rule_id: 'fb-ghost' },
      operation_id: 'op-ghost',
      curationRulesPath,
      now: () => FIXED_NOW,
    });
    expect(fs.readFileSync(curationRulesPath, 'utf-8')).toBe(before);
    const ledger = centralDb.prepare(`SELECT COUNT(*) AS n FROM applied_feedback_operations`).get() as { n: number };
    expect(ledger.n).toBe(1);
  });

  it('bytes-stable: ## Hermes 综合归档 untouched by promote', async () => {
    seedCurationRules({
      auto: '- a <!-- src=feed_intel scope=Email ts=t fb=a -->',
      consolidated: '- previously consolidated <!-- src=hermes scope=Email ts=old fb=hermes-a -->',
    });
    seedFeedbackHits('fb-a', 3);
    const consolidatedBefore = readSlices().consolidated;
    await handlePromoteAutoRuleToManual({
      centralDb,
      feedDb,
      payload: { rule_id: 'fb-a' },
      operation_id: 'op-bytes-promote',
      curationRulesPath,
      now: () => FIXED_NOW,
    });
    expect(readSlices().consolidated).toBe(consolidatedBefore);
  });

  it('threshold gate: rejects promote when effective hits < 3 (with notify)', async () => {
    seedCurationRules({
      auto: '- too few <!-- src=feed_intel scope=Email ts=t fb=lowhits -->',
    });
    seedFeedbackHits('fb-lowhits', 2);

    const notifyCalls: Array<{ session: DeliveryActionSession; payload: { action: string; reason: string } }> = [];
    const beforeFile = fs.readFileSync(curationRulesPath, 'utf-8');
    const fakeSession = { id: 'sess-hermes', agent_group_id: 'hermes_agent' } as Session;

    await handlePromoteAutoRuleToManual({
      centralDb,
      feedDb,
      payload: { rule_id: 'fb-lowhits' },
      operation_id: 'op-reject-low',
      curationRulesPath,
      session: fakeSession,
      notify: (session, payload) => notifyCalls.push({ session, payload }),
      now: () => FIXED_NOW,
    });

    expect(fs.readFileSync(curationRulesPath, 'utf-8')).toBe(beforeFile);

    expect(notifyCalls).toHaveLength(1);
    expect(notifyCalls[0].session).toBe(fakeSession);
    expect(notifyCalls[0].payload.action).toBe('promote_auto_rule_to_manual');
    expect(notifyCalls[0].payload.reason).toMatch(/2 effective hits.*threshold 3/);

    const ledger = centralDb.prepare(`SELECT COUNT(*) AS n FROM applied_feedback_operations`).get() as { n: number };
    expect(ledger.n).toBe(1);
  });

  it('threshold gate: promote with exactly N=3 effective hits succeeds', async () => {
    seedCurationRules({
      auto: '- boundary <!-- src=feed_intel scope=Email ts=t fb=boundary -->',
    });
    seedFeedbackHits('fb-boundary', 3);

    const notifyCalls: unknown[] = [];
    await handlePromoteAutoRuleToManual({
      centralDb,
      feedDb,
      payload: { rule_id: 'fb-boundary' },
      operation_id: 'op-boundary-promote',
      curationRulesPath,
      notify: () => notifyCalls.push({}),
      now: () => FIXED_NOW,
    });

    const slices = readSlices();
    expect(slices.auto).not.toContain('fb=boundary');
    expect(slices.manual).toMatch(/- boundary <!-- promoted_by=hermes from=fb-boundary fired=3/);
    expect(notifyCalls).toHaveLength(0);
  });

  it('threshold gate: undone hits do not count toward the threshold', async () => {
    seedCurationRules({
      auto: '- undone <!-- src=feed_intel scope=Email ts=t fb=undone -->',
    });
    for (let i = 0; i < 2; i++) {
      const day = String(i + 1).padStart(2, '0');
      feedDb
        .prepare(
          `INSERT INTO feedback (source, kind, channel, user_id, derived_rule_id, ts, undone_at, undone_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'alpha',
          'negative',
          'telegram',
          `u${i}`,
          'fb-undone',
          `2026-05-${day}T00:00:00Z`,
          '2026-05-12T00:00:00Z',
          'user_undo',
        );
    }
    for (let i = 2; i < 4; i++) {
      const day = String(i + 1).padStart(2, '0');
      feedDb
        .prepare(`INSERT INTO feedback (source, kind, channel, user_id, derived_rule_id, ts) VALUES (?, ?, ?, ?, ?, ?)`)
        .run('alpha', 'negative', 'telegram', `u${i}`, 'fb-undone', `2026-05-${day}T00:00:00Z`);
    }

    const notifyCalls: Array<{ payload: { action: string; reason: string } }> = [];
    const before = fs.readFileSync(curationRulesPath, 'utf-8');
    await handlePromoteAutoRuleToManual({
      centralDb,
      feedDb,
      payload: { rule_id: 'fb-undone' },
      operation_id: 'op-reject-undone',
      curationRulesPath,
      session: { id: 'sess-hermes', agent_group_id: 'hermes_agent' } as Session,
      notify: (_s, p) => notifyCalls.push({ payload: p }),
      now: () => FIXED_NOW,
    });

    expect(fs.readFileSync(curationRulesPath, 'utf-8')).toBe(before);
    expect(notifyCalls).toHaveLength(1);
    expect(notifyCalls[0].payload.reason).toMatch(/2 effective hits.*threshold 3/);
  });

  it('threshold gate: hits older than 30d do not count toward the threshold', async () => {
    seedCurationRules({
      auto: '- stale <!-- src=feed_intel scope=Email ts=t fb=stale -->',
    });
    for (let i = 0; i < 5; i++) {
      const day = String(i + 1).padStart(2, '0');
      feedDb
        .prepare(`INSERT INTO feedback (source, kind, channel, user_id, derived_rule_id, ts) VALUES (?, ?, ?, ?, ?, ?)`)
        .run('alpha', 'negative', 'telegram', `u${i}`, 'fb-stale', `2026-01-${day}T00:00:00Z`);
    }

    const notifyCalls: Array<{ payload: { action: string; reason: string } }> = [];
    const before = fs.readFileSync(curationRulesPath, 'utf-8');
    await handlePromoteAutoRuleToManual({
      centralDb,
      feedDb,
      payload: { rule_id: 'fb-stale' },
      operation_id: 'op-reject-stale',
      curationRulesPath,
      session: { id: 'sess-hermes', agent_group_id: 'hermes_agent' } as Session,
      notify: (_s, p) => notifyCalls.push({ payload: p }),
      now: () => FIXED_NOW,
    });

    expect(fs.readFileSync(curationRulesPath, 'utf-8')).toBe(before);
    expect(notifyCalls).toHaveLength(1);
    expect(notifyCalls[0].payload.reason).toMatch(/0 effective hits/);
  });
});

describe('H-2 compound atomicity across handlers', () => {
  it('parallel promote + record_feedback for the SAME rule_text — no duplicate auto-section line', async () => {
    const ruleText = 'drop noisy newsletter Z';
    seedCurationRules({
      auto: `- ${ruleText} <!-- src=feed_intel scope=Email ts=t fb=tgt -->`,
    });
    for (let i = 0; i < 3; i++) {
      const day = String(i + 1).padStart(2, '0');
      feedDb
        .prepare(`INSERT INTO feedback (source, kind, channel, user_id, derived_rule_id, ts) VALUES (?, ?, ?, ?, ?, ?)`)
        .run('alpha', 'negative', 'telegram', `u${i}`, 'fb-tgt', `2026-05-${day}T00:00:00Z`);
    }

    await Promise.all([
      handlePromoteAutoRuleToManual({
        centralDb,
        feedDb,
        payload: { rule_id: 'fb-tgt' },
        operation_id: 'op-h2-promote',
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
          user_id: 'telegram:racer',
          derived_rule: { rule_id: 'fb-fresh', rule_text: 'Drop  Noisy  Newsletter  Z', scope: 'Email' },
        },
        operation_id: 'op-h2-record',
        curationRulesPath,
        now: () => FIXED_NOW,
      }),
    ]);

    const slices = readSlices();
    const autoHas = slices.auto.includes(ruleText) || /drop\s+noisy\s+newsletter\s+z/i.test(slices.auto);
    const manualHas = slices.manual.includes(ruleText) || /drop\s+noisy\s+newsletter\s+z/i.test(slices.manual);

    expect(autoHas !== manualHas).toBe(true);

    const row = feedDb.prepare(`SELECT derived_rule_id FROM feedback WHERE user_id = 'telegram:racer'`).get() as {
      derived_rule_id: string;
    };
    expect(row.derived_rule_id).not.toBe('fb-fresh');
  });
});

describe('curation delivery actions', () => {
  const ctx: DeliveryActionContext = { messageId: 'op-emitter-gate' } as DeliveryActionContext;

  it('refuses a curation action emitted by any agent group but hermes_agent', async () => {
    seedCurationRules({ auto: '- keep me <!-- src=feed_intel scope=Email ts=t fb=keep -->' });
    const before = fs.readFileSync(curationRulesPath, 'utf-8');
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      await handlePromoteDeliveryAction(
        { rule_id: 'fb-keep', curation_rules_path: curationRulesPath },
        { id: 'sess-soul', agent_group_id: 'soul_agent' } as Session,
        ctx,
      );
      expect(fs.readFileSync(curationRulesPath, 'utf-8')).toBe(before);
      expect(String(warn.mock.calls[0]?.[0])).toContain('wrong agent group');
    } finally {
      warn.mockRestore();
    }
  });

  it('lets hermes_agent through the emitter gate', async () => {
    seedCurationRules({ auto: '- keep me <!-- src=feed_intel scope=Email ts=t fb=keep -->' });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      await handlePromoteDeliveryAction(
        { curation_rules_path: curationRulesPath },
        { id: 'sess-hermes', agent_group_id: 'hermes_agent' } as Session,
        ctx,
      );
      expect(String(warn.mock.calls[0]?.[0])).toContain('malformed payload');
    } finally {
      warn.mockRestore();
    }
  });
});
