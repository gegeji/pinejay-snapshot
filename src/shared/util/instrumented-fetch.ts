import { recordPerfSample } from '../runtime-board/perf-metrics.js';
import { noteSourceOutcome, shouldSkipSource } from '../runtime-board/source-breaker.js';
import { recordUpstreamResult, type UpstreamFailureClass } from '../runtime-board/upstream-health.js';

export interface InstrumentedFetchOptions extends RequestInit {
  source: string;
  timeoutMs: number;
  events?: boolean;
  fetchImpl?: typeof fetch;
  circuitBreaker?: boolean;
}

export class UpstreamSkippedError extends Error {
  constructor(readonly source: string) {
    super(`${source} temporarily unavailable`);
    this.name = 'UpstreamSkippedError';
  }
}

export interface InstrumentedFetchJsonOptions extends InstrumentedFetchOptions {
  label?: string;
}

export function scrubUrls(text: string): string {
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>').slice(0, 200);
}

function hostOf(input: string | URL | Request): string {
  try {
    return new URL(typeof input === 'object' && 'url' in input ? input.url : input.toString()).hostname;
  } catch {
    return 'unknown';
  }
}

export interface UpstreamCall {
  source: string;
  host: string;
  durationMs: number;
  outcome: string;
  failureClass: UpstreamFailureClass | null;
  status: number | null;
  error: string;
  events?: boolean;
}

export function recordUpstreamCall(call: UpstreamCall): void {
  noteSourceOutcome(call.source, call.failureClass !== null);
  recordPerfSample({ kind: 'upstream', name: call.source, durationMs: call.durationMs, outcome: call.outcome });
  if (call.events ?? true) {
    recordUpstreamResult({
      source: call.source,
      host: call.host,
      failureClass: call.failureClass,
      status: call.status,
      error: call.error,
    });
  }
}

export function failureClassOfStatus(status: number): UpstreamFailureClass | null {
  if (status >= 500) return 'http-5xx';
  if (status === 401 || status === 403 || status === 429) return 'http-4xx';
  return null;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

async function timedFetch<T>(
  input: string | URL | Request,
  options: InstrumentedFetchOptions,
  readBody?: (response: Response) => Promise<T>,
): Promise<{ response: Response; body?: T }> {
  const {
    source,
    timeoutMs,
    events = true,
    fetchImpl = fetch,
    circuitBreaker = false,
    signal: callerSignal,
    ...init
  } = options;
  if (circuitBreaker && shouldSkipSource(source)) {
    recordPerfSample({ kind: 'upstream', name: source, durationMs: 0, outcome: 'skipped' });
    throw new UpstreamSkippedError(source);
  }
  const host = hostOf(input);
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  const startedAt = performance.now();
  const report = (
    outcome: string,
    failureClass: UpstreamFailureClass | null,
    status: number | null,
    error: string,
  ): void => {
    recordUpstreamCall({
      source,
      host,
      durationMs: performance.now() - startedAt,
      outcome,
      failureClass,
      status,
      error,
      events,
    });
  };
  let response: Response;
  try {
    response = await fetchImpl(input, { ...init, signal });
  } catch (error) {
    if (callerSignal?.aborted && !timeout.aborted) {
      recordPerfSample({
        kind: 'upstream',
        name: source,
        durationMs: performance.now() - startedAt,
        outcome: 'aborted',
      });
      throw error;
    }
    if (timeout.aborted || isTimeout(error)) {
      report('timeout', 'timeout', null, `timeout after ${timeoutMs}ms`);
    } else {
      const code = (error as { cause?: { code?: unknown } })?.cause?.code;
      report(
        'network',
        'network',
        null,
        typeof code === 'string' ? code : scrubUrls(error instanceof Error ? error.message : String(error)),
      );
    }
    throw error;
  }
  const status = Number.isInteger(response.status) ? response.status : response.ok ? 200 : 599;
  const failureClass = failureClassOfStatus(status);
  const outcome = `${Math.floor(status / 100)}xx`;
  if (failureClass || !readBody || !response.ok) {
    report(outcome, failureClass, status, failureClass ? `HTTP ${status}` : '');
    return { response };
  }
  try {
    const body = await readBody(response);
    report(outcome, null, status, '');
    return { response, body };
  } catch (error) {
    if (callerSignal?.aborted && !timeout.aborted) throw error;
    if (timeout.aborted) report('timeout', 'timeout', status, `timeout after ${timeoutMs}ms`);
    else report('parse', 'parse', status, 'unparseable response body');
    throw error;
  }
}

export async function instrumentedFetch(
  input: string | URL | Request,
  options: InstrumentedFetchOptions,
): Promise<Response> {
  return (await timedFetch(input, options)).response;
}

export async function instrumentedFetchBody<T>(
  input: string | URL | Request,
  options: InstrumentedFetchOptions,
  readBody: (response: Response) => Promise<T>,
): Promise<{ response: Response; body?: T }> {
  return timedFetch<T>(input, options, readBody);
}

export async function instrumentedFetchJson(
  input: string | URL | Request,
  options: InstrumentedFetchJsonOptions,
): Promise<unknown> {
  const { label, ...fetchOptions } = options;
  const { response, body } = await timedFetch<unknown>(input, fetchOptions, (res) => res.json());
  if (!response.ok) throw new Error(`${label ?? options.source} HTTP ${response.status}`);
  return body;
}
