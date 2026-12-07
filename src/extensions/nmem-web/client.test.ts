import { productFailure } from '../../shared/i18n/product-errors.js';
import { describe, expect, it, vi } from 'vitest';

import { closeDb, getDb } from '../../shared/db/connection.js';
import { resetUpstreamHealth } from '../../shared/runtime-board/upstream-health.js';
import { NmemWebClient } from './client.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('NmemWebClient', () => {
  it('normalizes list data, sends auth only from Host, and binds cursors to filters', async () => {
    const fetchImpl = vi.fn(async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer secret');
      return json({
        memories: [
          {
            id: 'mem-1',
            title: '旧假设',
            content: 'typed-K',
            importance: 0.8,
            unit_type: 'fact',
            space_id: 'research',
          },
        ],
        pagination: { total: 2, has_more: true },
      });
    });
    const client = new NmemWebClient({
      baseUrl: 'http://nmem.test',
      apiKey: 'secret',
      fetchImpl: fetchImpl as typeof fetch,
    });
    const first = await client.listMemories({ limit: 1, state: 'deprecated' });
    expect(first.data?.[0]).toMatchObject({ id: 'mem-1', state: 'deprecated', unitType: 'fact', spaceId: 'research' });
    expect(first.page?.nextCursor).toBeTruthy();
    await client.listMemories({ limit: 1, state: 'active', cursor: first.page?.nextCursor });
    expect(new URL(String(fetchImpl.mock.calls[1][0])).searchParams.get('offset')).toBe('0');
  });

  describe('read cache', () => {
    const memories = (id: string) => ({ memories: [{ id, title: id, content: id }], pagination: { total: 1 } });
    const client = (fetchImpl: typeof fetch, over: { baseUrl?: string; apiKey?: string } = {}) =>
      new NmemWebClient({ baseUrl: 'http://nmem.test', apiKey: 'k1', fetchImpl, ...over });

    it('serves status, spaces and lists from the copy while it is fresh, across clients', async () => {
      const fetchImpl = vi.fn(async () => json({ ok: true, ...memories('m') })) as unknown as typeof fetch;
      for (let round = 0; round < 3; round++) {
        const c = client(fetchImpl);
        await c.status();
        await c.spaces();
        await c.listMemories({ limit: 5 });
      }
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    });

    it('keeps results of different spaces, filters, pages, servers and keys apart', async () => {
      const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(String(input));
        const tag = [
          url.host,
          url.searchParams.get('space_id'),
          url.searchParams.get('state'),
          url.searchParams.get('offset'),
          new Headers(init?.headers).get('Authorization'),
        ].join('|');
        return json({ memories: [{ id: tag, title: tag, content: '' }], pagination: { total: 99, has_more: true } });
      }) as unknown as typeof fetch;
      const first = await client(fetchImpl).listMemories({ limit: 1, spaceId: 'a' });
      const ids = [
        first.data![0].id,
        (await client(fetchImpl).listMemories({ limit: 1, spaceId: 'b' })).data![0].id,
        (await client(fetchImpl).listMemories({ limit: 1, spaceId: 'a', state: 'archived' })).data![0].id,
        (await client(fetchImpl).listMemories({ limit: 1, spaceId: 'a', cursor: first.page!.nextCursor })).data![0].id,
        (await client(fetchImpl, { baseUrl: 'http://other.test' }).listMemories({ limit: 1, spaceId: 'a' })).data![0]
          .id,
        (await client(fetchImpl, { apiKey: 'k2' }).listMemories({ limit: 1, spaceId: 'a' })).data![0].id,
      ];
      expect(new Set(ids).size).toBe(6);
      expect(fetchImpl).toHaveBeenCalledTimes(6);
    });

    it('answers an expired copy at once, renews it behind the read, and keeps it when the renewal fails', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        let answer: () => Response = () => json({ status: 'v1' });
        const fetchImpl = vi.fn(async () => answer()) as unknown as typeof fetch;
        expect((await client(fetchImpl).status()).data).toEqual({ status: 'v1' });
        vi.setSystemTime(Date.now() + 90_000);
        answer = () => json({ status: 'v2' });
        expect((await client(fetchImpl).status()).data).toEqual({ status: 'v1' });
        await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect((await client(fetchImpl).status()).data).toEqual({ status: 'v2' });

        vi.setSystemTime(Date.now() + 90_000);
        answer = () => json({}, 503);
        const kept = await client(fetchImpl).status();
        expect(kept).toMatchObject({ ok: true, data: { status: 'v2' } });
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not keep an offline answer', async () => {
      const down = vi.fn(async () => json({}, 503)) as unknown as typeof fetch;
      expect(await client(down).status()).toMatchObject({ ok: false });
      const up = vi.fn(async () => json({ status: 'up' })) as unknown as typeof fetch;
      expect(await client(up).status()).toMatchObject({ ok: true, data: { status: 'up' } });
    });

    it('waits past two seconds for a first read with no copy and returns the result', async () => {
      const slow = vi.fn(
        () => new Promise<Response>((resolve) => setTimeout(() => resolve(json({ status: 'late' })), 5_000)),
      ) as unknown as typeof fetch;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const waiting = client(slow, { apiKey: 'k-slow' }).status();
        await vi.advanceTimersByTimeAsync(2_500);
        let settled = false;
        void waiting.then(() => (settled = true));
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(await waiting).toMatchObject({ ok: true, data: { status: 'late' } });
      } finally {
        vi.useRealTimers();
      }
    });

    it('reports a timeout when a read with no copy outlasts the upstream timeout', async () => {
      const hang = vi.fn(
        (_input: Parameters<typeof fetch>[0], init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
          ),
      ) as unknown as typeof fetch;
      const waiting = new NmemWebClient({
        baseUrl: 'http://nmem.test',
        apiKey: 'k-hang',
        fetchImpl: hang,
        timeoutMs: 50,
      }).status();
      expect(await waiting).toMatchObject({ ok: false, error: { code: 'nmem_timeout' } });
    });

    it('counts a body that stalls or is not JSON as a source failure, and leaves an empty body alone', async () => {
      initMigratedTestDb();
      resetUpstreamHealth();
      const degraded = () =>
        (
          getDb()
            .prepare("SELECT detail_json FROM runtime_events WHERE kind = 'observability.upstream-degraded'")
            .all() as Array<{ detail_json: string }>
        ).map((row) => JSON.parse(row.detail_json) as { source: string; failureClass: string });
      try {
        const bad = vi.fn(async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch;
        for (let i = 0; i < 3; i++) {
          expect(await client(bad, { apiKey: `k-bad${i}` }).status()).toMatchObject({ ok: false });
        }
        expect(degraded()).toEqual([expect.objectContaining({ source: 'nmem-web', failureClass: 'parse' })]);

        resetUpstreamHealth();
        getDb().prepare('DELETE FROM runtime_events').run();
        const stalled = vi.fn(async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const body = new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
            },
          });
          return new Response(body, { status: 200 });
        }) as unknown as typeof fetch;
        for (let i = 0; i < 3; i++) {
          const result = await new NmemWebClient({
            baseUrl: 'http://nmem.test',
            apiKey: `k-stall${i}`,
            fetchImpl: stalled,
            timeoutMs: 30,
          }).status();
          expect(result).toMatchObject({ ok: false, error: { code: 'nmem_timeout' } });
        }
        expect(degraded()).toEqual([expect.objectContaining({ source: 'nmem-web', failureClass: 'timeout' })]);

        resetUpstreamHealth();
        getDb().prepare('DELETE FROM runtime_events').run();
        const empty = vi.fn(async () => new Response('', { status: 200 })) as unknown as typeof fetch;
        for (let i = 0; i < 4; i++) {
          expect(await client(empty, { apiKey: `k-empty${i}` }).status()).toMatchObject({ ok: true });
        }
        expect(degraded()).toEqual([]);
      } finally {
        closeDb();
      }
    });
  });

  it('marks capped semantic search as truncated instead of inventing pagination', async () => {
    const fetchImpl = vi.fn(async () =>
      json([
        {
          memory: { id: 'mem-1', title: 'Sigma', content: 'old' },
          similarity_score: 0.91,
          relevance_reason: 'typed-K',
        },
      ]),
    );
    const client = new NmemWebClient({ baseUrl: 'http://nmem.test', fetchImpl: fetchImpl as typeof fetch });
    const result = await client.searchMemories({ query: 'Sigma', limit: 1 });
    expect(result).toMatchObject({ ok: true, page: { nextCursor: null, hasMore: false, truncated: true } });
    expect(result.data?.[0]).toMatchObject({ similarityScore: 0.91, relevanceReason: 'typed-K' });
  });

  it('resolves EVOLVES edges against the viewed memory and carries relations verbatim', async () => {
    const client = new NmemWebClient({
      baseUrl: 'http://nmem.test',
      fetchImpl: vi.fn(async () =>
        json({
          count: 3,
          total: 5,
          limit: 3,
          edges: [
            {
              older_id: 'mem-old',
              older_title: '旧 typed-K 候选',
              older_content: 'typed-K overlay',
              newer_id: 'mem-1',
              content_relation: 'enriches',
              confidence: 0.8,
              detected_by: 'memory_created_direct_review',
              reviewed: false,
              created_at: '2026-07-15T10:49:43Z',
            },
            {
              older_id: 'mem-1',
              newer_id: 'mem-new',
              newer_title: '当前研究状态',
              newer_content: 'shell-kNN',
              content_relation: 'invalidates',
              reviewed: true,
            },
            { older_id: 'other-a', newer_id: 'other-b', content_relation: 'replaces' },
          ],
        }),
      ) as typeof fetch,
    });
    const result = await client.evolves('mem-1');
    expect(result.data?.edges).toEqual([
      {
        direction: 'upstream',
        relation: 'enriches',
        counterpartId: 'mem-old',
        counterpartTitle: '旧 typed-K 候选',
        counterpartExcerpt: 'typed-K overlay',
        confidence: 0.8,
        detectedBy: 'memory_created_direct_review',
        reviewed: false,
        reason: null,
        createdAt: '2026-07-15T10:49:43Z',
      },
      {
        direction: 'downstream',
        relation: 'invalidates',
        counterpartId: 'mem-new',
        counterpartTitle: '当前研究状态',
        counterpartExcerpt: 'shell-kNN',
        confidence: null,
        detectedBy: null,
        reviewed: true,
        reason: null,
        createdAt: null,
      },
    ]);
    expect(result.data?.truncated).toBe(true);
  });

  it('caps source-thread backlinks and drops upstream bulk the page never renders', async () => {
    const fetchImpl = vi.fn(async (_input: Parameters<typeof fetch>[0]) =>
      json({
        thread: { thread_id: 'codex-1', title: '治理频道实现', summary: '摘要', source: 'codex', space_id: 'default' },
        messages: Array.from({ length: 50 }, (_, index) => ({
          id: `msg-${index}`,
          role: 'assistant',
          content: 'x'.repeat(600),
          order_index: index,
          timestamp: '2026-07-15T09:33:45Z',
        })),
        related_memories: [{ id: 'mem-1', embedding: [0.1], semantic_field: 'leaky duplicate of content' }],
        entities: ['Working Memory'],
        total_messages: 50,
      }),
    );
    const client = new NmemWebClient({ baseUrl: 'http://nmem.test', fetchImpl: fetchImpl as typeof fetch });
    const result = await client.thread('codex-1');

    expect(new URL(String(fetchImpl.mock.calls[0][0])).searchParams.get('limit')).toBe('20');
    expect(result.data?.messages).toHaveLength(20);
    expect(result.data).toMatchObject({ id: 'codex-1', totalMessages: 50, truncated: true });
    expect(result.data?.messages[0]).toMatchObject({ role: 'assistant', excerpted: true, orderIndex: 0 });
    expect(result.data?.messages[0].content).toHaveLength(401);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('leaky duplicate of content');
    expect(serialized).not.toContain('embedding');
    expect(serialized.length).toBeLessThan(20_000);
  });

  it('discloses thread truncation even when upstream omits a message total', async () => {
    const client = new NmemWebClient({
      baseUrl: 'http://nmem.test',
      fetchImpl: vi.fn(async () =>
        json({
          thread: { id: 'codex-2' },
          messages: Array.from({ length: 25 }, (_, index) => ({ id: `msg-${index}`, content: 'ok' })),
        }),
      ) as typeof fetch,
    });
    const result = await client.thread('codex-2');
    expect(result.data).toMatchObject({ totalMessages: null, truncated: true });
    expect(result.data?.messages).toHaveLength(20);
  });

  it('returns a sanitized offline envelope without leaking upstream body', async () => {
    const client = new NmemWebClient({
      baseUrl: 'http://nmem.test',
      fetchImpl: vi.fn(async () => json({ detail: 'secret upstream error' }, 500)) as typeof fetch,
    });
    const result = await client.listMemories();
    expect(result).toMatchObject({
      ok: false,
      service: { online: false },
      error: { code: 'nmem_http_500', retryable: true },
    });
    expect(JSON.stringify(result)).not.toContain('secret upstream error');
  });
});

