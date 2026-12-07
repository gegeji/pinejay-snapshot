import { instrumentedFetchBody } from '../../shared/util/instrumented-fetch.js';
import { swrCache } from '../../shared/util/swr-cache.js';
import { productFailure, type ProductFailure } from '../../shared/i18n/product-errors.js';
import { createHash } from 'node:crypto';

import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import type * as Wire from '../../shared/contracts/shared/nmem-wire.js';
import { NmemEndpointNotConfiguredError, nmemConfiguredEndpoint } from '../nmem/container-config.js';

const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_LIMIT = 100;
const THREAD_MESSAGE_LIMIT = 20;
const THREAD_MESSAGE_CHARS = 400;

const STATUS_FRESH_MS = 60_000;
const SPACES_FRESH_MS = 60_000;
const LIST_FRESH_MS = 30_000;
const USABLE_STALE_MS = 10 * 60_000;

export type {
  NmemEvolvesEdgeView,
  NmemEvolvesView,
  NmemMemoryView,
  NmemThreadMessageView,
  NmemThreadView,
  NmemWebPage,
  NmemWebServiceState,
} from '../../shared/contracts/shared/nmem-wire.js';
export type NmemWebResponse<T> = Wire.NmemWebResponse<T, ProductFailure>;
type NmemEvolvesEdgeView = Wire.NmemEvolvesEdgeView;
type NmemEvolvesView = Wire.NmemEvolvesView;
type NmemMemoryView = Wire.NmemMemoryView;
type NmemThreadMessageView = Wire.NmemThreadMessageView;
type NmemThreadView = Wire.NmemThreadView;

export interface NmemClientOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  settings?: HostExtensionSettings;
}

export interface NmemListQuery {
  limit?: number;
  cursor?: string | null;
  state?: string | null;
  importanceMin?: number | null;
  spaceId?: string | null;
  unitType?: string | null;
}

export interface NmemSearchQuery {
  query: string;
  limit?: number;
  mode?: 'fast' | 'deep' | null;
  spaceId?: string | null;
  unitType?: string | null;
  filterLabels?: string[];
}

interface UpstreamResult {
  body: unknown;
  checkedAt: string;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clampLimit(value: number | undefined, fallback = 50): number {
  return Number.isInteger(value) ? Math.min(Math.max(value!, 1), MAX_LIMIT) : fallback;
}

function sanitizeError(error: unknown): NonNullable<NmemWebResponse<unknown>['error']> {
  if (error instanceof NmemHttpError) {
    return {
      code: `nmem_http_${error.status}`,
      failure:
        error.status === 401 || error.status === 403
          ? productFailure('nmem_authentication', {})
          : productFailure('nmem_http', { status: error.status }),
      message:
        error.status === 401 || error.status === 403 ? 'nMem authentication failed' : `nMem returned ${error.status}`,
      retryable: error.status === 429 || error.status >= 500,
    };
  }
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return {
      failure: productFailure('nmem_timeout', {}),
      code: 'nmem_timeout',
      message: 'nMem request timed out',
      retryable: true,
    };
  }
  if (error instanceof NmemPayloadError)
    return {
      code: 'nmem_unavailable',
      message: 'nMem is unavailable',
      retryable: true,
      failure: productFailure(error.kind, {}),
    };
  return {
    failure: productFailure('nmem_unavailable', {}),
    code: 'nmem_unavailable',
    message: 'nMem is unavailable',
    retryable: true,
  };
}

class NmemPayloadError extends Error {
  constructor(
    readonly kind: 'nmem_invalid_json' | 'nmem_malformed_memory',
    text: string,
    options?: ErrorOptions,
  ) {
    super(text, options);
  }
}

class NmemOfflineRead<T> extends Error {
  constructor(readonly response: NmemWebResponse<T>) {
    super('nMem read failed');
  }
}

class NmemHttpError extends Error {
  constructor(readonly status: number) {
    super(`nMem HTTP ${status}`);
  }
}

function filterSignature(query: Omit<NmemListQuery, 'cursor'>): string {
  return createHash('sha256').update(JSON.stringify(query)).digest('hex').slice(0, 16);
}

function cursorFor(offset: number, signature: string): string {
  return Buffer.from(JSON.stringify({ offset, signature }), 'utf8').toString('base64url');
}

function offsetFromCursor(cursor: string | null | undefined, signature: string): number {
  if (!cursor) return 0;
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (decoded.signature !== signature || !Number.isInteger(decoded.offset) || Number(decoded.offset) < 0) return 0;
    return Number(decoded.offset);
  } catch {
    return 0;
  }
}

