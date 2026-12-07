import type Database from 'better-sqlite3';

import type {
  ChannelCallback,
  ChannelCallbackContext,
  InlineKeyboard,
} from '../../shared/contracts/channel-callback.js';
import { log } from '../../shared/log.js';
import {
  defaultCurationRulesPath,
  type GammaPromotionConfig,
  maybePromoteGammaFeedback,
  resolveGammaPromotionConfig,
} from './gamma-promotion.js';

const CALLBACK_PREFIX = 'fb:';

type SignalKind = 'negative_source' | 'negative_kind' | 'positive';
const SIGNAL_KINDS = new Set<string>(['negative_source', 'negative_kind', 'positive']);

export interface GammaFeedbackCallbackOptions {
  gammaPromotion?: { curationRulesPath: string; config?: GammaPromotionConfig; newRuleId?: () => string };
  feedDb: () => Database.Database;
}

function parseCallbackData(data: string): { signal: SignalKind; itemId: number; briefingId: number } | null {
  if (!data.startsWith(CALLBACK_PREFIX)) return null;
  const parts = data.slice(CALLBACK_PREFIX.length).split(':');
  if (parts.length !== 3) return null;
  const [signalRaw, itemIdRaw, briefingIdRaw] = parts;
  if (!SIGNAL_KINDS.has(signalRaw)) return null;
  if (!/^[0-9]+$/.test(itemIdRaw) || !/^[0-9]+$/.test(briefingIdRaw)) return null;
  const itemId = Number(itemIdRaw);
  const briefingId = Number(briefingIdRaw);
  if (!Number.isFinite(itemId) || !Number.isInteger(itemId)) return null;
  if (!Number.isFinite(briefingId) || !Number.isInteger(briefingId)) return null;
  return { signal: signalRaw as SignalKind, itemId, briefingId };
}

function kindFromSignal(s: SignalKind): 'negative' | 'positive' {
  return s === 'positive' ? 'positive' : 'negative';
}

function rawTextFromSignal(s: SignalKind): string {
  return s === 'positive' ? '🌟 想多看类似' : s === 'negative_source' ? '👎 不要再看 source' : '🔇 不要再看这类';
}

function validateBriefingItem(db: Database.Database, briefingId: number, itemId: number): boolean {
  const briefing = db.prepare(`SELECT id FROM feed_briefings WHERE id = ?`).get(briefingId);
  if (!briefing) return false;
  const score = db
    .prepare(`SELECT 1 FROM feed_scores WHERE briefing_id = ? AND item_id = ? LIMIT 1`)
    .get(briefingId, itemId);
  return !!score;
}

function insertFeedbackRow(
  db: Database.Database,
  params: {
    kind: 'negative' | 'positive';
    itemIds: string;
    rawText: string;
    userId: string;
    originalMessageId: string;
    briefingId: number;
    now: string;
  },
): 'inserted' | 'duplicate' | 'superseded' | 'failed' {
  try {
    const insert = db.prepare(
      `INSERT INTO feedback (
         source, kind, item_ids, raw_text, channel, user_id,
         original_message_id, digest_briefing_id, ts
       ) VALUES ('gamma', ?, ?, ?, 'telegram', ?, ?, ?, ?)`,
    );
    db.transaction(() => {
      insert.run(
        params.kind,
        params.itemIds,
        params.rawText,
        params.userId,
        params.originalMessageId,
        params.briefingId,
        params.now,
      );
    })();
    return 'inserted';
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return reconcileConflictingFeedback(db, params);
    }
    log.error('telegram-callback feedback INSERT failed', {
      err,
      code,
      userId: params.userId,
      briefingId: params.briefingId,
    });
    return 'failed';
  }
}

function reconcileConflictingFeedback(
  db: Database.Database,
  params: { kind: 'negative' | 'positive'; itemIds: string; rawText: string; userId: string; now: string },
): 'duplicate' | 'superseded' | 'failed' {
  try {
    const existing = db
      .prepare(
        `SELECT id, raw_text FROM feedback
          WHERE user_id = ? AND item_ids = ? AND source = 'gamma' AND undone_at IS NULL
          LIMIT 1`,
      )
      .get(params.userId, params.itemIds) as { id: number; raw_text: string | null } | undefined;
    if (!existing) return 'duplicate';
    if ((existing.raw_text ?? '') === params.rawText) return 'duplicate';
    db.prepare(`UPDATE feedback SET kind = ?, raw_text = ?, ts = ? WHERE id = ?`).run(
      params.kind,
      params.rawText,
      params.now,
      existing.id,
    );
    return 'superseded';
  } catch (err) {
    log.error('telegram-callback feedback supersede failed', { err, userId: params.userId });
    return 'failed';
  }
}

