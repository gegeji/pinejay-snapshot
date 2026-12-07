import { z } from 'zod';

import { writeMessageOut } from '../../core/db/messages-out.js';
import { clampInt } from '../../core/util/clamp.js';
import { newId } from '@shared/ids.js';
import { generateRuleId } from '../../core/util/ids.js';
import { getJson } from './host-fetch.js';
import { registerModuleTools } from './server.js';
import { defineTool, err, ok, type McpToolDefinition } from './types.js';

const SOURCE_ENUM = ['alpha', 'gamma', 'delta'] as const;
const KIND_ENUM = ['negative', 'positive', 'elaborate', 'free_text', 'ambiguous'] as const;
const SCOPE_ENUM = ['global', 'AI', 'Deep', 'News', 'Email'] as const;

function generateMsgId(): string {
  return newId('feedback');
}

function emitFeedbackSystemAction(action: string, payload: Record<string, unknown>): void {
  writeMessageOut({
    id: generateMsgId(),
    kind: 'system',
    content: JSON.stringify({ action, ...payload }),
  });
}

const recordFeedbackInput = z.object({
  source: z.enum(SOURCE_ENUM),
  kind: z.enum(KIND_ENUM),
  item_ids: z
    .array(z.int().min(1))
    .optional()
    .describe('feed_items.id list (optional, gamma always includes; alpha may include if scope known)'),
  raw_text: z.string().optional().describe('original reply text or button label'),
  channel: z.string(),
  user_id: z.string().describe('<channel>:<handle>'),
  original_message_id: z.string().optional().describe('platform-level id of the digest message replied to'),
  digest_briefing_id: z.int().min(1).optional().describe('feed_briefings.id when known'),
  derived_rule: z
    .object({
      rule_text: z.string().describe('full rule line, no leading "- "'),
      scope: z.enum(SCOPE_ENUM),
    })
    .optional()
    .describe('Optional. Present only when this feedback maps to a curation_rules.md rule append.'),
});

export type RecordFeedbackInput = z.infer<typeof recordFeedbackInput>;

const readRecentFeedbackInput = z.object({
  days: z.number().optional().describe('Time window in days (default 7, clamped 1..90)'),
  source: z.enum(SOURCE_ENUM).optional().describe('Optional source filter'),
});

export type ReadRecentFeedbackInput = z.infer<typeof readRecentFeedbackInput>;

export async function handleReadRecentFeedback(input: ReadRecentFeedbackInput) {
  const days = clampInt(input.days, 7, 1, 90);
  const params: Record<string, string | number> = { days };
  if (input.source) params.source = input.source;
  try {
    const data = await getJson('/feedback/recent', params);
    if (typeof data !== 'object' || data === null || !Array.isArray((data as { items?: unknown }).items)) {
      return err('host returned malformed response (missing items array)');
    }
    return ok(JSON.stringify((data as { items: unknown[] }).items));
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e));
  }
}

export async function handleRecordFeedback(args: RecordFeedbackInput) {
  if (args.channel.length === 0) {
    return err('channel is required and must be a non-empty string');
  }
  if (args.user_id.length === 0) {
    return err('user_id is required and must be a non-empty string');
  }
  if (args.item_ids !== undefined && args.item_ids.length === 0) {
    return err('item_ids, when present, must be a non-empty array of positive integers');
  }
  const item_ids = args.item_ids ?? null;
  const raw_text = args.raw_text ?? null;
  const original_message_id = args.original_message_id ?? null;
  const digest_briefing_id = args.digest_briefing_id ?? null;

  let derived_rule: { rule_id: string; rule_text: string; scope: string } | undefined;
  if (args.derived_rule !== undefined) {
    const dr = args.derived_rule;
    if (dr.rule_text.length === 0) {
      return err('derived_rule.rule_text is required when derived_rule is present');
    }
    derived_rule = {
      rule_id: generateRuleId(),
      rule_text: dr.rule_text,
      scope: dr.scope,
    };
  }

  emitFeedbackSystemAction('record_feedback', {
    source: args.source,
    kind: args.kind,
    item_ids,
    raw_text,
    channel: args.channel,
    user_id: args.user_id,
    original_message_id,
    digest_briefing_id,
    derived_rule,
  });

  if (derived_rule) {
    return ok(`recorded feedback (${args.kind}); proposed rule ${derived_rule.rule_id}: ${derived_rule.rule_text}`);
  }
  return ok(`recorded feedback (${args.kind})`);
}

export const recordFeedback = defineTool({
  name: 'record_feedback',
  description:
    'Record user feedback (α reply text, ambiguous, or noop). When the agent decides the feedback is a clear durable preference, include a derived_rule block to atomically append a rule to ## 反馈自动追加 of curation_rules.md. Writes are fire-and-forget; the host applies them.',
  input: recordFeedbackInput,
  handler: handleRecordFeedback,
});

export const readRecentFeedback = defineTool({
  name: 'read_recent_feedback',
  description:
    'Read recent feedback events from feed.db.feedback. Use to check whether a candidate rule was recently undone, or to look up γ button-click patterns. Returns a JSON array of feedback rows.',
  input: readRecentFeedbackInput,
  handler: handleReadRecentFeedback,
});

export const feedbackTools: McpToolDefinition[] = [recordFeedback, readRecentFeedback];

registerModuleTools('feedback', 'feedback', feedbackTools);
