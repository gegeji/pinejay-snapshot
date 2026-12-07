import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, getDb } from '../db/connection.js';
import { resetPerfMetrics, summarizePerf } from '../runtime-board/perf-metrics.js';
import { resetUpstreamHealth } from '../runtime-board/upstream-health.js';
import { instrumentedFetch, instrumentedFetchJson, scrubUrls, UpstreamSkippedError } from './instrumented-fetch.js';
import { initMigratedTestDb } from '../db/__tests__/migrated-test-db.js';

const SECRET_URL = 'https://api.example.test/bot123456:SECRET-TOKEN/getUpdates?key=QUERY-SECRET';

beforeEach(() => {
  initMigratedTestDb();
  resetPerfMetrics();
  resetUpstreamHealth();
});
afterEach(() => closeDb());

const ok =
  (body: unknown = {}, status = 200) =>
  async () =>
    new Response(JSON.stringify(body), { status });
const events = () =>
  (
    getDb()
      .prepare(
        "SELECT kind, severity, summary, detail_json FROM runtime_events WHERE kind LIKE 'observability.upstream-%' ORDER BY rowid",
      )
      .all() as Array<{ kind: string; severity: string; summary: string; detail_json: string }>
  ).map((e) => ({ kind: e.kind, severity: e.severity, summary: e.summary, detail: JSON.parse(e.detail_json) }));

async function callFailing(source: string, fetchImpl: typeof fetch, times: number, url = SECRET_URL) {
  for (let i = 0; i < times; i++) {
    await instrumentedFetch(url, { source, timeoutMs: 1_000, fetchImpl, circuitBreaker: false }).catch(() => undefined);
  }
}

describe('instrumentedFetch', () => {
  it('counts a call under its source with status class and duration', async () => {
    const response = await instrumentedFetch(SECRET_URL, {
      source: 'demo',
      timeoutMs: 1_000,
      fetchImpl: ok() as typeof fetch,
    });
    expect(response.status).toBe(200);
    const [row] = summarizePerf(5).upstream;
    expect(row).toMatchObject({ name: 'demo', count: 1, outcomes: { '2xx': 1 } });
  });

  it('aborts at the timeout and counts it as a timeout', async () => {
    const hang = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    await expect(instrumentedFetch(SECRET_URL, { source: 'slow', timeoutMs: 20, fetchImpl: hang })).rejects.toThrow();
    expect(summarizePerf(5).upstream[0].outcomes).toEqual({ timeout: 1 });
  });

  it('does not count a caller abort against the source', async () => {
    const controller = new AbortController();
    const hang = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const call = instrumentedFetch(SECRET_URL, {
      source: 'caller',
      timeoutMs: 5_000,
      fetchImpl: hang,
      signal: controller.signal,
    });
    controller.abort();
    await expect(call).rejects.toBeTruthy();
    await callFailing('caller', hang as typeof fetch, 0);
    expect(summarizePerf(5).upstream[0].outcomes).toEqual({ aborted: 1 });
    expect(events()).toEqual([]);
  });

  it('counts an unparseable JSON body as a parse failure', async () => {
    const bad = (async () => new Response('<html>', { status: 200 })) as typeof fetch;
    await expect(
      instrumentedFetchJson(SECRET_URL, { source: 'json', timeoutMs: 1_000, fetchImpl: bad }),
    ).rejects.toBeTruthy();
    expect(summarizePerf(5).upstream[0].outcomes).toEqual({ parse: 1 });
  });

  it('names the label and status, not the URL, when a status is not ok', async () => {
    const down = (async () => new Response('x', { status: 404 })) as typeof fetch;
    await expect(
      instrumentedFetchJson(SECRET_URL, { source: 'json', label: 'Weather', timeoutMs: 1_000, fetchImpl: down }),
    ).rejects.toThrow('Weather HTTP 404');
  });
});

