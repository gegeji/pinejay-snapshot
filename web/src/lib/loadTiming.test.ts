import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BEACON_PATH,
  __resetLoadTimingForTest,
  buildLoadTimingReport,
  classifyBrowser,
  markDataReady,
  normalizeApiPath,
  sendLoadTimingReport,
  startLoadTimingReport,
} from './loadTiming';

const ORIGIN = 'https://panel.example.test';

function resourceEntry(name: string, duration: number, initiatorType = 'fetch') {
  return {
    name,
    duration,
    initiatorType,
    entryType: 'resource',
    responseStatus: 200,
  } as unknown as PerformanceResourceTiming;
}

beforeEach(() => {
  __resetLoadTimingForTest();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('normalizeApiPath', () => {
  it('drops the query string and fragment and replaces identifiers', () => {
    expect(
      normalizeApiPath(
        `${window.location.origin}/api/runtime-board/sessions/sess-1a2b3c4d5e/turns?cursor=abc&token=secret#frag`,
      ),
    ).toBe('/api/runtime-board/sessions/:id/turns');
    expect(normalizeApiPath('/api/runtime-board/snapshot?view=shell')).toBe('/api/runtime-board/snapshot');
  });

  it('ignores other origins and non-api paths', () => {
    expect(normalizeApiPath('https://elsewhere.example/api/x', ORIGIN)).toBeNull();
    expect(normalizeApiPath('/runtime/assets/app.js')).toBeNull();
  });
});

describe('classifyBrowser', () => {
  it('reduces a user agent to a coarse class', () => {
    expect(
      classifyBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605 Version/17.0 Mobile Safari/604.1'),
    ).toBe('ios-safari');
    expect(classifyBrowser('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537 Chrome/120 Mobile Safari/537')).toBe(
      'android-chrome',
    );
    expect(classifyBrowser('Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/120 Safari/537')).toBe('desktop');
    expect(classifyBrowser('Mozilla/5.0 (iPhone) Telegram-iOS')).toBe('telegram');
  });
});

describe('load timing report', () => {
  it('reports nothing until the first screen has its data', () => {
    expect(buildLoadTimingReport()).toBeNull();
    markDataReady();
    expect(buildLoadTimingReport()?.timings.dataReadyMs).toBeTypeOf('number');
  });

  it('lists api requests by template, without queries, and skips streams and the report itself', () => {
    markDataReady();
    vi.spyOn(performance, 'getEntriesByType').mockImplementation(((type: string) =>
      type === 'resource'
        ? [
            resourceEntry(
              `${window.location.origin}/api/runtime-board/issues/0123456789abcdef?states=firing&token=secret`,
              120.4,
            ),
            resourceEntry(`${window.location.origin}/api/runtime-board/stream`, 90_000),
            resourceEntry(`${window.location.origin}${BEACON_PATH}`, 10),
            resourceEntry(`${window.location.origin}/runtime/assets/app.js`, 300, 'script'),
          ]
        : []) as typeof performance.getEntriesByType);
    const report = buildLoadTimingReport()!;
    expect(report.resources).toEqual([{ path: '/api/runtime-board/issues/:id', durationMs: 120, status: 200 }]);
    expect(JSON.stringify(report)).not.toMatch(/secret|states|Mozilla/);
    expect(Object.keys(report.device).sort()).toEqual(['browser', 'touch', 'viewport']);
  });

  it('sends one same-origin keepalive POST through apiFetch with the token header path', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    markDataReady();
    sendLoadTimingReport();
    sendLoadTimingReport();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(BEACON_PATH);
    expect(init.method).toBe('POST');
    expect(init.keepalive).toBe(true);
    vi.unstubAllGlobals();
  });

  it('sends nothing for a page that never got data', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    sendLoadTimingReport();
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('still reports once when the first data arrives after the settle time', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      startLoadTimingReport();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetchMock).not.toHaveBeenCalled();
      markDataReady();
      await vi.advanceTimersByTimeAsync(10);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      markDataReady();
      sendLoadTimingReport();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