export function normalizeNmemMemory(value: unknown, stateHint?: string): NmemMemoryView | null {
  const raw = record(value);
  const id = asString(raw.id);
  if (!id) return null;
  const metadata = record(raw.metadata);
  const lifecycle = record(raw.lifecycle);
  const labels = Array.isArray(raw.labels)
    ? raw.labels.map((label) => (typeof label === 'string' ? label : asString(record(label).name))).filter(Boolean)
    : Array.isArray(raw.label_ids)
      ? raw.label_ids.filter((label): label is string => typeof label === 'string')
      : [];
  return {
    id,
    title: asString(raw.title) ?? '',
    content: asString(raw.content) ?? '',
    source: asString(raw.source),
    state:
      asString(raw.state) ?? asString(lifecycle.state) ?? asString(metadata.lifecycle_state) ?? stateHint ?? 'active',
    importance: asNumber(raw.importance),
    confidence: asNumber(raw.confidence),
    labels: labels as string[],
    unitType: asString(raw.unit_type),
    spaceId: asString(raw.space_id),
    sourceThread: Object.keys(record(raw.source_thread)).length > 0 ? record(raw.source_thread) : null,
    createdAt: asString(raw.created_at) ?? asString(metadata.created_at),
    updatedAt: asString(raw.updated_at) ?? asString(metadata.updated_at),
    eventTime: asString(raw.time) ?? asString(metadata.event_time) ?? asString(metadata.event_date),
    metadata,
  };
}

export function normalizeNmemEvolves(value: unknown, memoryId: string): NmemEvolvesView {
  const root = record(value);
  const rows = Array.isArray(root.edges) ? root.edges : [];
  const edges = rows
    .map((entry): NmemEvolvesEdgeView | null => {
      const raw = record(entry);
      const olderId = asString(raw.older_id);
      const newerId = asString(raw.newer_id);
      const direction = olderId === memoryId ? 'downstream' : newerId === memoryId ? 'upstream' : null;
      if (!direction) return null;
      const counterpartId = direction === 'downstream' ? newerId : olderId;
      if (!counterpartId) return null;
      const prefix = direction === 'downstream' ? 'newer' : 'older';
      return {
        direction,
        relation: asString(raw.content_relation) ?? 'unknown',
        counterpartId,
        counterpartTitle: asString(raw[`${prefix}_title`]) ?? '',
        counterpartExcerpt: asString(raw[`${prefix}_content`]) ?? '',
        confidence: asNumber(raw.confidence),
        detectedBy: asString(raw.detected_by),
        reviewed: raw.reviewed === true,
        reason: asString(raw.reason),
        createdAt: asString(raw.created_at),
      };
    })
    .filter(Boolean) as NmemEvolvesEdgeView[];
  const total = asNumber(root.total);
  const limit = asNumber(root.limit);
  return {
    edges,
    total,
    truncated: total != null && limit != null ? total > limit : false,
  };
}

export function normalizeNmemThread(value: unknown, id: string, messageLimit = THREAD_MESSAGE_LIMIT): NmemThreadView {
  const root = record(value);
  const thread = record(root.thread);
  const rows = Array.isArray(root.messages) ? root.messages : [];
  const messages = rows
    .slice(0, messageLimit)
    .map((entry): NmemThreadMessageView | null => {
      const raw = record(entry);
      const messageId = asString(raw.id);
      if (!messageId) return null;
      const content = asString(raw.content) ?? '';
      const excerpted = content.length > THREAD_MESSAGE_CHARS;
      return {
        id: messageId,
        role: asString(raw.role) ?? 'unknown',
        content: excerpted ? `${content.slice(0, THREAD_MESSAGE_CHARS)}…` : content,
        excerpted,
        timestamp: asString(raw.timestamp) ?? asString(raw.created_at),
        orderIndex: asNumber(raw.order_index),
      };
    })
    .filter(Boolean) as NmemThreadMessageView[];
  const totalMessages = asNumber(root.total_messages) ?? asNumber(thread.message_count);
  return {
    id: asString(thread.thread_id) ?? asString(thread.id) ?? id,
    title: asString(thread.title) ?? '',
    summary: asString(thread.summary),
    source: asString(thread.source),
    spaceId: asString(thread.space_id),
    project: asString(thread.project),
    workspace: asString(thread.workspace),
    createdAt: asString(thread.created_at),
    updatedAt: asString(thread.updated_at),
    messages,
    totalMessages,
    truncated: totalMessages != null ? totalMessages > messages.length : rows.length > messages.length,
  };
}

