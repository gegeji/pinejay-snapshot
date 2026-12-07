import { z } from 'zod';

import { deriveHostUrl } from './host-fetch.js';
import { registerModuleTools } from './server.js';
import { defineTool, err, ok, type McpToolDefinition, type ToolInput, type ToolSpec } from './types.js';

const DEFAULT_HOST_WIKI_URL = 'http://host.docker.internal:3001/wiki';

function wikiBaseUrl(): string {
  const pages = process.env.NANOCLAW_HOST_WIKI_PAGES_URL;
  if (!process.env.NANOCLAW_HOST_WIKI_URL && pages) return pages;
  return deriveHostUrl('NANOCLAW_HOST_WIKI_URL', DEFAULT_HOST_WIKI_URL, (url) => {
    url.pathname = '/wiki';
    url.search = '';
    url.hash = '';
  });
}

export async function callWiki(op: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const bearer = process.env.NANOCLAW_HOST_SERVICE_BEARER;
  if (!bearer) throw new Error('Host wiki bearer is unavailable');
  const response = await fetch(`${wikiBaseUrl().replace(/\/$/, '')}/${op}`, {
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
        return ok(JSON.stringify(await callWiki(op, input), null, 2));
      } catch (error) {
        return err(error instanceof Error ? error.message : String(error));
      }
    },
  });
}

const BASIS = z
  .object({
    messageId: z.union([z.string(), z.number()]).optional(),
    kind: z.enum(['requested', 'agreed', 'backfill', 'suggestion', 'external', 'chronicle']),
    taskId: z.string().optional(),
  })
  .describe(
    'What this write rests on. Normally the user message: messageId is the id shown on that message in this conversation; kind is "requested" when the user asked for the page, "agreed" when they said yes to your question. Only in a task the Host started: kind "backfill", "suggestion", "external" or "chronicle" with the taskId its prompt gives, and no messageId.',
  );

const PARAGRAPHS = z
  .array(
    z.array(
      z.object({
        text: z.string(),
        citations: z.array(z.string()).min(1),
      }),
    ),
  )
  .describe('Paragraphs; each paragraph is a list of sentences, each sentence with the ids of its citations.');

const TURN = z.object({ dir: z.enum(['in', 'out']), seq: z.number() });

