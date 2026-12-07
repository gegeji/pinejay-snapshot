import type Database from 'better-sqlite3';

import { getDb } from '../../shared/db/connection.js';
import { alreadyApplied, markApplied } from '../../shared/db/applied-operations.js';
import type { DeliveryActionContext, DeliveryActionSession } from '../../shared/contracts/delivery-action.js';
import { getFeedDb } from '../feeds/db.js';
import { assertFeedActionCaller } from '../feeds/caller.js';
import { log } from '../../shared/log.js';
import { appendInSectionAtInLock, readAllSectionsInLock, withCurationLock } from './curation-rules-io.js';
import { feedbackHost } from './host-context.js';

export type FeedbackSource = 'alpha' | 'gamma' | 'delta';
export type FeedbackKind = 'negative' | 'positive' | 'elaborate' | 'free_text' | 'ambiguous';

const SOURCE_ENUM = new Set<FeedbackSource>(['alpha', 'gamma', 'delta']);
const KIND_ENUM = new Set<FeedbackKind>(['negative', 'positive', 'elaborate', 'free_text', 'ambiguous']);

export interface RecordFeedbackPayload {
  source: FeedbackSource;
  kind: FeedbackKind;
  item_ids?: number[] | null;
  raw_text?: string | null;
  channel: string;
  user_id: string;
  original_message_id?: string | null;
  digest_briefing_id?: number | null;
  derived_rule?: { rule_id: string; rule_text: string; scope: string };
}

export interface HandleArgs {
  centralDb: Database.Database;
  feedDb: Database.Database;
  payload: RecordFeedbackPayload;
  operation_id: string;
  curationRulesPath: string;
  now?: () => string;
}

export const EXISTING_NO_ID_SENTINEL = 'existing-no-id';

export async function appendAutoRuleWithDedup(args: {
  curationRulesPath: string;
  ruleText: string;
  scope: string;
  ruleId: string;
  now: () => string;
}): Promise<string> {
  const normalized = normalize(args.ruleText);
  return withCurationLock(args.curationRulesPath, async () => {
    const sections = await readAllSectionsInLock(args.curationRulesPath, [
      '手写规则',
      '反馈自动追加',
      'Hermes 综合归档',
    ]);
    const existing = findExistingRuleId(
      [sections['手写规则'], sections['反馈自动追加'], sections['Hermes 综合归档']],
      normalized,
    );
    if (existing) return existing;
    const fbShort = args.ruleId.replace(/^fb-/, '');
    const line = `- ${args.ruleText} <!-- src=feed_intel scope=${args.scope} ts=${args.now()} fb=${fbShort} -->`;
    await appendInSectionAtInLock(args.curationRulesPath, '反馈自动追加', line);
    return args.ruleId;
  });
}

export async function handleRecordFeedback(args: HandleArgs): Promise<void> {
  const now = args.now ?? (() => new Date().toISOString());

  if (alreadyApplied(args.centralDb, args.operation_id)) return;

  if (!SOURCE_ENUM.has(args.payload.source)) {
    throw new Error(`record_feedback: invalid source "${args.payload.source}"`);
  }
  if (!KIND_ENUM.has(args.payload.kind)) {
    throw new Error(`record_feedback: invalid kind "${args.payload.kind}"`);
  }

  let effectiveRuleId: string | null = null;
  if (args.payload.derived_rule) {
    const { rule_id, rule_text, scope } = args.payload.derived_rule;
    effectiveRuleId = await appendAutoRuleWithDedup({
      curationRulesPath: args.curationRulesPath,
      ruleText: rule_text,
      scope,
      ruleId: rule_id,
      now,
    });
  }

  try {
    args.feedDb
      .prepare(
        `INSERT INTO feedback (
           source, kind, item_ids, raw_text, derived_rule_id,
           channel, user_id, original_message_id, digest_briefing_id, ts
         ) VALUES (
           @source, @kind, @item_ids, @raw_text, @derived_rule_id,
           @channel, @user_id, @original_message_id, @digest_briefing_id, @ts
         )`,
      )
      .run({
        source: args.payload.source,
        kind: args.payload.kind,
        item_ids: args.payload.item_ids ? JSON.stringify(args.payload.item_ids) : null,
        raw_text: args.payload.raw_text ?? null,
        derived_rule_id: effectiveRuleId,
        channel: args.payload.channel,
        user_id: args.payload.user_id,
        original_message_id: args.payload.original_message_id ?? null,
        digest_briefing_id: args.payload.digest_briefing_id ?? null,
        ts: now(),
      });
  } catch (err) {
    if ((err as { code?: string }).code !== 'SQLITE_CONSTRAINT_UNIQUE') throw err;
  }

  markApplied(args.centralDb, args.operation_id, now());
}

