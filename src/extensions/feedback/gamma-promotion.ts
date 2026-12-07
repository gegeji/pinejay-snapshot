import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type Database from 'better-sqlite3';

import { log } from '../../shared/log.js';
import { appendAutoRuleWithDedup } from './feedback-action.js';
import { feedbackHost } from './host-context.js';

export interface GammaPromotionConfig {
  negSourceThreshold: number;
  posThreshold: number;
  windowDays: number;
}

export const DEFAULT_GAMMA_PROMOTION_CONFIG: GammaPromotionConfig = {
  negSourceThreshold: 3,
  posThreshold: 2,
  windowDays: 14,
};

const RAW_TEXT_BY_SIGNAL: Record<'positive' | 'negative_source', string> = {
  positive: '🌟 想多看类似',
  negative_source: '👎 不要再看 source',
};

export function defaultCurationRulesPath(): string {
  return feedbackHost.get().install.curationRulesPath();
}

export function resolveGammaPromotionConfig(
  configPath = path.join('groups', 'feed_intel', 'feed-config.yaml'),
): GammaPromotionConfig {
  const out = { ...DEFAULT_GAMMA_PROMOTION_CONFIG };
  try {
    const raw = fs.readFileSync(path.resolve(configPath), 'utf8');
    const read = (key: string): number | null => {
      const m = new RegExp(`^${key}:\\s*([0-9]+)\\s*(?:#.*)?$`, 'm').exec(raw);
      if (!m) return null;
      const n = Number(m[1]);
      return Number.isInteger(n) && n > 0 ? n : null;
    };
    out.negSourceThreshold = read('gammaNegSourceThreshold') ?? out.negSourceThreshold;
    out.posThreshold = read('gammaPosThreshold') ?? out.posThreshold;
    out.windowDays = read('gammaPromotionWindowDays') ?? out.windowDays;
  } catch {}
  return out;
}

export interface MaybePromoteGammaArgs {
  feedDb: Database.Database;
  curationRulesPath: string;
  userId: string;
  itemId: number;
  signal: 'positive' | 'negative_source' | 'negative_kind';
  config?: GammaPromotionConfig;
  now?: () => string;
  newRuleId?: () => string;
}

export interface GammaPromotionResult {
  promoted: boolean;
  ruleId?: string;
  contributing?: number;
}

export async function maybePromoteGammaFeedback(args: MaybePromoteGammaArgs): Promise<GammaPromotionResult> {
  const cfg = args.config ?? DEFAULT_GAMMA_PROMOTION_CONFIG;
  const now = args.now ?? (() => new Date().toISOString());

  if (args.signal === 'negative_kind') return { promoted: false };
  // Can't append without the rules file (and proper-lockfile needs it to exist).
  if (!fs.existsSync(args.curationRulesPath)) return { promoted: false };

  const src = args.feedDb
    .prepare(
      `SELECT s.id AS source_id, s.identifier AS identifier, s.kind AS kind
         FROM feed_items fi JOIN feed_sources s ON s.id = fi.source_id
        WHERE fi.id = ?`,
    )
    .get(args.itemId) as { source_id: number; identifier: string | null; kind: string } | undefined;
  if (!src || !src.identifier?.trim()) return { promoted: false };

  const rawText = RAW_TEXT_BY_SIGNAL[args.signal];
  const threshold = args.signal === 'positive' ? cfg.posThreshold : cfg.negSourceThreshold;
  const windowStart = isoDaysAgo(now(), cfg.windowDays);

  const rows = args.feedDb
    .prepare(
      `SELECT id, item_ids, derived_rule_id FROM feedback
        WHERE source = 'gamma' AND user_id = @u AND raw_text = @rt AND undone_at IS NULL AND ts >= @ws`,
    )
    .all({ u: args.userId, rt: rawText, ws: windowStart }) as Array<{
    id: number;
    item_ids: string | null;
    derived_rule_id: string | null;
  }>;

  const sourceByItem = resolveItemSources(args.feedDb, rows);
  const contributing = rows.filter((r) => {
    const first = firstItemId(r.item_ids);
    return first != null && sourceByItem.get(first) === src.source_id;
  });
  if (contributing.length < threshold) return { promoted: false, contributing: contributing.length };

  const unpromoted = contributing.filter((r) => !r.derived_rule_id);
  if (unpromoted.length === 0) return { promoted: false, contributing: contributing.length };

  const ruleText =
    args.signal === 'positive'
      ? `多关注来源「${src.identifier.trim()}」`
      : `降低来源「${src.identifier.trim()}」的优先级`;
  const ruleId = (args.newRuleId ?? mintRuleId)();

  let effectiveRuleId: string;
  try {
    effectiveRuleId = await appendAutoRuleWithDedup({
      curationRulesPath: args.curationRulesPath,
      ruleText,
      scope: 'Feed',
      ruleId,
      now,
    });
  } catch (err) {
    log.warn('γ promotion: rule append failed', { err, source: src.identifier });
    return { promoted: false, contributing: contributing.length };
  }

  const update = args.feedDb.prepare(
    'UPDATE feedback SET derived_rule_id = ? WHERE id = ? AND derived_rule_id IS NULL',
  );
  const backfill = args.feedDb.transaction((ids: number[]) => {
    for (const id of ids) update.run(effectiveRuleId, id);
  });
  backfill(unpromoted.map((r) => r.id));

  log.info('γ feedback promoted to curation rule', {
    source: src.identifier,
    signal: args.signal,
    contributing: contributing.length,
    ruleId: effectiveRuleId,
  });
  return { promoted: true, ruleId: effectiveRuleId, contributing: contributing.length };
}

function resolveItemSources(db: Database.Database, rows: Array<{ item_ids: string | null }>): Map<number, number> {
  const map = new Map<number, number>();
  const ids = [...new Set(rows.map((r) => firstItemId(r.item_ids)).filter((n): n is number => n != null))];
  if (ids.length === 0) return map;
  const placeholders = ids.map(() => '?').join(',');
  const res = db.prepare(`SELECT id, source_id FROM feed_items WHERE id IN (${placeholders})`).all(...ids) as Array<{
    id: number;
    source_id: number;
  }>;
  for (const r of res) map.set(r.id, r.source_id);
  return map;
}

function firstItemId(itemIdsJson: string | null): number | null {
  if (!itemIdsJson) return null;
  try {
    const arr = JSON.parse(itemIdsJson);
    return Array.isArray(arr) && typeof arr[0] === 'number' ? arr[0] : null;
  } catch {
    return null;
  }
}

function isoDaysAgo(nowIso: string, days: number): string {
  const t = new Date(nowIso).getTime();
  return new Date(t - days * 86_400_000).toISOString();
}

function mintRuleId(): string {
  return `fb-${crypto.randomBytes(3).toString('hex')}`;
}
