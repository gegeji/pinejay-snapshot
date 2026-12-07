import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { writeMessageOut } from '../../core/db/messages-out.js';
import { newId } from '@shared/ids.js';
import { registerModuleTools } from './server.js';
import { defineTool, err, ok } from './types.js';

const KINDS = [
  'antipattern',
  'open_loop',
  'repeated_work',
  'contradiction',
  'drift',
  'attention',
  'observation',
  'lookback',
] as const;
const ATTRIBUTIONS = ['infrastructure', 'instruction', 'agent_behavior'] as const;
const OUTCOMES = ['submitted', 'insufficient_evidence', 'already_in_ledger', 'silent'] as const;
const RUN_ID = /^\d{8}-\d{6}$/;

const runIdSchema = z.string().describe('The run id from the task prompt, YYYYMMDD-HHMMSS');

const publishReviewInput = z.object({
  run_id: runIdSchema,
  items: z.array(
    z.object({
      kind: z.enum(KINDS),
      attribution: z.enum(ATTRIBUTIONS).optional().describe('Required for antipattern'),
      pattern_key: z.string().describe('Stable lowercase-hyphen key, reused if the pattern recurs'),
      title: z.string().describe('At most 80 characters'),
      body: z.string().describe('At most 1200 characters'),
      suggestion: z.string().optional().describe('What to change; at most 600 characters'),
      evidence: z.array(
        z.object({
          thread_id: z.string().optional().describe('nMem thread id from a session line'),
          index: z.int().optional().describe('Message index from the same line'),
          quote: z.string().describe('Copied exactly from the line or the section text'),
        }),
      ),
    }),
  ),
});

export type PublishReviewInput = z.infer<typeof publishReviewInput>;

const reviewBundleSectionInput = z.object({
  run_id: runIdSchema,
  section: z.string().optional().describe('A section name as listed, e.g. "Sessions (nMem, last 7 days)"'),
  offset: z.int().optional().describe('Line to continue from when a section was cut short'),
});

const reviewThreadMessagesInput = z.object({
  run_id: runIdSchema,
  thread_id: z.string().describe('Thread id from the Sessions section'),
  from_index: z.int().optional().describe('First message index to return'),
  to_index: z.int().optional().describe('Last message index to return'),
});

const submitReviewRunInput = z.object({
  run_id: runIdSchema,
  candidates: z.array(
    z.object({
      category: z.enum(KINDS),
      attribution: z.enum(ATTRIBUTIONS).optional().describe('For antipattern'),
      pattern_key: z.string().describe('The key the item would carry in publish_review'),
      title: z.string().describe('At most 80 characters'),
      threads: z.array(z.string()).optional().describe('Thread ids the candidate rests on'),
      outcome: z
        .enum(OUTCOMES)
        .describe(
          'submitted (goes to publish_review), insufficient_evidence, already_in_ledger, or silent (not sure enough)',
        ),
      reason: z.string().optional().describe('Required unless submitted; at most 300 characters'),
    }),
  ),
  conclusion: z.string().describe('One line, at most 200 characters, for the whole run'),
});

export async function handlePublishReview(args: PublishReviewInput): Promise<CallToolResult> {
  if (!RUN_ID.test(args.run_id)) {
    return err('run_id is required: the run id given in the task prompt');
  }
  if (args.items.length === 0) {
    return err('items must be a non-empty array; submit nothing when there is nothing to report');
  }
  writeMessageOut({
    id: newId('hermes-review'),
    kind: 'system',
    content: JSON.stringify({ action: 'hermes_review_publish', run_id: args.run_id, items: args.items }),
  });
  return ok(
    `submitted ${args.items.length} item(s). The Host checks each one; refused items and their reasons appear in the next bundle's Review Ledger.`,
  );
}

async function callReviewService(route: string, body: Record<string, unknown>): Promise<CallToolResult> {
  const base = process.env.NANOCLAW_HOST_HERMES_REVIEW_URL;
  const bearer = process.env.NANOCLAW_HOST_SERVICE_BEARER;
  if (!base || !bearer) return err('the review tools are available only to hermes_agent');
  let response: Response;
  try {
    response = await fetch(`${base.replace(/\/+$/, '')}/${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (error) {
    return err(`the Host review service is unreachable: ${error instanceof Error ? error.message : String(error)}`);
  }
  let reply: Record<string, unknown>;
  try {
    reply = (await response.json()) as Record<string, unknown>;
  } catch {
    return err(`the Host review service returned HTTP ${response.status}`);
  }
  if (!response.ok || reply.ok !== true) {
    const issues = Array.isArray(reply.issues) ? `\n- ${reply.issues.map(String).join('\n- ')}` : '';
    return err(`${typeof reply.error === 'string' ? reply.error : `HTTP ${response.status}`}${issues}`);
  }
  return ok(typeof reply.text === 'string' ? reply.text : JSON.stringify(reply));
}

export const publishReview = defineTool({
  name: 'publish_review',
  description:
    'Submit Hermes review findings for the user. Call once per run, after submit_review_run. The Host verifies quotes and cross-session thresholds before anything is sent.',
  input: publishReviewInput,
  handler: handlePublishReview,
});

export const reviewBundleSection = defineTool({
  name: 'review_bundle_section',
  description:
    "Read this run's evidence bundle. Without section: the run header and the list of sections. With section: that section; long sections come in pages, continue with offset. The Host logs every read.",
  input: reviewBundleSectionInput,
  handler: (input) => callReviewService('bundle-section', input),
});

export const reviewThreadMessages = defineTool({
  name: 'review_thread_messages',
  description:
    "Read messages of one nMem thread from this run's frozen session digest, as citable `[thread_id#index] date role {signals}: text` lines. A finding may cite only threads read here. The Host logs every read.",
  input: reviewThreadMessagesInput,
  handler: (input) => callReviewService('thread-messages', input),
});

export const submitReviewRun = defineTool({
  name: 'submit_review_run',
  description:
    'Record this run once: every candidate pattern considered and where it went, and a one-line conclusion. Call it even when nothing clears the bar; a run without it is recorded as incomplete. Candidates may cite only threads read with review_thread_messages.',
  input: submitReviewRunInput,
  handler: (input) => callReviewService('submit-run', input),
});

registerModuleTools('hermes-review', 'hermes', [
  reviewBundleSection,
  reviewThreadMessages,
  submitReviewRun,
  publishReview,
]);
