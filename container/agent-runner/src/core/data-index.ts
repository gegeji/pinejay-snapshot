import fs from 'node:fs';

import { ownerEnabled } from '@shared/extension-features.js';

import type { LookbackRoutes } from './lookback-instructions.js';

export const BOOK_LIBRARY_DIR = '/workspace/extra/kb/epub';

export interface DataIndexInput {
  selectedTools: readonly string[] | undefined;
  env: Readonly<Record<string, string | undefined>>;
  disabledExtensions: readonly string[];
  lookback: LookbackRoutes;
  directoryReadable?: (dir: string) => boolean;
}

interface ToolSource {
  owner: string;
  tools: readonly string[];
  required: readonly string[];
  serviceEnv?: string;
  describe: (tools: string) => string;
}

const TOOL_SOURCES: readonly ToolSource[] = [
  {
    owner: 'email',
    tools: ['search_email', 'read_email'],
    required: ['search_email', 'read_email'],
    serviceEnv: 'NANOCLAW_HOST_EMAIL_URL',
    describe: (tools) =>
      `- The user's fetched mail: who wrote, when, the subject and the full body. Find messages with ${tools}.`,
  },
  {
    owner: 'chronicle',
    tools: ['chronicle_query'],
    required: ['chronicle_query'],
    serviceEnv: 'NANOCLAW_HOST_CHRONICLE_URL',
    describe: (tools) =>
      `- The user's Chronicle: people, places, events and what happened on a given day. Query it with ${tools}, for example \`view-day\`, \`view-timeline\`, \`search\` or \`view-profile\`.`,
  },
  {
    owner: 'feeds',
    tools: ['search_feed_briefings', 'read_recent_briefings', 'read_feed_item'],
    required: [],
    serviceEnv: 'NANOCLAW_HOST_FEED_URL',
    describe: (tools) => `- The subscription briefings the user received and the items in them: ${tools}.`,
  },
  {
    owner: 'wiki',
    tools: [
      'wiki_list_pages',
      'wiki_read_page',
      'wiki_search_library',
      'wiki_read_doc',
      'wiki_find_conversations',
      'wiki_read_conversation',
    ],
    required: ['wiki_list_pages', 'wiki_read_page'],
    serviceEnv: 'NANOCLAW_HOST_WIKI_URL',
    describe: (tools) =>
      `- Topic pages the user asked you to keep, the book library by numbered paragraph, and the conversations of every topic by turn: ${tools}.`,
  },
  {
    owner: 'wiki',
    tools: ['wiki_list_pages', 'wiki_read_page'],
    required: ['wiki_list_pages', 'wiki_read_page'],
    serviceEnv: 'NANOCLAW_HOST_WIKI_PAGES_URL',
    describe: (tools) =>
      `- Topic pages on what the user read and studied, read only: ${tools}. The book library and the conversations behind them are not open to you here.`,
  },
  {
    owner: 'scheduling',
    tools: ['list_tasks', 'schedule_task', 'cancel_task'],
    required: ['list_tasks', 'schedule_task'],
    describe: (tools) =>
      `- Reminders and scheduled tasks of this conversation: ${tools}. Set a reminder only when the user asks for one.`,
  },
];

function defaultDirectoryReadable(dir: string): boolean {
  try {
    fs.readdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

function codeList(names: readonly string[]): string {
  return names.map((name) => `\`${name}\``).join(', ');
}

export function dataIndexLines(input: DataIndexInput): string[] {
  const selected = (name: string) => input.selectedTools === undefined || input.selectedTools.includes(name);
  const lines: string[] = [];
  if (input.lookback.conversationSearch) {
    lines.push(
      '- Earlier conversations of every topic, including messages the system sent the user: `thread_search`' +
        (input.lookback.conversationRead ? ', then `mem_fs` under `/threads`.' : '.'),
    );
  }
  if (input.lookback.memorySearch) {
    lines.push('- Saved decisions, preferences and facts about the user: `memory_search`.');
  }
  for (const source of TOOL_SOURCES) {
    if (!ownerEnabled(source.owner, input.disabledExtensions)) continue;
    if (source.serviceEnv && !input.env[source.serviceEnv]) continue;
    const tools = source.tools.filter(selected);
    if (tools.length === 0 || !source.required.every(selected)) continue;
    lines.push(source.describe(codeList(tools)));
  }
  if ((input.directoryReadable ?? defaultDirectoryReadable)(BOOK_LIBRARY_DIR)) {
    lines.push(
      `- The book library, read only, one folder per book with its chapters as HTML: \`${BOOK_LIBRARY_DIR}\`. Search it with \`rg\` and read the chapter that matches.`,
    );
  }
  return lines;
}

export function buildDataIndex(lines: readonly string[]): string {
  if (lines.length === 0) return '';
  return [
    '## What you can look up',
    '',
    'You can read these in this conversation. When a question depends on one of them, look it up before you answer rather than answering from memory, and say what you found and what you could not check.',
    '',
    ...lines,
  ].join('\n');
}
