import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ApiFetchError,
  READ_RETRY_DELAY_MS,
  READ_TIMEOUT_MS,
  WRITE_TIMEOUT_MS,
  apiFetch,
  isTransportFailure,
  resetLoopbackTokenCache,
} from './apiFetch';

afterEach(() => {
  vi.restoreAllMocks();
  document.head.innerHTML = '';
  resetLoopbackTokenCache();
});

function injectTokenMeta(token: string): void {
  const meta = document.createElement('meta');
  meta.setAttribute('name', 'nanoclaw-loopback-token');
  meta.setAttribute('content', token);
  document.head.appendChild(meta);
  resetLoopbackTokenCache();
}

describe('apiFetch', () => {
  it('attaches the loopback token header read from the <meta> tag', async () => {
    injectTokenMeta('tok-123');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 } as Response);
    vi.stubGlobal('fetch', fetchMock);

    await apiFetch('/api/runtime-board/snapshot');

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(new Headers(init.headers).get('X-NanoClaw-Loopback-Token')).toBe('tok-123');
  });

  it('preserves method, body, and signal while adding the header', async () => {
    injectTokenMeta('tok-xyz');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 } as Response);
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();

    await apiFetch('/api/chronicle/conversations', { method: 'POST', body: '{}', signal: controller.signal });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/chronicle/conversations');
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{}');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init.headers).get('X-NanoClaw-Loopback-Token')).toBe('tok-xyz');
  });

  it('sends no token but still marks the request as coming from the panel when no token <meta> tag is present', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 } as Response);
    vi.stubGlobal('fetch', fetchMock);

    await apiFetch('/api/runtime-board/groups/g1/archive', { method: 'POST', body: '{}' });

    const headers = new Headers((fetchMock.mock.calls[0][1] as RequestInit).headers);
    expect(headers.has('X-NanoClaw-Loopback-Token')).toBe(false);
    expect(headers.get('X-NanoClaw-Panel-Request')).toBe('1');
  });

  it('does not clobber a caller-supplied token header', async () => {
    injectTokenMeta('injected');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 } as Response);
    vi.stubGlobal('fetch', fetchMock);

    await apiFetch('/api/x', { headers: { 'X-NanoClaw-Loopback-Token': 'caller' } });

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(new Headers(init.headers).get('X-NanoClaw-Loopback-Token')).toBe('caller');
  });
});

function jsonResponse(status: number, body: unknown): Response {
  const res = {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    clone: () => res,
  };
  return res as unknown as Response;
}

function htmlWithToken(token: string): string {
  return `<html><head><meta name="nanoclaw-loopback-token" content="${token}"></head><body></body></html>`;
}

describe('apiFetch stale-token recovery', () => {
  it('re-reads the served document and retries once on 403 invalid_loopback_token', async () => {
    injectTokenMeta('old-token');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(403, { error: 'invalid_loopback_token' }))
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => htmlWithToken('new-token') } as Response)
      .mockResolvedValueOnce(jsonResponse(200, {}));
    vi.stubGlobal('fetch', fetchMock);

    const res = await apiFetch('/api/runtime-board/snapshot');

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[1][0])).not.toContain('/api/');
    const retryInit = fetchMock.mock.calls[2][1] as RequestInit;
    expect(new Headers(retryInit.headers).get('X-NanoClaw-Loopback-Token')).toBe('new-token');
  });

  it('does not retry 403s that are not stale-token rejections', async () => {
    injectTokenMeta('tok');
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(403, { error: 'host_not_allowed' }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await apiFetch('/api/runtime-board/snapshot');

    expect(res.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives up (no retry) when the re-read serves the same token', async () => {
    injectTokenMeta('same-token');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(403, { error: 'invalid_loopback_token' }))
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => htmlWithToken('same-token') } as Response);
    vi.stubGlobal('fetch', fetchMock);

    const res = await apiFetch('/api/runtime-board/snapshot');

    expect(res.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent stale-token failures onto one document re-read', async () => {
    injectTokenMeta('old-token');
    const htmlReads: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/')) {
        const token = new Headers(init?.headers).get('X-NanoClaw-Loopback-Token');
        if (token === 'new-token') return jsonResponse(200, {});
        return jsonResponse(403, { error: 'invalid_loopback_token' });
      }
      htmlReads.push(url);
      return { ok: true, status: 200, text: async () => htmlWithToken('new-token') } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);

    const [a, b] = await Promise.all([apiFetch('/api/a'), apiFetch('/api/b')]);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(htmlReads).toHaveLength(1);
  });
});