function configuredEndpoint(settings: HostExtensionSettings | undefined): { url: string; apiKey: string | undefined } {
  if (!settings) throw new Error('NmemWebClient needs the extension settings or an explicit baseUrl');
  const endpoint = nmemConfiguredEndpoint(settings);
  if (!endpoint) throw new NmemEndpointNotConfiguredError();
  return endpoint;
}

export class NmemWebClient {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;
  private readonly cacheScope: string;

  constructor(options: NmemClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    const endpoint = options.baseUrl ? null : configuredEndpoint(options.settings);
    this.baseUrl = options.baseUrl ?? endpoint!.url;
    this.apiKey = options.apiKey ?? endpoint?.apiKey ?? options.settings?.get('NMEM_API_KEY', { source: 'process' });
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.cacheScope = createHash('sha256')
      .update(`${this.baseUrl}\0${this.apiKey ?? ''}`)
      .digest('hex')
      .slice(0, 16);
  }

  private async cached<T>(
    name: string,
    freshMs: number,
    read: () => Promise<NmemWebResponse<T>>,
  ): Promise<NmemWebResponse<T>> {
    try {
      const result = await swrCache<NmemWebResponse<T>>({
        key: `nmem-web:${this.cacheScope}:${name}`,
        freshMs,
        usableStaleMs: USABLE_STALE_MS,
        maxWaitMs: this.timeoutMs,
        keepOnErrorMs: freshMs + USABLE_STALE_MS,
        label: 'nmem-web',
        read: async () => {
          const response = await read();
          if (!response.ok) throw new NmemOfflineRead(response);
          return response;
        },
      });
      if (result.status === 'pending') {
        return this.offline(Object.assign(new Error('nMem read is still running'), { name: 'TimeoutError' }));
      }
      return result.value;
    } catch (error) {
      return error instanceof NmemOfflineRead ? (error.response as NmemWebResponse<T>) : this.offline(error);
    }
  }

  private async request(pathname: string, init: RequestInit = {}): Promise<UpstreamResult> {
    const headers = new Headers(init.headers);
    headers.set('Accept', 'application/json');
    if (init.body) headers.set('Content-Type', 'application/json');
    if (this.apiKey) {
      headers.set('Authorization', `Bearer ${this.apiKey}`);
      headers.set('X-NMEM-API-Key', this.apiKey);
    }
    const { response, body } = await instrumentedFetchBody(
      new URL(pathname, this.baseUrl.endsWith('/') ? this.baseUrl : `${this.baseUrl}/`),
      {
        ...init,
        headers,
        source: 'nmem-web',
        timeoutMs: this.timeoutMs,
        fetchImpl: this.fetchImpl,
      },
      async (res): Promise<unknown> => {
        const text = await res.text();
        try {
          return text === '' ? {} : JSON.parse(text);
        } catch (error) {
          throw new NmemPayloadError('nmem_invalid_json', 'nMem returned invalid JSON', { cause: error });
        }
      },
    );
    if (!response.ok) throw new NmemHttpError(response.status);
    return { body, checkedAt: new Date().toISOString() };
  }

  private offline<T>(error: unknown): NmemWebResponse<T> {
    return {
      ok: false,
      service: { online: false, degraded: true, checkedAt: new Date().toISOString() },
      error: sanitizeError(error),
    };
  }

  status(): Promise<NmemWebResponse<Record<string, unknown>>> {
    return this.cached('status', STATUS_FRESH_MS, () => this.readStatus());
  }

  private async readStatus(): Promise<NmemWebResponse<Record<string, unknown>>> {
    try {
      const result = await this.request('/health');
      return {
        ok: true,
        data: record(result.body),
        service: { online: true, degraded: false, checkedAt: result.checkedAt },
      };
    } catch (error) {
      return this.offline(error);
    }
  }

  spaces(): Promise<NmemWebResponse<Record<string, unknown>>> {
    return this.cached('spaces', SPACES_FRESH_MS, () => this.readSpaces());
  }

  private async readSpaces(): Promise<NmemWebResponse<Record<string, unknown>>> {
    try {
      const result = await this.request('/spaces');
      return {
        ok: true,
        data: record(result.body),
        service: { online: true, degraded: false, checkedAt: result.checkedAt },
      };
    } catch (error) {
      return this.offline(error);
    }
  }

  listMemories(query: NmemListQuery = {}): Promise<NmemWebResponse<NmemMemoryView[]>> {
    const limit = clampLimit(query.limit);
    const { cursor: _cursor, ...filters } = query;
    const signature = filterSignature({ ...filters, limit });
    const offset = offsetFromCursor(query.cursor, signature);
    return this.cached(`list:${signature}:${offset}`, LIST_FRESH_MS, () =>
      this.readMemories(query, limit, signature, offset),
    );
  }

