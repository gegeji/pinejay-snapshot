import { deriveHostUrl } from './host-fetch.js';
import { registerModuleTools } from './server.js';
import { z } from 'zod';

import { defineTool, err, ok, type McpToolDefinition, type ToolInput, type ToolSpec } from './types.js';

const DEFAULT_HOST_WORDBANK_URL = 'http://host.docker.internal:3001/wordbank';

function wordbankBaseUrl(): string {
  return deriveHostUrl('NANOCLAW_HOST_WORDBANK_URL', DEFAULT_HOST_WORDBANK_URL, (url) => {
    url.pathname = '/wordbank';
    url.search = '';
    url.hash = '';
  });
}

export async function callWordbank(op: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const bearer = process.env.NANOCLAW_HOST_SERVICE_BEARER;
  if (!bearer) throw new Error('Host wordbank bearer is unavailable');
  const response = await fetch(`${wordbankBaseUrl().replace(/\/$/, '')}/${op}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const parsed = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || !parsed || parsed.ok !== true) {
    const message = parsed && typeof parsed.error === 'string' ? parsed.error : `HTTP ${response.status}`;
    const code = parsed && typeof parsed.code === 'string' ? ` (${parsed.code})` : '';
    throw new Error(`${message}${code}`);
  }
  const { ok: _ok, ...rest } = parsed;
  return rest;
}

function forward<Input extends ToolInput>(op: string, spec: Omit<ToolSpec<Input>, 'handler'>): McpToolDefinition {
  return defineTool({
    ...spec,
    async handler(input) {
      try {
        return ok(JSON.stringify(await callWordbank(op, input), null, 2));
      } catch (error) {
        return err(error instanceof Error ? error.message : String(error));
      }
    },
  });
}

const SOURCE = z
  .object({
    kind: z.enum(['library', 'conversation']),
    path: z.string().optional(),
    n: z.number().optional(),
    seq: z.union([z.number(), z.string()]).optional(),
    title: z.string().optional().describe('Conversation only: the title of the pasted text, when known.'),
  })
  .describe(
    'Where the sentence is; the Host reads it from there. Book library: { kind: "library", path, n } with the file path and paragraph number from wordbank_find_source. Text pasted into this conversation: { kind: "conversation", seq } with the id shown on that message.',
  );

const BACKFILL_BASIS = z
  .object({ kind: z.enum(['backfill']), taskId: z.string() })
  .describe('The backfill task: { kind: "backfill", taskId } as its prompt gives it.');

export const wordbankTools: McpToolDefinition[] = [
  forward('lookup', {
    name: 'wordbank_lookup',
    description:
      'Check which phrases the wordbank already has. Gives, for each phrase, the kept entries with the same normalized expression and their source; with `source`, whether each is from that same text.',
    input: z.object({
      expressions: z.array(z.string()).min(1).max(50),
      source: SOURCE.optional(),
    }),
  }),
  forward('find_source', {
    name: 'wordbank_find_source',
    description:
      "Find the paragraph of the book library a phrase comes from. Searches paragraph text (with `book`, a library folder name, the whole book) and gives each hit's file path, paragraph number n and text, to pass as the source of wordbank_note.",
    input: z.object({ query: z.string(), book: z.string().optional(), limit: z.number().optional() }),
  }),
  forward('note', {
    name: 'wordbank_note',
    description:
      'Keep a batch of phrases the user agreed to, or asked to keep. The Host checks the basis message, reads each sentence from its source, has the phrase checked against it, and answers per phrase: saved, existing (already kept from the same text) or rejected with the reason.',
    input: z.object({
      basis: z
        .object({
          messageId: z.union([z.string(), z.number()]).optional(),
          kind: z.enum(['agreed', 'requested', 'backfill']),
          taskId: z.string().optional(),
        })
        .describe(
          'The user message this rests on: messageId is the id shown on it; kind "agreed" when the user agreed to your list, "requested" when they asked to keep phrases directly or sent /word. Only in a backfill task the Host started: kind "backfill" with the taskId its prompt gives, and no messageId.',
        ),
      entries: z
        .array(
          z.object({
            expression: z.string().describe('The phrase as it stands in the text, verb phrases in base form.'),
            requested_expression: z.string().optional().describe('How the user wrote it.'),
            language: z.string().describe('Language code, such as en or ja.'),
            topic: z.string().describe('Topic path, such as economics/property.'),
            meaning: z.string().describe('Short meaning in Chinese.'),
            explanation: z.string().optional().describe('One sentence on how it works in that sentence.'),
            simple_rewrite: z.string().optional(),
            tags: z.array(z.string()).optional(),
            source: SOURCE,
            askedSeq: z
              .union([z.number(), z.string()])
              .describe('The id shown on the user message where the phrase was asked about or explained.'),
          }),
        )
        .min(1)
        .max(30),
    }),
  }),
  forward('read_discussion', {
    name: 'wordbank_read_discussion',
    description:
      "Only in a backfill task the Host started: read the turns of the discussion the task names, `from` and `limit` at a time, with each turn's dir and seq. User words are as the Host kept them.",
    input: z.object({ basis: BACKFILL_BASIS, from: z.number().optional(), limit: z.number().optional() }),
  }),
  forward('backfill_done', {
    name: 'wordbank_backfill_done',
    description:
      'Only in a backfill task the Host started: close it with one line saying what was kept, or why the discussion held no phrase.',
    input: z.object({ basis: BACKFILL_BASIS, note: z.string() }),
  }),
];

export function wordbankToolsForEnv(env: NodeJS.ProcessEnv): McpToolDefinition[] {
  return env.NANOCLAW_HOST_WORDBANK_URL ? wordbankTools : [];
}

registerModuleTools(
  'wordbank',
  'word-daily',
  wordbankToolsForEnv(process.env),
  wordbankTools.map((tool) => tool.tool.name),
);