describe('nMem structured product failures', () => {
  it.each([401, 403, 404, 429, 500])(
    'retains HTTP machine classification and presents status %i as typed facts',
    async (status) => {
      const client = new NmemWebClient({
        baseUrl: 'http://nmem.test',
        fetchImpl: vi.fn(async () => json({ error: 'private upstream text' }, status)) as typeof fetch,
      });
      const result = await client.listMemories();
      expect(result.error?.code).toBe('nmem_http_' + status);
      expect(result.error?.retryable).toBe(status === 429 || status >= 500);
      expect(result.error?.failure).toEqual(
        status === 401 || status === 403
          ? productFailure('nmem_authentication', {})
          : productFailure('nmem_http', { status }),
      );
      expect(JSON.stringify(result)).not.toContain('private upstream text');
    },
  );
  it('distinguishes invalid JSON, malformed memory, timeout and empty search without changing legacy codes', async () => {
    const invalid = new NmemWebClient({
      baseUrl: 'http://nmem.test',
      fetchImpl: vi.fn(async () => new Response('{')) as typeof fetch,
    });
    expect((await invalid.listMemories()).error).toMatchObject({
      code: 'nmem_unavailable',
      message: 'nMem is unavailable',
      failure: productFailure('nmem_invalid_json', {}),
    });
    const malformed = new NmemWebClient({
      baseUrl: 'http://nmem.test',
      fetchImpl: vi.fn(async () => json({ title: 'missing id' })) as typeof fetch,
    });
    expect((await malformed.memory('mem-1')).error).toMatchObject({
      code: 'nmem_unavailable',
      failure: productFailure('nmem_malformed_memory', {}),
    });
    const aborted = new NmemWebClient({
      baseUrl: 'http://nmem.test',
      fetchImpl: vi.fn(async () => {
        throw new DOMException('raw abort', 'AbortError');
      }) as typeof fetch,
    });
    expect((await aborted.spaces()).error).toMatchObject({
      code: 'nmem_timeout',
      retryable: true,
      failure: productFailure('nmem_timeout', {}),
    });
    expect((await aborted.searchMemories({ query: '  ' })).error).toMatchObject({
      code: 'invalid_query',
      retryable: false,
      failure: productFailure('nmem_query_required', {}),
    });
  });
  it('does not write localized fallback titles into memory or relationship data', async () => {
    const client = new NmemWebClient({
      baseUrl: 'http://nmem.test',
      fetchImpl: vi.fn(async () => json({ id: 'raw-id' })) as typeof fetch,
    });
    expect((await client.memory('raw-id')).data?.title).toBe('');
  });
});