export const wikiTools: McpToolDefinition[] = [
  forward('list_pages', {
    name: 'wiki_list_pages',
    description:
      'List topic pages, newest first, or those whose title, subtitle or text contain `query`. Check here before creating a page.',
    input: z.object({ query: z.string().optional() }),
  }),
  forward('read_page', {
    name: 'wiki_read_page',
    description:
      'Read one topic page: its version, sections with their versions and paragraphs, every registered citation with its number, questions and related pages.',
    input: z.object({ pageId: z.string() }),
  }),
  forward('list_books', {
    name: 'wiki_list_books',
    description:
      'List the book library folders (one per book or magazine issue) whose name contains `query`, with how many files each has.',
    input: z.object({ query: z.string().optional() }),
  }),
  forward('search_library', {
    name: 'wiki_search_library',
    description:
      'Search the book library. Titles are searched everywhere; paragraph text is searched in books already opened, and with `book` (a folder name from wiki_list_books) the whole book is searched. Each hit gives the file path and paragraph number n to cite.',
    input: z.object({ query: z.string(), book: z.string().optional(), limit: z.number().optional() }),
  }),
  forward('read_doc', {
    name: 'wiki_read_doc',
    description:
      'Read a library file as numbered paragraphs, by `path` (library-relative, as search returns it) or `docId`, from paragraph `from`, `count` at a time. These numbers are the ones to cite.',
    input: z.object({
      path: z.string().optional(),
      docId: z.string().optional(),
      from: z.number().optional(),
      count: z.number().optional(),
    }),
  }),
  forward('find_conversations', {
    name: 'wiki_find_conversations',
    description:
      'Find conversation turns of any topic whose text contains `query`, newest first. Each hit gives the sessionId and the turn’s dir and seq.',
    input: z.object({ query: z.string(), limit: z.number().optional() }),
  }),
  forward('read_conversation', {
    name: 'wiki_read_conversation',
    description:
      'Read a conversation’s turns in order, with dir, seq and text. Without `from` it returns the latest `limit` turns.',
    input: z.object({ sessionId: z.string(), from: z.number().optional(), limit: z.number().optional() }),
  }),
  forward('cite', {
    name: 'wiki_cite',
    description:
      'Register a citation for a page and get its id. kind "library": path and paragraph n, optional bookTitle as the user knows the book or magazine; kind "conversation": sessionId and turns [{dir, seq}], optional short label of what the turns are about, without the date; kind "unsourced": a short note for general knowledge you add yourself; kind "external", only in a task from a Lody conversation: positions, the turn positions its prompt shows. The Host reads and saves the cited text itself.',
    input: z.object({
      pageId: z.string(),
      kind: z.enum(['library', 'conversation', 'unsourced', 'external']),
      positions: z.array(z.number()).optional(),
      path: z.string().optional(),
      n: z.number().optional(),
      bookTitle: z.string().optional(),
      sessionId: z.string().optional(),
      turns: z.array(TURN).optional(),
      label: z.string().optional(),
      note: z.string().optional(),
      basis: BASIS,
    }),
  }),
  forward('create_page', {
    name: 'wiki_create_page',
    description:
      'Create an empty topic page with a title and an optional subtitle such as the English name; then register citations and write its lead and sections.',
    input: z.object({ title: z.string(), subtitle: z.string().optional(), basis: BASIS }),
  }),
  forward('write_section', {
    name: 'wiki_write_section',
    description:
      'Add or rewrite one section. heading null is the lead. To add, omit sectionId and pass the page version as baseVersion; to rewrite, pass sectionId and that section’s version. Every sentence needs at least one citation of this page, and the Host checks each sourced sentence against the saved source text before writing: a sentence that says more than its sources refuses the whole section. summary is one sentence saying what changed.',
    input: z.object({
      pageId: z.string(),
      sectionId: z.string().optional(),
      baseVersion: z.number(),
      heading: z.string().nullable(),
      paragraphs: PARAGRAPHS,
      summary: z.string(),
      basis: BASIS,
    }),
  }),
  forward('propose_section', {
    name: 'wiki_propose_section',
    description:
      'Only in a comment task the Host started: hand in a rewrite of the section the comment is about, for the user to accept or not. The page does not change until they accept. Same arguments and checks as wiki_write_section (sectionId and that section’s version as baseVersion); basis is the task’s { kind: "suggestion", taskId }.',
    input: z.object({
      pageId: z.string(),
      sectionId: z.string(),
      baseVersion: z.number(),
      heading: z.string().nullable(),
      paragraphs: PARAGRAPHS,
      summary: z.string(),
      basis: BASIS,
    }),
  }),
  forward('propose_source', {
    name: 'wiki_propose_source',
    description:
      'Only in a find-source task the Host started: propose a source for the unsourced citation the task names. kind "library": path and paragraph n, optional bookTitle; kind "conversation": sessionId and turns [{dir, seq}], optional label. The Host reads the source itself and checks the sentences that cite the citation against it; if the user accepts, the source takes the citation’s place under the same number. summary is one sentence; basis is the task’s { kind: "suggestion", taskId }.',
    input: z.object({
      citationId: z.string(),
      kind: z.enum(['library', 'conversation']),
      path: z.string().optional(),
      n: z.number().optional(),
      bookTitle: z.string().optional(),
      sessionId: z.string().optional(),
      turns: z.array(TURN).optional(),
      label: z.string().optional(),
      summary: z.string(),
      basis: BASIS,
    }),
  }),
  forward('finish_job', {
    name: 'wiki_finish_job',
    description:
      'Only in a comment or find-source task the Host started: end it without a proposal, with one sentence saying why (the sources do not support the change, or nothing says what the sentences say). basis is the task’s { kind: "suggestion", taskId }.',
    input: z.object({ reason: z.string(), basis: BASIS }),
  }),
  forward('add_question', {
    name: 'wiki_add_question',
    description:
      'Record a question the user raised about the topic: the day asked (YYYY-MM-DD), the question, whether it was answered, and a one-sentence answer if so, with optional citation ids.',
    input: z.object({
      pageId: z.string(),
      askedOn: z.string(),
      question: z.string(),
      answered: z.boolean(),
      answer: z.string().optional(),
      citations: z.array(z.string()).optional(),
      basis: BASIS,
    }),
  }),
  forward('cite_question', {
    name: 'wiki_cite_question',
    description:
      'Only in a backfill supplement task: add conversation citation ids, registered with wiki_cite on the same page, to a question already recorded there. The question keeps its words and the citations it has.',
    input: z.object({ questionId: z.string(), citations: z.array(z.string()), basis: BASIS }),
  }),
  forward('link_entities', {
    name: 'wiki_link_entities',
    description:
      'Replace the list of Chronicle people, groups, organisations and occurrences a page names: up to 12 { entityId, note }, the entity id as chronicle_query shows it and one sentence on the concrete link with the topic, such as "提出了第二节的改进思路", never "相关". The call replaces the page\'s whole list, so start from the entities wiki_read_page returns and keep the ones that still hold. Same basis as the page writes.',
    input: z.object({
      pageId: z.string(),
      entities: z.array(z.object({ entityId: z.number(), note: z.string() })),
      basis: BASIS,
    }),
  }),
  forward('note_life_turns', {
    name: 'wiki_note_life_turns',
    description:
      'Hand the user\'s own turns about particular people, what happened, their situation or their judgement to Chronicle, the user\'s life record, by position only; the Host reads the words itself. Pinejay conversation: turns [{ sessionId, epoch, seq }], seq being the inbound sequence number of the user\'s message (dir "in" in wiki_read_conversation) and epoch the clear count it shows; in a task from a Lody conversation: positions, the turn positions its prompt shows. note is one sentence saying why, such as "讲到木工课师傅对选料的意见"; it is kept for the user to check and does not go into Chronicle. Only the turns of this task\'s own material, never a reply. Same basis as the page writes.',
    input: z.object({
      turns: z.array(z.object({ sessionId: z.string(), epoch: z.number(), seq: z.number() })).optional(),
      positions: z.array(z.number()).optional(),
      note: z.string(),
      basis: BASIS,
    }),
  }),
  forward('set_related', {
    name: 'wiki_set_related',
    description: 'Replace a page’s related topics: up to 8 other pages, each with one short reason.',
    input: z.object({
      pageId: z.string(),
      related: z.array(z.object({ pageId: z.string(), reason: z.string() })),
      basis: BASIS,
    }),
  }),
];

registerModuleTools('wiki', 'wiki', wikiTools);
