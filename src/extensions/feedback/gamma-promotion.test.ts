import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeFeedDb, openFeedDb } from '../feeds/db.js';
import { insertSource, upsertItems } from '../feeds/queries.js';
import { maybePromoteGammaFeedback, resolveGammaPromotionConfig } from './gamma-promotion.js';

let tmpDir: string;
let db: ReturnType<typeof openFeedDb>;
let rulesPath: string;

const NEG = '👎 不要再看 source';
const POS = '🌟 想多看类似';
const CFG = { negSourceThreshold: 3, posThreshold: 2, windowDays: 14 };
const NOW = () => '2026-06-26T00:00:00.000Z';

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-gamma-'));
  db = openFeedDb(path.join(tmpDir, 'feed.db'));
  rulesPath = path.join(tmpDir, 'curation_rules.md');
  fs.writeFileSync(rulesPath, '## 手写规则\n\n## 反馈自动追加\n\n## Hermes 综合归档\n');
});

afterEach(() => {
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function seedItem(sourceId: number, ext: string): number {
  upsertItems(db, sourceId, [{ external_id: ext, body: 'b', fetched_at: '2026-06-20T00:00:00.000Z' }]);
  return (
    db.prepare('SELECT id FROM feed_items WHERE source_id = ? ORDER BY id DESC LIMIT 1').get(sourceId) as { id: number }
  ).id;
}

function insertGamma(itemId: number, rawText: string, opts: { userId?: string; ts?: string } = {}): void {
  db.prepare(
    `INSERT INTO feedback (source, kind, item_ids, raw_text, channel, user_id, ts)
     VALUES ('gamma', ?, ?, ?, 'telegram', ?, ?)`,
  ).run(
    rawText === POS ? 'positive' : 'negative',
    JSON.stringify([itemId]),
    rawText,
    opts.userId ?? 'telegram:1',
    opts.ts ?? '2026-06-25T00:00:00.000Z',
  );
}

describe('maybePromoteGammaFeedback', () => {
  it('does not promote below the threshold', async () => {
    const s = insertSource(db, { kind: 'rss', identifier: '量子位' });
    const i1 = seedItem(s, 'a');
    const i2 = seedItem(s, 'b');
    insertGamma(i1, NEG);
    insertGamma(i2, NEG); // 2 < 3

    const res = await maybePromoteGammaFeedback({
      feedDb: db,
      curationRulesPath: rulesPath,
      userId: 'telegram:1',
      itemId: i2,
      signal: 'negative_source',
      config: CFG,
      now: NOW,
    });
    expect(res.promoted).toBe(false);
    expect(fs.readFileSync(rulesPath, 'utf8')).not.toContain('量子位');
  });

  it('promotes at threshold: appends a rule and back-fills derived_rule_id on contributing rows', async () => {
    const s = insertSource(db, { kind: 'rss', identifier: '量子位' });
    const ids = [seedItem(s, 'a'), seedItem(s, 'b'), seedItem(s, 'c')];
    ids.forEach((id) => insertGamma(id, NEG));

    const res = await maybePromoteGammaFeedback({
      feedDb: db,
      curationRulesPath: rulesPath,
      userId: 'telegram:1',
      itemId: ids[2]!,
      signal: 'negative_source',
      config: CFG,
      now: NOW,
      newRuleId: () => 'fb-test01',
    });
    expect(res.promoted).toBe(true);
    const rules = fs.readFileSync(rulesPath, 'utf8');
    expect(rules).toContain('降低来源「量子位」的优先级');
    expect(rules).toContain('fb=test01');
    const backfilled = db.prepare(`SELECT count(*) AS c FROM feedback WHERE derived_rule_id = 'fb-test01'`).get() as {
      c: number;
    };
    expect(backfilled.c).toBe(3);
  });

  it('is idempotent: a second run after promotion neither duplicates the rule nor re-promotes', async () => {
    const s = insertSource(db, { kind: 'rss', identifier: '量子位' });
    const ids = [seedItem(s, 'a'), seedItem(s, 'b'), seedItem(s, 'c')];
    ids.forEach((id) => insertGamma(id, NEG));
    const base = {
      feedDb: db,
      curationRulesPath: rulesPath,
      userId: 'telegram:1',
      itemId: ids[2]!,
      signal: 'negative_source' as const,
      config: CFG,
      now: NOW,
    };
    await maybePromoteGammaFeedback({ ...base, newRuleId: () => 'fb-test01' });
    const res2 = await maybePromoteGammaFeedback({ ...base, newRuleId: () => 'fb-test02' });

    expect(res2.promoted).toBe(false);
    expect(fs.readFileSync(rulesPath, 'utf8').match(/降低来源「量子位」/g)).toHaveLength(1);
  });

  it('aggregates only same-source taps', async () => {
    const s1 = insertSource(db, { kind: 'rss', identifier: 'A' });
    const s2 = insertSource(db, { kind: 'rss', identifier: 'B' });
    insertGamma(seedItem(s1, 'a'), NEG);
    insertGamma(seedItem(s1, 'b'), NEG);
    const i = seedItem(s2, 'c');
    insertGamma(i, NEG); // only 1 for source B

    const res = await maybePromoteGammaFeedback({
      feedDb: db,
      curationRulesPath: rulesPath,
      userId: 'telegram:1',
      itemId: i,
      signal: 'negative_source',
      config: CFG,
      now: NOW,
    });
    expect(res.promoted).toBe(false);
  });

  it('promotes 🌟 positive at its lower threshold', async () => {
    const s = insertSource(db, { kind: 'x_user', identifier: 'karpathy' });
    const ids = [seedItem(s, 'a'), seedItem(s, 'b')];
    ids.forEach((id) => insertGamma(id, POS));

    const res = await maybePromoteGammaFeedback({
      feedDb: db,
      curationRulesPath: rulesPath,
      userId: 'telegram:1',
      itemId: ids[1]!,
      signal: 'positive',
      config: CFG,
      now: NOW,
      newRuleId: () => 'fb-pos1',
    });
    expect(res.promoted).toBe(true);
    expect(fs.readFileSync(rulesPath, 'utf8')).toContain('多关注来源「karpathy」');
  });

  it('skips 🔇 negative_kind (no persisted topic) and a missing rules file', async () => {
    const s = insertSource(db, { kind: 'rss', identifier: 'A' });
    const ids = [seedItem(s, 'a'), seedItem(s, 'b'), seedItem(s, 'c')];
    ids.forEach((id) => insertGamma(id, '🔇 不要再看这类'));

    expect(
      (
        await maybePromoteGammaFeedback({
          feedDb: db,
          curationRulesPath: rulesPath,
          userId: 'telegram:1',
          itemId: ids[2]!,
          signal: 'negative_kind',
          config: CFG,
          now: NOW,
        })
      ).promoted,
    ).toBe(false);

    expect(
      (
        await maybePromoteGammaFeedback({
          feedDb: db,
          curationRulesPath: path.join(tmpDir, 'nope.md'),
          userId: 'telegram:1',
          itemId: ids[2]!,
          signal: 'negative_source',
          config: CFG,
          now: NOW,
        })
      ).promoted,
    ).toBe(false);
  });
});

describe('resolveGammaPromotionConfig', () => {
  it('reads flat knobs and falls back to defaults for absent ones', () => {
    const p = path.join(tmpDir, 'cfg.yaml');
    fs.writeFileSync(p, 'gammaNegSourceThreshold: 5\ngammaPromotionWindowDays: 30\n');
    const cfg = resolveGammaPromotionConfig(p);
    expect(cfg.negSourceThreshold).toBe(5);
    expect(cfg.windowDays).toBe(30);
    expect(cfg.posThreshold).toBe(2);
  });
});