  private async readMemories(
    query: NmemListQuery,
    limit: number,
    signature: string,
    offset: number,
  ): Promise<NmemWebResponse<NmemMemoryView[]>> {
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (query.state) params.set('state', query.state);
    if (query.importanceMin != null) params.set('importance_min', String(query.importanceMin));
    if (query.spaceId) params.set('space_id', query.spaceId);
    if (query.unitType) params.set('unit_type', query.unitType);
    try {
      const result = await this.request(`/memories?${params}`);
      const root = record(result.body);
      const memories = (Array.isArray(root.memories) ? root.memories : [])
        .map((memory) => normalizeNmemMemory(memory, query.state ?? 'active'))
        .filter(Boolean) as NmemMemoryView[];
      const pagination = record(root.pagination);
      const total = asNumber(pagination.total);
      const hasMore =
        typeof pagination.has_more === 'boolean'
          ? pagination.has_more
          : total != null
            ? offset + memories.length < total
            : memories.length === limit;
      return {
        ok: true,
        data: memories,
        page: { nextCursor: hasMore ? cursorFor(offset + memories.length, signature) : null, total, hasMore },
        service: { online: true, degraded: false, checkedAt: result.checkedAt },
      };
    } catch (error) {
      return this.offline(error);
    }
  }

  async searchMemories(query: NmemSearchQuery): Promise<NmemWebResponse<NmemMemoryView[]>> {
    const normalizedQuery = query.query.trim();
    if (!normalizedQuery) {
      return {
        ok: false,
        service: { online: true, degraded: false, checkedAt: new Date().toISOString() },
        error: {
          failure: productFailure('nmem_query_required', {}),
          code: 'invalid_query',
          message: 'query is required',
          retryable: false,
        },
      };
    }
    const limit = clampLimit(query.limit, 20);
    const body = {
      query: normalizedQuery,
      limit,
      include_entities: false,
      mode: query.mode ?? 'deep',
      space_id: query.spaceId ?? undefined,
      unit_type: query.unitType ?? undefined,
      filter_labels: query.filterLabels?.slice(0, 20),
    };
    try {
      const result = await this.request('/memories/search', { method: 'POST', body: JSON.stringify(body) });
      const rows = Array.isArray(result.body) ? result.body : [];
      const memories = rows
        .map((entry) => {
          const row = record(entry);
          const memory = normalizeNmemMemory(row.memory, 'active');
          if (!memory) return null;
          memory.similarityScore = asNumber(row.similarity_score);
          memory.relevanceReason = asString(row.relevance_reason);
          return memory;
        })
        .filter(Boolean) as NmemMemoryView[];
      return {
        ok: true,
        data: memories,
        page: { nextCursor: null, total: null, hasMore: false, truncated: memories.length === limit },
        service: { online: true, degraded: false, checkedAt: result.checkedAt },
      };
    } catch (error) {
      return this.offline(error);
    }
  }

  async memory(
    id: string,
    spaceId?: string | null,
    stateHint?: string | null,
  ): Promise<NmemWebResponse<NmemMemoryView>> {
    const params = new URLSearchParams();
    if (spaceId) params.set('space_id', spaceId);
    try {
      const result = await this.request(`/memories/${encodeURIComponent(id)}${params.size ? `?${params}` : ''}`);
      const memory = normalizeNmemMemory(result.body, stateHint ?? undefined);
      if (!memory) throw new NmemPayloadError('nmem_malformed_memory', 'nMem returned malformed memory');
      return { ok: true, data: memory, service: { online: true, degraded: false, checkedAt: result.checkedAt } };
    } catch (error) {
      return this.offline(error);
    }
  }

  async evolves(id: string): Promise<NmemWebResponse<NmemEvolvesView>> {
    try {
      const result = await this.request(`/agent/evolves?memory_id=${encodeURIComponent(id)}&limit=100`);
      return {
        ok: true,
        data: normalizeNmemEvolves(result.body, id),
        service: { online: true, degraded: false, checkedAt: result.checkedAt },
      };
    } catch (error) {
      return this.offline(error);
    }
  }

  async thread(id: string, limit = THREAD_MESSAGE_LIMIT): Promise<NmemWebResponse<NmemThreadView>> {
    const messageLimit = clampLimit(limit, THREAD_MESSAGE_LIMIT);
    try {
      const result = await this.request(`/threads/${encodeURIComponent(id)}?limit=${messageLimit}&offset=0`);
      return {
        ok: true,
        data: normalizeNmemThread(result.body, id, messageLimit),
        service: { online: true, degraded: false, checkedAt: result.checkedAt },
      };
    } catch (error) {
      return this.offline(error);
    }
  }
}