function hangingFetch() {
  return vi.fn(
    (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
  );
}

describe('apiFetch timeout and retry', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects a read that never answers with a timeout error after one retry', async () => {
    vi.useFakeTimers();
    const fetchMock = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);

    const outcome = apiFetch('/api/runtime-board/snapshot').catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS + READ_RETRY_DELAY_MS + READ_TIMEOUT_MS);

    const err = await outcome;
    expect(err).toBeInstanceOf(ApiFetchError);
    expect(isTransportFailure(err)).toBe(true);
    expect((err as ApiFetchError).kind).toBe('timeout');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries a read once after the pause and returns the second answer', async () => {
    vi.useFakeTimers();
    const ok = { ok: true, status: 200 } as Response;
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(ok);
    vi.stubGlobal('fetch', fetchMock);

    const outcome = apiFetch('/api/x');
    await vi.advanceTimersByTimeAsync(READ_RETRY_DELAY_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(outcome).resolves.toBe(ok);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports a network failure that survives the retry as a network error', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetchMock);

    const outcome = apiFetch('/api/x').catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(READ_RETRY_DELAY_MS);
    const err = await outcome;
    expect(err).toBeInstanceOf(ApiFetchError);
    expect((err as ApiFetchError).kind).toBe('network');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry an HTTP error status', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 503 } as Response);
    vi.stubGlobal('fetch', fetchMock);
    const res = await apiFetch('/api/x');
    expect(res.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['POST', 'PUT', 'DELETE', 'PATCH'])('never retries a %s write that failed at the network', async (method) => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(apiFetch('/api/x', { method })).rejects.toMatchObject({ kind: 'network' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never retries a write that timed out, and gives it the longer write timeout', async () => {
    vi.useFakeTimers();
    const fetchMock = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);

    const outcome = apiFetch('/api/x', { method: 'POST', body: '{}' }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS + 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(WRITE_TIMEOUT_MS);
    expect(await outcome).toMatchObject({ kind: 'timeout' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('lets the caller override the timeout', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', hangingFetch());
    const outcome = apiFetch('/api/x', { timeoutMs: 100, method: 'POST' }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(100);
    expect(await outcome).toMatchObject({ kind: 'timeout' });
  });

  it('treats a caller cancel as neither a failure nor a reason to retry', async () => {
    const fetchMock = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();

    const outcome = apiFetch('/api/x', { signal: controller.signal }).catch((err: unknown) => err);
    controller.abort();
    const err = await outcome;
    expect((err as { name?: string }).name).toBe('AbortError');
    expect(isTransportFailure(err)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stops waiting to retry when the caller cancels during the pause', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();

    const outcome = apiFetch('/api/x', { signal: controller.signal }).catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    const err = await outcome;
    expect(isTransportFailure(err)).toBe(false);
    await vi.advanceTimersByTimeAsync(READ_RETRY_DELAY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('apiFetch response body', () => {
  function openBody() {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    return { response: new Response(body, { status: 200 }), controller };
  }

  it('fails a read whose body stops moving, with a timeout error, and aborts the request', async () => {
    vi.useFakeTimers();
    try {
      const { response, controller } = openBody();
      controller.enqueue(new TextEncoder().encode('{"a":'));
      let sentSignal: AbortSignal | undefined;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init: RequestInit) => {
          sentSignal = init.signal ?? undefined;
          return response;
        }),
      );
      const res = await apiFetch('/api/x');
      const parsed = res.json().catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS + 10);
      const err = await parsed;
      expect(isTransportFailure(err)).toBe(true);
      expect((err as ApiFetchError).kind).toBe('timeout');
      expect((err as Error).name).toBe('ApiTimeoutError');
      expect(sentSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not cut off a body that keeps moving, however long the whole read takes', async () => {
    vi.useFakeTimers();
    try {
      const { response, controller } = openBody();
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => response),
      );
      const res = await apiFetch('/api/x');
      const parsed = res.json();
      const encoder = new TextEncoder();
      for (const piece of ['{"a"', ':', '1}']) {
        await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1000);
        controller.enqueue(encoder.encode(piece));
      }
      controller.close();
      await expect(parsed).resolves.toEqual({ a: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets a cancel after the headers interrupt the body read, with the browser abort error', async () => {
    const { response } = openBody();
    let sentSignal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        sentSignal = init.signal ?? undefined;
        return response;
      }),
    );
    const caller = new AbortController();
    const res = await apiFetch('/api/x', { signal: caller.signal });
    const pending = res.text().catch((err: unknown) => err);
    caller.abort();
    const err = await pending;
    expect((err as { name?: string }).name).toBe('AbortError');
    expect(isTransportFailure(err)).toBe(false);
    expect(sentSignal?.aborted).toBe(true);
  });

  it('keeps status, headers and url, and reads an ordinary body', async () => {
    const original = new Response('{"ok":true}', { status: 201, headers: { 'x-a': 'b' } });
    Object.defineProperty(original, 'url', { value: 'http://localhost/api/y' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => original),
    );
    const res = await apiFetch('/api/y');
    expect(res.status).toBe(201);
    expect(res.headers.get('x-a')).toBe('b');
    expect(res.url).toBe('http://localhost/api/y');
    expect(await res.clone().json()).toEqual({ ok: true });
    expect(await res.json()).toEqual({ ok: true });
  });

  it('leaves the body of a write alone', async () => {
    const original = new Response('{}', { status: 200 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => original),
    );
    expect(await apiFetch('/api/z', { method: 'POST', body: '{}' })).toBe(original);
  });
});
