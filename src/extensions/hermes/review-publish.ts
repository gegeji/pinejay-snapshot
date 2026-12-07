import { excerpt, noticeText } from '../../shared/notifications/plain-notice.js';
import type { DeliveryActionContext, DeliveryActionSession } from '../../shared/contracts/delivery-action.js';
import { assertDeliveryActionCaller } from '../../core/delivery/delivery-errors.js';
import { log } from '../../shared/log.js';
import { HERMES_AGENT_GROUP_ID } from './review-service.js';
import {
  countPushedReviews,
  hasReviewFromSource,
  insertReviewItem,
  latestReviewForPattern,
  REVIEW_ATTRIBUTIONS,
  REVIEW_KINDS,
  type ReviewAttribution,
  type ReviewEvidence,
  type ReviewItem,
  type ReviewKind,
} from './review-ledger.js';
import { readRunBundle } from './run-state.js';
import { digestMessageText, readRunSessionDigest, type SessionDigest } from './session-digest.js';

export const HERMES_REVIEW_PUBLISH_ACTION = 'hermes_review_publish';
export const REVIEW_CALLBACK_PREFIX = 'hv:';

export const DAILY_PUSH_CAP = 6;
const DEDUP_DAYS = 60;
const MIN_QUOTE_CHARS = 4;
const MAX_EVIDENCE = 8;
const PATTERN_KEY = /^[a-z0-9][a-z0-9-]{2,79}$/;
const RUN_ID = /^\d{8}-\d{6}$/;

export const SESSION_THRESHOLDS: Partial<Record<ReviewKind, { threads: number; dates: number }>> = {
  antipattern: { threads: 3, dates: 2 },
  repeated_work: { threads: 3, dates: 2 },
  attention: { threads: 3, dates: 2 },
  contradiction: { threads: 2, dates: 1 },
  drift: { threads: 2, dates: 2 },
  open_loop: { threads: 1, dates: 1 },
};
const OPEN_LOOP_MIN_AGE_DAYS = 2;

export const KIND_LABELS: Readonly<Record<ReviewKind, string>> = {
  antipattern: '反模式',
  open_loop: '没有收尾',
  repeated_work: '重复劳动',
  contradiction: '前后矛盾',
  drift: '方向漂移',
  attention: '精力去向',
  observation: '观察',
  lookback: '回望',
};
export const ATTRIBUTION_LABELS: Readonly<Record<ReviewAttribution, string>> = {
  infrastructure: '基础设施',
  instruction: '现有指令',
  agent_behavior: 'Agent 行为',
};

export interface ReviewDelivery {
  send(input: { messageId: string; text: string; keyboard: InlineButton[][] }): string | null;
}

export interface InlineButton {
  text: string;
  callback_data: string;
}

export interface ReviewPublishDeps {
  readonly delivery: ReviewDelivery;
  readonly sessionDigestDir: string;
  readonly hermesGroupDir: string;
  readonly runUrl?: (runId: string) => string;
  readonly timezone: string;
  readonly now: () => Date;
  readonly newId: () => string;
}

interface CandidateItem {
  kind: ReviewKind;
  attribution: ReviewAttribution | null;
  patternKey: string;
  title: string;
  body: string;
  suggestion: string | null;
  evidence: ReviewEvidence[];
}

export function createReviewPublishHandler(deps: ReviewPublishDeps) {
  return async (
    content: Record<string, unknown>,
    session: DeliveryActionSession,
    context: DeliveryActionContext,
  ): Promise<void> => {
    assertDeliveryActionCaller(session, [HERMES_AGENT_GROUP_ID], {
      action: HERMES_REVIEW_PUBLISH_ACTION,
      reason: 'hermes-review-caller-unauthorized',
      throwSite: 'src/extensions/hermes/review-publish.ts:createReviewPublishHandler:caller',
    });
    const runId = typeof content.run_id === 'string' ? content.run_id : '';
    const items = Array.isArray(content.items) ? content.items : [];
    const now = deps.now();
    const digest = RUN_ID.test(runId)
      ? readRunSessionDigest(deps.sessionDigestDir, runId)
      : { missing: 'run_id is missing or malformed' };
    const bundle = RUN_ID.test(runId) ? readRunBundle(deps.sessionDigestDir, runId, deps.hermesGroupDir) : null;

    for (const raw of items) {
      const parsed = parseItem(raw);
      if (!('error' in parsed) && hasReviewFromSource(context.messageId, parsed.patternKey)) continue;
      const id = deps.newId();
      if ('error' in parsed) {
        record(id, runId, context.messageId, fallback(raw), 'rejected', parsed.error, false, null, now);
        continue;
      }
      const verdict = check(parsed, { runId, digest, bundle, now, timezone: deps.timezone });
      if ('error' in verdict) {
        record(id, runId, context.messageId, parsed, 'rejected', verdict.error, false, null, now);
        continue;
      }
      const item = { ...parsed, evidence: verdict.evidence };
      const text = renderReviewMessage(item, verdict.regression, deps.runUrl?.(runId) ?? null);
      const messageId = deps.delivery.send({ messageId: `hermes-review:${id}`, text, keyboard: reviewKeyboard(id) });
      record(
        id,
        runId,
        context.messageId,
        item,
        messageId ? 'reported' : 'undelivered',
        messageId ? null : 'soul channel is not bound',
        verdict.regression,
        messageId,
        now,
      );
    }
    log.info('hermes_review_publish settled', { runId, items: items.length, messageId: context.messageId });
  };
}