function feedbackToastText(db: Database.Database, itemId: number, signal: string, superseded: boolean): string {
  const prefix = superseded ? '✓ 已更新' : '✓ 已记录';
  switch (signal) {
    case 'negative_source': {
      const source = sourceNameForItem(db, itemId);
      return source ? `${prefix}：少看「${source}」` : `${prefix}：少看此来源`;
    }
    case 'negative_kind':
      return `${prefix}：不看此类`;
    case 'positive':
      return `${prefix}：想多看`;
    default:
      return prefix;
  }
}

function sourceNameForItem(db: Database.Database, itemId: number): string | null {
  try {
    const row = db
      .prepare(
        `SELECT src.identifier AS identifier
           FROM feed_items fi
           LEFT JOIN feed_sources src ON src.id = fi.source_id
          WHERE fi.id = ?`,
      )
      .get(itemId) as { identifier: string | null } | undefined;
    const name = row?.identifier?.trim();
    return name ? name : null;
  } catch {
    return null;
  }
}

async function handleGammaFeedbackCallback(
  ctx: ChannelCallbackContext,
  options: GammaFeedbackCallbackOptions,
): Promise<void> {
  const parsed = parseCallbackData(ctx.callback.data);
  if (!parsed) return;

  const authed = await ctx.authorize('telegram-callback rejected unauthenticated γ callback');
  if (!authed) return;
  const { senderUserId } = authed;
  const db = options.feedDb();

  if (!validateBriefingItem(db, parsed.briefingId, parsed.itemId)) {
    log.warn('telegram-callback rejected invalid briefing/item pair', {
      senderUserId,
      briefingId: parsed.briefingId,
      itemId: parsed.itemId,
    });
    await ctx.toast('⚠ 数据校验失败');
    return;
  }

  const itemIds = JSON.stringify([parsed.itemId]);
  const now = ctx.now();

  const result = insertFeedbackRow(db, {
    kind: kindFromSignal(parsed.signal),
    itemIds,
    rawText: rawTextFromSignal(parsed.signal),
    userId: senderUserId,
    originalMessageId: String(ctx.callback.message.message_id),
    briefingId: parsed.briefingId,
    now,
  });

  if (result === 'failed') {
    await ctx.toast('⚠ 记录失败');
    return;
  }

  const isSuperseded = result === 'superseded';
  const ackText = isSuperseded ? '✓ 已更新' : '✓ 已记录';
  const toastText = feedbackToastText(db, parsed.itemId, parsed.signal, isSuperseded);
  await ctx.replaceKeyboard(
    relabelTappedRow(ctx.callback.message.reply_markup?.inline_keyboard, parsed.itemId, parsed.briefingId, ackText),
    toastText,
  );

  try {
    await maybePromoteGammaFeedback({
      feedDb: db,
      curationRulesPath: options.gammaPromotion?.curationRulesPath ?? defaultCurationRulesPath(),
      config: options.gammaPromotion?.config ?? resolveGammaPromotionConfig(),
      newRuleId: options.gammaPromotion?.newRuleId,
      userId: senderUserId,
      itemId: parsed.itemId,
      signal: parsed.signal,
      now: ctx.now,
    });
  } catch (err) {
    log.warn('γ feedback promotion failed (tap already acked)', { err, itemId: parsed.itemId });
  }
}

export function createGammaFeedbackCallback(options: GammaFeedbackCallbackOptions): ChannelCallback {
  return { prefix: CALLBACK_PREFIX, handle: (ctx) => handleGammaFeedbackCallback(ctx, options) };
}

function relabelTappedRow(
  original: InlineKeyboard | undefined,
  itemId: number,
  briefingId: number,
  ackText: string,
): { inline_keyboard: InlineKeyboard } {
  const ackButton = { text: ackText, callback_data: 'fb:_acked' };
  if (!original || original.length === 0) {
    return { inline_keyboard: [[ackButton]] };
  }
  const rows = original.map((row) => {
    const isTappedRow = row.some((btn) => {
      const parsed = parseCallbackData(btn.callback_data);
      return parsed !== null && parsed.itemId === itemId && parsed.briefingId === briefingId;
    });
    return isTappedRow ? [ackButton] : row;
  });
  return { inline_keyboard: rows };
}