describe('upstream failure events', () => {
  const failing = (async () => new Response('', { status: 503 })) as typeof fetch;

  it('writes one event on the third failure in a row, keyed by source and class, without the URL', async () => {
    await callFailing('telegram-like', failing, 2);
    expect(events()).toEqual([]);
    await callFailing('telegram-like', failing, 1);
    const [event] = events();
    expect(event.kind).toBe('observability.upstream-degraded');
    expect(event.severity).toBe('warn');
    expect(event.detail).toMatchObject({
      source: 'telegram-like',
      host: 'api.example.test',
      failureClass: 'http-5xx',
      failures: 3,
    });
    expect(JSON.stringify(events())).not.toMatch(/SECRET|QUERY|bot123456|getUpdates/);
  });

  it('writes at most one full event per signature and UTC hour, then carries the held-back count', async () => {
    await callFailing('hourly', failing, 8);
    expect(events()).toHaveLength(1);
    const refused = (async () => {
      throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    }) as typeof fetch;
    await callFailing('hourly', refused, 1);
    expect(events().map((e) => e.detail.failureClass)).toEqual(['http-5xx', 'network']);
    expect(events()[1].detail.error).toBe('ECONNREFUSED');
  });

  it('writes a recovery event after a degradation and none after an isolated failure', async () => {
    await callFailing('recovers', failing, 1);
    await instrumentedFetch(SECRET_URL, {
      source: 'recovers',
      timeoutMs: 1_000,
      fetchImpl: ok() as typeof fetch,
      circuitBreaker: false,
    });
    expect(events()).toEqual([]);
    await callFailing('recovers', failing, 3);
    await instrumentedFetch(SECRET_URL, {
      source: 'recovers',
      timeoutMs: 1_000,
      fetchImpl: ok() as typeof fetch,
      circuitBreaker: false,
    });
    expect(events().map((e) => [e.kind, e.severity])).toEqual([
      ['observability.upstream-degraded', 'warn'],
      ['observability.upstream-recovered', 'info'],
    ]);
  });

  it('writes a new degradation after a recovery in the same hour, and a second recovery', async () => {
    const recover = () =>
      instrumentedFetch(SECRET_URL, {
        source: 'flaps',
        timeoutMs: 1_000,
        fetchImpl: ok() as typeof fetch,
        circuitBreaker: false,
      });
    await callFailing('flaps', failing, 3);
    await recover();
    await callFailing('flaps', failing, 3);
    expect(events().map((e) => e.kind)).toEqual([
      'observability.upstream-degraded',
      'observability.upstream-recovered',
      'observability.upstream-degraded',
    ]);
    await recover();
    expect(events().map((e) => e.kind)).toEqual([
      'observability.upstream-degraded',
      'observability.upstream-recovered',
      'observability.upstream-degraded',
      'observability.upstream-recovered',
    ]);
  });

  it('records timing only when events are switched off for a source with its own health records', async () => {
    for (let i = 0; i < 5; i++) {
      await instrumentedFetch(SECRET_URL, {
        source: 'own-health',
        timeoutMs: 1_000,
        events: false,
        fetchImpl: failing,
        circuitBreaker: false,
      });
    }
    expect(events()).toEqual([]);
    expect(summarizePerf(5).upstream[0]).toMatchObject({ name: 'own-health', count: 5, outcomes: { '5xx': 5 } });
  });

  it('treats a plain 404 as the source working', async () => {
    const missing = (async () => new Response('', { status: 404 })) as typeof fetch;
    await callFailing('lookup', missing, 5);
    expect(events()).toEqual([]);
  });
});

describe('scrubUrls', () => {
  it('replaces anything URL-shaped', () => {
    expect(scrubUrls(`request to ${SECRET_URL} failed`)).toBe('request to <url> failed');
  });
});

describe('short circuit for a failing source', () => {
  const failing = vi.fn(async () => new Response('', { status: 503 })) as unknown as typeof fetch;
  const call = (source: string, fetchImpl: typeof fetch, events = true) =>
    instrumentedFetch(SECRET_URL, { source, timeoutMs: 1_000, fetchImpl, events, circuitBreaker: true });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.mocked(failing).mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it('skips the call without a request once the source failed three times in a row', async () => {
    for (let i = 0; i < 3; i++) await call('flaky', failing);
    expect(failing).toHaveBeenCalledTimes(3);
    const started = Date.now();
    await expect(call('flaky', failing)).rejects.toBeInstanceOf(UpstreamSkippedError);
    await expect(call('flaky', failing)).rejects.toThrow('flaky temporarily unavailable');
    expect(failing).toHaveBeenCalledTimes(3);
    expect(Date.now() - started).toBeLessThan(50);
    expect(summarizePerf(5).upstream[0].outcomes).toEqual({ '5xx': 3, skipped: 2 });
    expect(events().map((e) => e.kind)).toEqual(['observability.upstream-degraded']);
    expect(events()[0].detail.failures).toBe(3);
  });

  it('applies to a source that keeps its own health records too', async () => {
    for (let i = 0; i < 3; i++) await call('own', failing, false);
    await expect(call('own', failing, false)).rejects.toBeInstanceOf(UpstreamSkippedError);
    expect(events()).toEqual([]);
  });

  it('lets one probe through after the cooldown and recovers when it succeeds', async () => {
    for (let i = 0; i < 3; i++) await call('probed', failing);
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
    const working = vi.fn(ok() as typeof fetch) as unknown as typeof fetch;
    let release!: () => void;
    const slow = (async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const probe = call('probed', slow);
    await expect(call('probed', working)).rejects.toBeInstanceOf(UpstreamSkippedError);
    expect(working).not.toHaveBeenCalled();
    release();
    await probe;
    await call('probed', working);
    expect(working).toHaveBeenCalledTimes(1);
    expect(events().map((e) => e.kind)).toEqual([
      'observability.upstream-degraded',
      'observability.upstream-recovered',
    ]);
  });

  it('starts another cooldown when the probe fails', async () => {
    for (let i = 0; i < 3; i++) await call('still-down', failing);
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
    await call('still-down', failing);
    expect(failing).toHaveBeenCalledTimes(4);
    await expect(call('still-down', failing)).rejects.toBeInstanceOf(UpstreamSkippedError);
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
    await call('still-down', failing);
    expect(failing).toHaveBeenCalledTimes(5);
  });

  it('never skips a call that does not opt in, however often the source failed', async () => {
    for (let i = 0; i < 6; i++) {
      await instrumentedFetch(SECRET_URL, { source: 'example-source', timeoutMs: 1_000, fetchImpl: failing });
    }
    expect(failing).toHaveBeenCalledTimes(6);
    expect(summarizePerf(5).upstream[0].outcomes).toEqual({ '5xx': 6 });
  });

  it('a success resets the count', async () => {
    for (let i = 0; i < 3; i++) await call('opt-out', failing);
    await instrumentedFetch(SECRET_URL, {
      source: 'opt-out',
      timeoutMs: 1_000,
      fetchImpl: ok() as typeof fetch,
      circuitBreaker: false,
    });
    await call('opt-out', failing);
    expect(failing).toHaveBeenCalledTimes(4);
    await call('another', failing);
    await call('another', ok() as typeof fetch);
    await call('another', failing);
    await call('another', failing);
    await expect(call('another', failing)).resolves.toBeDefined();
  });
});
