const LOOPBACK_TOKEN_HEADER = 'X-NanoClaw-Loopback-Token';
const PANEL_REQUEST_HEADER = 'X-NanoClaw-Panel-Request';

let cachedToken: string | null | undefined;

function loopbackToken(): string | null {
  if (cachedToken === undefined) {
    const meta =
      typeof document !== 'undefined' ? document.querySelector('meta[name="nanoclaw-loopback-token"]') : null;
    cachedToken = meta?.getAttribute('content') ?? null;
  }
  return cachedToken;
}

export function resetLoopbackTokenCache(): void {
  cachedToken = undefined;
  tokenRefresh = null;
}

let tokenRefresh: Promise<boolean> | null = null;

function refreshLoopbackToken(): Promise<boolean> {
  if (!tokenRefresh) {
    tokenRefresh = (async () => {
      if (typeof window === 'undefined' || typeof document === 'undefined') return false;
      try {
        const res = await fetch(window.location.href, { cache: 'no-store', headers: { accept: 'text/html' } });
        if (!res.ok) return false;
        const html = await res.text();
        const fresh = new DOMParser()
          .parseFromString(html, 'text/html')
          .querySelector('meta[name="nanoclaw-loopback-token"]')
          ?.getAttribute('content');
        if (!fresh || fresh === cachedToken) return false;
        cachedToken = fresh;
        return true;
      } catch {
        return false;
      }
    })().finally(() => {
      tokenRefresh = null;
    });
  }
  return tokenRefresh;
}

async function isStaleTokenRejection(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  try {
    const body = (await res.clone().json()) as { error?: unknown };
    return body?.error === 'invalid_loopback_token';
  } catch {
    return false;
  }
}

export const READ_TIMEOUT_MS = 15_000;
export const WRITE_TIMEOUT_MS = 60_000;
export const READ_RETRY_DELAY_MS = 600;

export type ApiTransportFailure = 'timeout' | 'network';

export class ApiFetchError extends Error {
  readonly kind: ApiTransportFailure;
  constructor(kind: ApiTransportFailure, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = kind === 'timeout' ? 'ApiTimeoutError' : 'ApiNetworkError';
    this.kind = kind;
  }
}

export function isTransportFailure(err: unknown): err is ApiFetchError {
  return err instanceof ApiFetchError;
}

export interface ApiFetchInit extends RequestInit {
  timeoutMs?: number;
}

function requestMethod(input: RequestInfo | URL, init: RequestInit): string {
  const method = init.method ?? (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET');
  return method.toUpperCase();
}

function callerAborted(init: RequestInit): boolean {
  return init.signal?.aborted === true;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

function guardBody(
  res: Response,
  controller: AbortController,
  caller: AbortSignal | null,
  timeoutMs: number,
  release: () => void,
): Response {
  const source = res.body;
  if (!source || typeof source.getReader !== 'function') {
    release();
    return res;
  }
  const reader = source.getReader();
  let rejectFailure: (reason: unknown) => void = () => {};
  const failure = new Promise<never>((_, reject) => {
    rejectFailure = reject;
  });
  failure.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stopTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const onCallerAbort = () => rejectFailure(caller ? abortReason(caller) : undefined);
  caller?.addEventListener('abort', onCallerAbort, { once: true });
  const finish = () => {
    stopTimer();
    caller?.removeEventListener('abort', onCallerAbort);
    release();
  };
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(out) {
        stopTimer();
        if (timeoutMs > 0) {
          timer = setTimeout(
            () => rejectFailure(new ApiFetchError('timeout', `response body stalled for ${timeoutMs} ms`)),
            timeoutMs,
          );
        }
        try {
          const chunk = await Promise.race([reader.read(), failure]);
          stopTimer();
          if (chunk.done) {
            finish();
            out.close();
          } else {
            out.enqueue(chunk.value);
          }
        } catch (err) {
          finish();
          controller.abort();
          reader.cancel().catch(() => {});
          out.error(err);
        }
      },
      cancel(reason) {
        finish();
        controller.abort();
        return reader.cancel(reason).catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );
  try {
    const guarded = new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
    Object.defineProperty(guarded, 'url', { value: res.url });
    Object.defineProperty(guarded, 'redirected', { value: res.redirected });
    return guarded;
  } catch {
    // A status the Response constructor refuses: hand the original back, body unguarded.
    reader.releaseLock();
    finish();
    return res;
  }
}

async function fetchOnce(
  input: RequestInfo | URL,
  init: RequestInit,
  timeoutMs: number,
  guardResponseBody: boolean,
): Promise<Response> {
  const token = loopbackToken();
  const headers = new Headers(init.headers);
  if (token && !headers.has(LOOPBACK_TOKEN_HEADER)) {
    headers.set(LOOPBACK_TOKEN_HEADER, token);
  }
  if (!headers.has(PANEL_REQUEST_HEADER)) headers.set(PANEL_REQUEST_HEADER, '1');
  const caller = init.signal ?? null;
  if (caller?.aborted) throw caller.reason ?? new DOMException('The operation was aborted.', 'AbortError');

  const controller = new AbortController();
  let timedOut = false;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;
  const onCallerAbort = () => controller.abort();
  caller?.addEventListener('abort', onCallerAbort, { once: true });
  const release = () => {
    if (timer !== null) clearTimeout(timer);
    caller?.removeEventListener('abort', onCallerAbort);
  };
  let handedOver = false;
  try {
    const res = await fetch(input, { ...init, headers, signal: controller.signal });
    if (!guardResponseBody) return res;
    if (timer !== null) clearTimeout(timer);
    handedOver = true;
    const guarded = guardBody(res, controller, caller, timeoutMs, () =>
      caller?.removeEventListener('abort', onCallerAbort),
    );
    return guarded;
  } catch (err) {
    if (timedOut && !callerAborted(init)) {
      throw new ApiFetchError('timeout', `request timed out after ${timeoutMs} ms`, { cause: err });
    }
    if (callerAborted(init) || (err as { name?: string } | null)?.name === 'AbortError') throw err;
    throw new ApiFetchError('network', err instanceof Error ? err.message : String(err), { cause: err });
  } finally {
    if (!handedOver) release();
  }
}

async function sendWithTokenRecovery(
  input: RequestInfo | URL,
  init: RequestInit,
  timeoutMs: number,
  guardResponseBody: boolean,
): Promise<Response> {
  const res = await fetchOnce(input, init, timeoutMs, guardResponseBody);
  if (!(await isStaleTokenRejection(res))) return res;
  if (!(await refreshLoopbackToken())) return res;
  return fetchOnce(input, init, timeoutMs, guardResponseBody);
}

function pause(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function apiFetch(input: RequestInfo | URL, init: ApiFetchInit = {}): Promise<Response> {
  const { timeoutMs, ...rest } = init;
  const read = ['GET', 'HEAD'].includes(requestMethod(input, rest));
  const timeout = timeoutMs ?? (read ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS);
  try {
    return await sendWithTokenRecovery(input, rest, timeout, read);
  } catch (err) {
    if (!read || !isTransportFailure(err) || callerAborted(rest)) throw err;
  }
  await pause(READ_RETRY_DELAY_MS, rest.signal);
  return sendWithTokenRecovery(input, rest, timeout, read);
}