export async function handleRecordFeedbackDeliveryAction(
  content: Record<string, unknown>,
  session: DeliveryActionSession,
  context: DeliveryActionContext,
): Promise<void> {
  assertFeedActionCaller(session, 'record_feedback');
  const payload = parsePayload(content);
  if (!payload) {
    log.warn('record_feedback: malformed payload, skipping', { messageId: context.messageId });
    return;
  }

  const { install, settings } = feedbackHost.get();
  const curationRulesPath =
    typeof content.curation_rules_path === 'string' && settings.get('NODE_ENV', { source: 'process' }) === 'test'
      ? content.curation_rules_path
      : install.curationRulesPath();

  await handleRecordFeedback({
    centralDb: getDb(),
    feedDb: getFeedDb(),
    payload,
    operation_id: context.messageId,
    curationRulesPath,
  });

  log.info('record_feedback applied', {
    messageId: context.messageId,
    source: payload.source,
    kind: payload.kind,
    derived_rule: payload.derived_rule?.rule_id ?? null,
  });
}

function parsePayload(content: Record<string, unknown>): RecordFeedbackPayload | null {
  if (typeof content.source !== 'string' || !SOURCE_ENUM.has(content.source as FeedbackSource)) return null;
  if (typeof content.kind !== 'string' || !KIND_ENUM.has(content.kind as FeedbackKind)) return null;
  if (typeof content.channel !== 'string' || content.channel.length === 0) return null;
  if (typeof content.user_id !== 'string' || content.user_id.length === 0) return null;

  const item_ids = Array.isArray(content.item_ids)
    ? content.item_ids.filter((n): n is number => Number.isInteger(n) && (n as number) > 0)
    : null;
  const raw_text = typeof content.raw_text === 'string' ? content.raw_text : null;
  const original_message_id = typeof content.original_message_id === 'string' ? content.original_message_id : null;
  const digest_briefing_id = Number.isInteger(content.digest_briefing_id)
    ? (content.digest_briefing_id as number)
    : null;

  let derived_rule: RecordFeedbackPayload['derived_rule'];
  if (content.derived_rule && typeof content.derived_rule === 'object') {
    const dr = content.derived_rule as Record<string, unknown>;
    if (typeof dr.rule_id === 'string' && typeof dr.rule_text === 'string' && typeof dr.scope === 'string') {
      derived_rule = { rule_id: dr.rule_id, rule_text: dr.rule_text, scope: dr.scope };
    }
  }

  return {
    source: content.source as FeedbackSource,
    kind: content.kind as FeedbackKind,
    item_ids: item_ids && item_ids.length > 0 ? item_ids : null,
    raw_text,
    channel: content.channel,
    user_id: content.user_id,
    original_message_id,
    digest_briefing_id,
    derived_rule,
  };
}

function normalize(s: string): string {
  return s.replace(/\s+/g, '').toLowerCase();
}

function findExistingRuleId(sectionBodies: string[], normalizedTarget: string): string | null {
  for (const body of sectionBodies) {
    const lines = body.split('\n').filter((l) => l.trim().startsWith('-'));
    for (const line of lines) {
      const ruleText = line.replace(/<!--.*?-->/g, '').replace(/^-\s*/, '');
      if (normalize(ruleText) === normalizedTarget) {
        const promoted = line.match(/from=fb-([a-zA-Z0-9_-]+)/);
        if (promoted) return `fb-${promoted[1]}`;
        const m = line.match(/fb=([a-zA-Z0-9_-]+)/);
        return m ? `fb-${m[1]}` : EXISTING_NO_ID_SENTINEL;
      }
    }
  }
  return null;
}
