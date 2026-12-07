import { instrumentedFetch } from '../../shared/util/instrumented-fetch.js';
import { swrCache, type CacheEntry as SwrEntry, type CacheStore } from '../../shared/util/swr-cache.js';
import type { BoardRoute } from '../../shared/contracts/host-service.js';
import { sendBoardJson } from '../../core/runtime-board/http-errors.js';
import { nmemApiUrl, nmemAuthHeaders } from './nmem-cli.js';

export interface MemoryActivityItem {
  id: string;
  title: string;
  importance: number | null;
  createdAt: string | null;
  unitType: string | null;
  deepLink: string;
}

export interface MemoryActivityResult {
  agentGroupId: string;
  items: MemoryActivityItem[];
  offline: boolean;
  readError: string | null;
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface QueryMemoryActivityOpts {
  limit?: number;
  nowMs?: number;
  fetchImpl?: FetchFn;
  apiBase?: string;
  timeoutMs?: number;
}

const CACHE_TTL_MS = 5 * 60_000;
const USABLE_STALE_MS = 10 * 60_000;
const MAX_WAIT_MS = 2_000;
const DEFAULT_DISPLAY_LIMIT = 8;
const SEARCH_FETCH_LIMIT = 50;
const DEFAULT_TIMEOUT_MS = 3000;

const cache = new Map<string, SwrEntry<MemoryActivityResult>>();
const store = (key: string): CacheStore<MemoryActivityResult> => ({
  read: async () => cache.get(key) ?? null,
  write: async (entry) => {
    cache.set(key, entry);
  },
});

class OfflineResult extends Error {
  constructor(readonly result: MemoryActivityResult) {
    super(result.readError ?? 'offline');
  }
}

export function agentLabel(agentGroupId: string): string {
  return `agent:${agentGroupId}`;
}

function deepLinkFor(apiBase: string, id: string): string {
  const base = apiBase.replace(/\/+$/, '');
  return `${base}/app/memories/${encodeURIComponent(id)}`;
}

function extractMemoryObjects(payload: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) {
    return payload.map((row) => {
      const r = row as Record<string, unknown>;
      const inner = r.memory;
      return (inner && typeof inner === 'object' ? inner : r) as Record<string, unknown>;
    });
  }
  if (payload && typeof payload === 'object') {
    const memories = (payload as { memories?: unknown }).memories;
    if (Array.isArray(memories)) return memories as Array<Record<string, unknown>>;
  }
  return [];
}

function toItem(apiBase: string, m: Record<string, unknown>): MemoryActivityItem | null {
  const id = typeof m.id === 'string' ? m.id : null;
  if (!id) return null;
  const title = typeof m.title === 'string' && m.title.trim() ? m.title.trim() : '(untitled memory)';
  const importance = typeof m.importance === 'number' ? m.importance : null;
  const createdAt = typeof m.created_at === 'string' && m.created_at ? m.created_at : null;
  const unitType = typeof m.unit_type === 'string' ? m.unit_type : null;
  return { id, title, importance, createdAt, unitType, deepLink: deepLinkFor(apiBase, id) };
}

function byCreatedAtDesc(a: MemoryActivityItem, b: MemoryActivityItem): number {
  const ta = a.createdAt ? Date.parse(a.createdAt) : NaN;
  const tb = b.createdAt ? Date.parse(b.createdAt) : NaN;
  const va = Number.isNaN(ta) ? -Infinity : ta;
  const vb = Number.isNaN(tb) ? -Infinity : tb;
  return vb - va;
}

export async function queryAgentMemoryActivity(
  agentGroupId: string,
  opts: QueryMemoryActivityOpts = {},
): Promise<MemoryActivityResult> {
  const limit = opts.limit && opts.limit > 0 ? opts.limit : DEFAULT_DISPLAY_LIMIT;
  const now = opts.nowMs ?? Date.now();
  const fetchImpl: FetchFn = opts.fetchImpl ?? ((url, init) => fetch(url, init));
  let apiBase: string;
  try {
    apiBase = opts.apiBase ?? nmemApiUrl();
  } catch (err) {
    return { agentGroupId, items: [], offline: true, readError: err instanceof Error ? err.message : String(err) };
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const cacheKey = `${apiBase}::${agentGroupId}::${limit}`;
  const offline = (readError: string): MemoryActivityResult => ({
    agentGroupId,
    items: [],
    offline: true,
    readError,
  });

  const read = async (): Promise<MemoryActivityResult> => {
    try {
      const res = await instrumentedFetch(`${apiBase.replace(/\/+$/, '')}/memories/search`, {
        source: 'nmem-memory-activity',
        timeoutMs,
        fetchImpl: (input, init) => fetchImpl(String(input), init),
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(opts.apiBase ? {} : nmemAuthHeaders()) },
        body: JSON.stringify({
          query: agentGroupId,
          filter_labels: [agentLabel(agentGroupId)],
          limit: SEARCH_FETCH_LIMIT,
        }),
      });
      if (!res.ok) throw new OfflineResult(offline(`memory-activity HTTP ${res.status}`));
      const payload = (await res.json()) as unknown;
      const items = extractMemoryObjects(payload)
        .map((m) => toItem(apiBase, m))
        .filter((x): x is MemoryActivityItem => x !== null)
        .sort(byCreatedAtDesc)
        .slice(0, limit);
      return { agentGroupId, items, offline: false, readError: null };
    } catch (err) {
      if (err instanceof OfflineResult) throw err;
      throw new OfflineResult(offline(err instanceof Error ? err.message : String(err)));
    }
  };

  try {
    const result = await swrCache({
      key: `nmem-memory-activity:${cacheKey}`,
      freshMs: CACHE_TTL_MS,
      usableStaleMs: USABLE_STALE_MS,
      maxWaitMs: MAX_WAIT_MS,
      keepOnErrorMs: CACHE_TTL_MS + USABLE_STALE_MS,
      read,
      store: store(cacheKey),
      now,
      label: 'nmem-memory-activity',
    });
    if (result.status === 'pending') return offline('memory-activity still loading');
    return result.value;
  } catch (err) {
    return err instanceof OfflineResult ? err.result : offline(err instanceof Error ? err.message : String(err));
  }
}

export function _clearMemoryActivityCacheForTests(): void {
  cache.clear();
}

const MEMORY_ACTIVITY_PATH = '/api/runtime-board/memory-activity';

export const memoryActivityBoardRoute: BoardRoute = {
  name: 'memory activity',
  pathPrefix: MEMORY_ACTIVITY_PATH,
  endpoints: [
    {
      method: 'GET',
      path: '/api/runtime-board/memory-activity',
      access: 'read',
      purpose: 'Recent memory reads and writes of one agent group.',
      request: 'group (required), limit',
      response: 'MemoryActivityResult (extensions/nmem/memory-activity.ts)',
    },
  ],
  matches: (method, pathname) => method === 'GET' && pathname === MEMORY_ACTIVITY_PATH,
  async handle(_method, pathname, req, res) {
    try {
      const sp = new URL(req.url ?? pathname, 'http://board').searchParams;
      const group = sp.get('group');
      if (!group) {
        sendBoardJson(res, 400, { error: 'group query param required' });
        return true;
      }
      const limitRaw = Number.parseInt(sp.get('limit') ?? '', 10);
      const limit = Number.isFinite(limitRaw) ? limitRaw : undefined;
      sendBoardJson(res, 200, await queryAgentMemoryActivity(group, { limit }));
    } catch (err) {
      sendBoardJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  },
};