function record(
  id: string,
  runId: string,
  sourceMessageId: string,
  item: CandidateItem,
  status: ReviewItem['status'],
  reason: string | null,
  regression: boolean,
  messageId: string | null,
  now: Date,
): void {
  insertReviewItem({
    id,
    runId,
    sourceMessageId,
    ...item,
    status,
    reason,
    regression,
    messageId,
    createdAt: now.toISOString(),
  });
  if (status === 'rejected') log.info('hermes review item refused', { id, patternKey: item.patternKey, reason });
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : null;
}

function parseItem(raw: unknown): CandidateItem | { error: string } {
  if (!raw || typeof raw !== 'object') return { error: 'item is not an object' };
  const r = raw as Record<string, unknown>;
  if (!REVIEW_KINDS.includes(r.kind as ReviewKind)) return { error: `unknown kind ${String(r.kind)}` };
  const kind = r.kind as ReviewKind;
  const attribution =
    typeof r.attribution === 'string' && REVIEW_ATTRIBUTIONS.includes(r.attribution as ReviewAttribution)
      ? (r.attribution as ReviewAttribution)
      : null;
  if (kind === 'antipattern' && !attribution) return { error: 'antipattern needs an attribution' };
  const patternKey = typeof r.pattern_key === 'string' ? r.pattern_key : '';
  if (!PATTERN_KEY.test(patternKey)) return { error: 'pattern_key must be lowercase words joined by hyphens' };
  const title = text(r.title, 80);
  const body = text(r.body, 1200);
  if (!title || !body) return { error: 'title (<=80 chars) and body (<=1200 chars) are required' };
  const suggestion = r.suggestion === undefined || r.suggestion === null ? null : text(r.suggestion, 600);
  if (r.suggestion && !suggestion) return { error: 'suggestion must be <=600 chars' };
  if (!Array.isArray(r.evidence) || r.evidence.length === 0) return { error: 'evidence is required' };
  const evidence: ReviewEvidence[] = [];
  for (const e of r.evidence.slice(0, MAX_EVIDENCE)) {
    if (!e || typeof e !== 'object') return { error: 'evidence entries must be objects' };
    const entry = e as Record<string, unknown>;
    const quote = typeof entry.quote === 'string' ? entry.quote.trim() : '';
    if (quote.length < MIN_QUOTE_CHARS) return { error: 'every evidence entry needs a quote' };
    if (typeof entry.thread_id === 'string') {
      if (!Number.isInteger(entry.index)) return { error: 'session evidence needs thread_id and index' };
      evidence.push({ threadId: entry.thread_id, index: entry.index as number, quote });
    } else {
      evidence.push({ quote });
    }
  }
  return {
    kind,
    attribution: kind === 'antipattern' ? attribution : null,
    patternKey,
    title,
    body,
    suggestion,
    evidence,
  };
}

function fallback(raw: unknown): CandidateItem {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    kind: REVIEW_KINDS.includes(r.kind as ReviewKind) ? (r.kind as ReviewKind) : 'observation',
    attribution: null,
    patternKey: typeof r.pattern_key === 'string' ? r.pattern_key.slice(0, 80) : 'invalid',
    title: typeof r.title === 'string' ? r.title.slice(0, 80) : '(invalid item)',
    body: typeof r.body === 'string' ? r.body.slice(0, 1200) : '',
    suggestion: null,
    evidence: [],
  };
}

