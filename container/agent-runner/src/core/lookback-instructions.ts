import { NMEM_MCP_SERVER_NAME } from '../shared/providers/mcp-tool-filter.js';

export interface LookbackRoutes {
  conversationSearch: boolean;
  conversationRead: boolean;
  memorySearch: boolean;
  conversationArchive: boolean;
}

export function callableNmemTools(
  mountedServers: Readonly<Record<string, unknown>>,
  toolAllow: Readonly<Record<string, readonly string[]>> | undefined,
): ReadonlySet<string> {
  if (!(NMEM_MCP_SERVER_NAME in mountedServers)) return new Set();
  return new Set(toolAllow?.[NMEM_MCP_SERVER_NAME] ?? []);
}

export function lookbackRoutes(nmemTools: ReadonlySet<string>, conversationArchive: boolean): LookbackRoutes {
  const conversationSearch = nmemTools.has('thread_search');
  return {
    conversationSearch,
    conversationRead: conversationSearch && nmemTools.has('mem_fs'),
    memorySearch: nmemTools.has('memory_search'),
    conversationArchive,
  };
}

let launchRoutes: LookbackRoutes | null = null;

export function rememberLaunchLookback(routes: LookbackRoutes): void {
  launchRoutes = routes;
}

export function launchLookback(): LookbackRoutes | null {
  return launchRoutes;
}

export function buildLookbackInstructions(routes: LookbackRoutes): string {
  const places: string[] = [];
  if (routes.conversationSearch) {
    const read = routes.conversationRead
      ? ' Then read only the messages you need from the matching conversation with `mem_fs` under `/threads`: `grep` for the words, `stat` before you `cat` a long thread, and do not page through whole threads.'
      : '';
    places.push(
      `- Earlier conversations, from every topic and not only this one: the nowledge-mem tool \`thread_search\`.${read}`,
    );
  }
  if (routes.memorySearch) {
    places.push('- Saved decisions, preferences and facts: the nowledge-mem tool `memory_search`.');
  }
  if (routes.conversationArchive) {
    places.push("- Transcripts of this group's earlier sessions: the `conversations/` folder in your workspace.");
  }
  if (places.length === 0) return '';
  return [
    '## Looking back',
    '',
    'When the user refers to something from before that is not in this conversation, such as an earlier discussion, a decision, something they asked you to do, "last time" or "like before", run one targeted search before you answer. A memory briefing at the top of the turn is a summary, not a substitute for this search.',
    '',
    ...places,
    '',
    'The failure to avoid is answering from the current conversation alone, or saying there is no record, without having searched. If the search finds nothing relevant, tell the user where you looked; if the search itself failed, say that instead.',
  ].join('\n');
}
