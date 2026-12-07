import { beforeEach, describe, expect, it, vi } from 'vitest';

import { _clearMemoryActivityCacheForTests, agentLabel, queryAgentMemoryActivity } from './memory-activity.js';

const API = 'http://nmem.test:14242';

function okResponse(payload: unknown): Response {
  return { ok: true, status: 200, json: async () => payload } as unknown as Response;
}

function memory(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    title: `mem ${id}`,
    importance: 0.5,
    created_at: '2026-07-01T00:00:00+00:00',
    unit_type: 'fact',
    ...over,
  };
}

describe('queryAgentMemoryActivity', () => {
  beforeEach(() => _clearMemoryActivityCacheForTests());

  it('POSTs a label-filtered memory search to NMEM (fallback path — no label feed exists)', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => okResponse([{ memory: memory('a') }]));
    await queryAgentMemoryActivity('feed_intel', { fetchImpl, apiBase: API });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const url = fetchImpl.mock.calls[0][0];
    const init = fetchImpl.mock.calls[0][1]!;
    expect(url).toBe(`${API}/memories/search`);
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body as string) as {
      query: string;
      filter_labels: string[];
      limit: number;
    };
    expect(body.filter_labels).toEqual([agentLabel('feed_intel')]);
    expect(body.filter_labels).toEqual(['agent:feed_intel']);
    expect(body.query).toBe('feed_intel');
    expect(body.limit).toBeGreaterThanOrEqual(8);
  });

  it('maps REST `[{memory}]` rows to items with a NMEM web-UI deep link', async () => {
    const fetchImpl = vi.fn(async () => okResponse([{ memory: memory('abc', { importance: 0.78 }) }]));
    const res = await queryAgentMemoryActivity('main', { fetchImpl, apiBase: API });

    expect(res.offline).toBe(false);
    expect(res.items).toHaveLength(1);
    const item = res.items[0];
    expect(item.id).toBe('abc');
    expect(item.title).toBe('mem abc');
    expect(item.importance).toBe(0.78);
    expect(item.createdAt).toBe('2026-07-01T00:00:00+00:00');
    expect(item.unitType).toBe('fact');
    expect(item.deepLink).toBe(`${API}/app/memories/abc`);
  });

  it('also accepts the CLI-shaped `{memories:[...]}` payload', async () => {
    const fetchImpl = vi.fn(async () => okResponse({ memories: [memory('x'), memory('y')] }));
    const res = await queryAgentMemoryActivity('main', { fetchImpl, apiBase: API });
    expect(res.items.map((i) => i.id).sort()).toEqual(['x', 'y']);
  });

  it('sorts by created_at desc and slices to the display limit', async () => {
    const rows = [
      { memory: memory('old', { created_at: '2026-01-01T00:00:00+00:00' }) },
      { memory: memory('new', { created_at: '2026-07-02T00:00:00+00:00' }) },
      { memory: memory('mid', { created_at: '2026-04-01T00:00:00+00:00' }) },
    ];
    const fetchImpl = vi.fn(async () => okResponse(rows));
    const res = await queryAgentMemoryActivity('main', { fetchImpl, apiBase: API, limit: 2 });
    expect(res.items.map((i) => i.id)).toEqual(['new', 'mid']);
  });

  it('drops rows without an id and gives a fallback title', async () => {
    const fetchImpl = vi.fn(async () =>
      okResponse([{ memory: { id: null, title: 'ghost' } }, { memory: { id: 'k', title: '   ' } }]),
    );
    const res = await queryAgentMemoryActivity('main', { fetchImpl, apiBase: API });
    expect(res.items).toHaveLength(1);
    expect(res.items[0]).toMatchObject({ id: 'k', title: '(untitled memory)' });
  });

  it('degrades to offline (never throws) on a non-2xx response', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) }) as unknown as Response);
    const res = await queryAgentMemoryActivity('main', { fetchImpl, apiBase: API });
    expect(res.offline).toBe(true);
    expect(res.items).toEqual([]);
    expect(res.readError).toContain('503');
  });

  it('degrades to offline (never throws) when the fetch rejects', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const res = await queryAgentMemoryActivity('main', { fetchImpl, apiBase: API });
    expect(res.offline).toBe(true);
    expect(res.readError).toContain('ECONNREFUSED');
  });

  it('caches successful results per (group, limit) within the 5-min TTL', async () => {
    const fetchImpl = vi.fn(async () => okResponse([{ memory: memory('a') }]));
    await queryAgentMemoryActivity('main', { fetchImpl, apiBase: API, nowMs: 1000 });
    await queryAgentMemoryActivity('main', { fetchImpl, apiBase: API, nowMs: 1000 + 60_000 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await queryAgentMemoryActivity('main', { fetchImpl, apiBase: API, nowMs: 1000 + 6 * 60_000 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('answers a copy past the TTL at once and renews it behind the read', async () => {
    let title = 'first';
    const fetchImpl = vi.fn(async () => okResponse([{ memory: memory('a', { title }) }]));
    await queryAgentMemoryActivity('main', { fetchImpl, apiBase: API, nowMs: 1000 });
    title = 'second';
    const late = await queryAgentMemoryActivity('main', { fetchImpl, apiBase: API, nowMs: 1000 + 6 * 60_000 });
    expect(late.items[0].title).toBe('first');
    await new Promise((resolve) => setTimeout(resolve, 0));
    const next = await queryAgentMemoryActivity('main', { fetchImpl, apiBase: API, nowMs: 1000 + 6 * 60_000 + 10 });
    expect(next.items[0].title).toBe('second');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('keeps the copy when the renewal fails, but not past the usable window', async () => {
    const healthy = vi.fn(async () => okResponse([{ memory: memory('a') }]));
    await queryAgentMemoryActivity('main', { fetchImpl: healthy, apiBase: API, nowMs: 1000 });
    const down = vi.fn(async () => {
      throw new Error('down');
    });
    const kept = await queryAgentMemoryActivity('main', { fetchImpl: down, apiBase: API, nowMs: 1000 + 6 * 60_000 });
    expect(kept.offline).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const gone = await queryAgentMemoryActivity('main', { fetchImpl: down, apiBase: API, nowMs: 1000 + 20 * 60_000 });
    expect(gone.offline).toBe(true);
  });

  it('never gives one group, row count or server the result of another', async () => {
    const serving = (id: string) => vi.fn(async () => okResponse([{ memory: memory(id) }]));
    const a = await queryAgentMemoryActivity('group_a', { fetchImpl: serving('a'), apiBase: API, nowMs: 1000 });
    const b = await queryAgentMemoryActivity('group_b', { fetchImpl: serving('b'), apiBase: API, nowMs: 1000 });
    const limited = await queryAgentMemoryActivity('group_a', {
      fetchImpl: serving('c'),
      apiBase: API,
      limit: 3,
      nowMs: 1000,
    });
    const other = await queryAgentMemoryActivity('group_a', {
      fetchImpl: serving('d'),
      apiBase: 'http://other.test:14242',
      nowMs: 1000,
    });
    expect([a, b, limited, other].map((r) => r.items[0].id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('does NOT cache offline results (so the surface recovers when NMEM returns)', async () => {
    const failing = vi.fn(async () => {
      throw new Error('down');
    });
    const first = await queryAgentMemoryActivity('main', { fetchImpl: failing, apiBase: API, nowMs: 1000 });
    expect(first.offline).toBe(true);

    const healthy = vi.fn(async () => okResponse([{ memory: memory('a') }]));
    const second = await queryAgentMemoryActivity('main', { fetchImpl: healthy, apiBase: API, nowMs: 1500 });
    expect(second.offline).toBe(false);
    expect(healthy).toHaveBeenCalledTimes(1);
  });
});