function check(
  item: CandidateItem,
  ctx: {
    runId: string;
    digest: SessionDigest | { missing: string };
    bundle: string | null;
    now: Date;
    timezone: string;
  },
): { evidence: ReviewEvidence[]; regression: boolean } | { error: string } {
  if (item.kind === 'lookback' && weekday(ctx.now, ctx.timezone) !== 'Sun') {
    return { error: 'lookback items are accepted only in the Sunday run' };
  }

  const checked: ReviewEvidence[] = [];
  for (const e of item.evidence) {
    if (e.threadId !== undefined) {
      if ('missing' in ctx.digest) return { error: `session evidence cannot be checked: ${ctx.digest.missing}` };
      const shown = digestMessageText(ctx.digest, e.threadId, e.index!);
      if (shown === null) return { error: `no message ${e.threadId}#${e.index} in the session digest` };
      if (!shown.includes(e.quote)) return { error: `quote not found in ${e.threadId}#${e.index}` };
      const thread = ctx.digest.threads.find((t) => t.id === e.threadId)!;
      const at = thread.messages.find((m) => m.index === e.index)!.at;
      checked.push({ ...e, at, label: `${thread.source}《${thread.title || thread.id}》` });
    } else {
      if (ctx.bundle === null) return { error: `no evidence bundle for run ${ctx.runId || '(missing run_id)'}` };
      if (!ctx.bundle.includes(e.quote)) return { error: 'bundle quote not found in the run evidence bundle' };
      checked.push(e);
    }
  }

  const need = SESSION_THRESHOLDS[item.kind];
  if (need) {
    const sessionEvidence = checked.filter((e) => e.threadId !== undefined);
    const threads = new Set(sessionEvidence.map((e) => e.threadId)).size;
    const dates = new Set(sessionEvidence.map((e) => e.at!.slice(0, 10))).size;
    if (threads < need.threads || dates < need.dates) {
      return {
        error: `${item.kind} needs session evidence from ${need.threads} threads on ${need.dates} dates; got ${threads} threads on ${dates} dates`,
      };
    }
    if (item.kind === 'open_loop') {
      const cutoff = new Date(ctx.now.getTime() - OPEN_LOOP_MIN_AGE_DAYS * 86400_000).toISOString();
      if (!sessionEvidence.some((e) => e.at! <= cutoff)) {
        return { error: `open_loop evidence must include a message at least ${OPEN_LOOP_MIN_AGE_DAYS} days old` };
      }
    }
  }

  const since = new Date(ctx.now.getTime() - DEDUP_DAYS * 86400_000).toISOString();
  const previous = latestReviewForPattern(item.patternKey, since);
  if (previous && previous.status !== 'fixed') {
    return {
      error: `pattern ${item.patternKey} was already pushed on ${previous.createdAt.slice(0, 10)} (${previous.status})`,
    };
  }
  if (countPushedReviews(new Date(ctx.now.getTime() - 86400_000).toISOString()) >= DAILY_PUSH_CAP) {
    return { error: `daily push cap of ${DAILY_PUSH_CAP} reached` };
  }
  return { evidence: checked, regression: previous?.status === 'fixed' };
}

function weekday(now: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short' }).format(now);
}

const EVIDENCE_QUOTE_CHARS = 60;

export function renderReviewMessage(item: CandidateItem, regression: boolean, runUrl: string | null = null): string {
  const heading =
    item.kind === 'antipattern' && item.attribution
      ? `回顾｜${KIND_LABELS[item.kind]}（${ATTRIBUTION_LABELS[item.attribution]}）`
      : `回顾｜${KIND_LABELS[item.kind]}`;
  const body = [`${regression ? '修复后再次出现：' : ''}${item.title}`, '', item.body];
  if (item.suggestion) body.push('', `建议：${item.suggestion}`);
  if (item.evidence.length > 0) {
    body.push('', '依据：');
    for (const e of item.evidence.slice(0, 5)) {
      const where = e.threadId ? `${e.at?.slice(5, 10) ?? ''} ${e.label ?? '对话'}`.trim() : '证据包';
      body.push(`- ${where}：「${excerpt(e.quote, EVIDENCE_QUOTE_CHARS)}」`);
    }
  }
  if (runUrl) body.push('', `查看依据：${runUrl}`);
  return noticeText({ headline: heading, body });
}

export function reviewKeyboard(id: string): InlineButton[][] {
  return [
    [
      { text: '有用', callback_data: `${REVIEW_CALLBACK_PREFIX}${id}:u` },
      { text: '不对', callback_data: `${REVIEW_CALLBACK_PREFIX}${id}:w` },
      { text: '已处理', callback_data: `${REVIEW_CALLBACK_PREFIX}${id}:f` },
      { text: '忽略', callback_data: `${REVIEW_CALLBACK_PREFIX}${id}:d` },
    ],
  ];
}
