import { apiFetch } from '../lib/apiFetch.js';
import { useQuery } from '../lib/queryCache.js';
import type {
  WikiChangesResponse,
  WikiCitationDetail,
  WikiExternalSnapshotView,
  WikiLibraryParagraph,
  WikiHandoffBoardView,
  WikiLodyIngestView,
  WikiLodyTokenView,
  WikiNetworkResponse,
  WikiPageBoardView,
  WikiPageListResponse,
  WikiSourceDoc,
  WikiSuggestionView,
  WikiSuggestionsResponse,
} from '../../../src/shared/contracts/shared/wiki-wire';

export type {
  WikiHandoffBoardRow,
  WikiHandoffBoardView,
  WikiPageEntityView,
  WikiChangeView,
  WikiConversationHitView,
  WikiEditSegment,
  WikiLibraryHitView,
  WikiWebFetchResult,
  WikiProposalView,
  WikiSuggestionView,
  WikiSuggestionsResponse,
  WikiCitationDetail,
  WikiCitationSummary,
  WikiExternalSnapshotView,
  WikiExternalTurnUse,
  WikiLibraryParagraph,
  WikiLodyIngestView,
  WikiLodyTokenView,
  WikiMentionView,
  WikiNeighborView,
  WikiNetworkLink,
  WikiNetworkPage,
  WikiNetworkResponse,
  WikiPageBoardView,
  WikiPageListItem,
  WikiPageView,
  WikiParagraphView,
  WikiSectionView,
  WikiSourceDoc,
  WikiSourceUse,
} from '../../../src/shared/contracts/shared/wiki-wire';

const BASE = '/api/runtime-board/wiki/';

export class WikiNotFound extends Error {}

async function readJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const res = await apiFetch(`${BASE}${path}`, { signal });
  if (res.status === 404) throw new WikiNotFound(path);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

export function useWikiPages(query: string) {
  const path = query ? `pages?q=${encodeURIComponent(query)}` : 'pages';
  return useQuery<WikiPageListResponse>(`wiki:${path}`, (signal) => readJson(path, signal));
}

export function useWikiNetwork() {
  return useQuery<WikiNetworkResponse>('wiki:network', (signal) => readJson('network', signal));
}

export function useWikiPage(pageId: string | null) {
  return useQuery<WikiPageBoardView>(pageId ? `wiki:page:${pageId}` : null, (signal) =>
    readJson(`pages/${encodeURIComponent(pageId ?? '')}`, signal),
  );
}

export function useWikiSuggestions(pageId: string | null, polling: boolean) {
  return useQuery<WikiSuggestionsResponse>(
    pageId ? `wiki:suggestions:${pageId}` : null,
    (signal) => readJson(`pages/${encodeURIComponent(pageId ?? '')}/suggestions`, signal),
    { pollMs: polling ? 3000 : 0 },
  );
}

export class WikiWriteError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function wikiRequestId(): string {
  return `web-${crypto.randomUUID()}`;
}

export async function postWikiSuggestion(path: string, body: Record<string, unknown>): Promise<WikiSuggestionView> {
  const res = await apiFetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const parsed = (await res.json().catch(() => null)) as {
    suggestion?: WikiSuggestionView;
    error?: string;
    message?: string;
  } | null;
  if (!res.ok || !parsed?.suggestion) {
    throw new WikiWriteError(res.status, parsed?.error ?? `HTTP ${res.status}`, parsed?.message ?? '');
  }
  return parsed.suggestion;
}

export function useWikiCitation(citationId: string | null) {
  return useQuery<WikiCitationDetail>(citationId ? `wiki:citation:${citationId}` : null, (signal) =>
    readJson(`citations/${encodeURIComponent(citationId ?? '')}`, signal),
  );
}

export function useWikiParagraph(docId: string | null, n: number | null) {
  const key = docId !== null && n !== null ? `wiki:paragraph:${docId}:${n}` : null;
  return useQuery<WikiLibraryParagraph>(key, (signal) =>
    readJson(`library/paragraph?doc=${encodeURIComponent(docId ?? '')}&n=${n ?? 0}`, signal),
  );
}

export function useWikiSnapshot(snapshotId: string | null) {
  return useQuery<WikiExternalSnapshotView>(snapshotId ? `wiki:snapshot:${snapshotId}` : null, (signal) =>
    readJson(`external/snapshots/${encodeURIComponent(snapshotId ?? '')}`, signal),
  );
}

export function useWikiLodyTokens() {
  return useQuery<{ tokens: WikiLodyTokenView[] }>('wiki:lody:tokens', (signal) => readJson('external/tokens', signal));
}

export function useWikiHandoffs() {
  return useQuery<WikiHandoffBoardView>('wiki:handoffs', (signal) => readJson('chronicle-handoffs', signal));
}

export function useWikiLodyIngests() {
  return useQuery<{ ingests: WikiLodyIngestView[] }>('wiki:lody:ingests', (signal) =>
    readJson('external/ingests', signal),
  );
}

export function useWikiSource(docId: string | null) {
  return useQuery<WikiSourceDoc>(docId ? `wiki:doc:${docId}` : null, (signal) =>
    readJson(`library/doc/${encodeURIComponent(docId ?? '')}`, signal),
  );
}

export function useWikiChanges(pageId: string | null) {
  return useQuery<WikiChangesResponse>(pageId ? `wiki:changes:${pageId}` : null, (signal) =>
    readJson(`pages/${encodeURIComponent(pageId ?? '')}/changes`, signal),
  );
}

export async function writeWiki<T>(method: 'POST' | 'PUT', path: string, body: Record<string, unknown>): Promise<T> {
  const res = await apiFetch(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: wikiRequestId(), ...body }),
  });
  const parsed = (await res.json().catch(() => null)) as (T & { error?: string; message?: string }) | null;
  if (!res.ok || !parsed) {
    throw new WikiWriteError(res.status, parsed?.error ?? `HTTP ${res.status}`, parsed?.message ?? '');
  }
  return parsed;
}

export async function searchWiki<T>(
  kind: 'library' | 'conversations',
  query: string,
  signal?: AbortSignal,
): Promise<T[]> {
  const body = await readJson<{ hits: T[] }>(
    `${kind}/search?q=${encodeURIComponent(query)}`,
    signal ?? new AbortController().signal,
  );
  return body.hits;
}
