import { describe, test, expect, beforeEach, vi } from 'vitest';
import {
  DEFAULT_RENDER_MAX_WIDTH as IFRAME_MAX_WIDTH,
  DEFAULT_RENDER_VIEWPORT_WIDTH as WIDGET_VIEWPORT_WIDTH,
  HeadlessRenderer as Rasterizer,
  clearRendererSiteCookie,
  setRendererSiteCookie,
} from './renderer.js';

let launches = 0;
let closes = 0;
let lastUrl = '';
let reportedContentWidth = WIDGET_VIEWPORT_WIDTH;
let viewports: number[] = [];
let waitForFunctionCalls: string[] = [];
let renderError = '';
let navigationTimeout = 0;
let cookies: Array<{ name: string; url: string; httpOnly: boolean; sameSite: string }> = [];

function fakePuppeteer() {
  return {
    launch: vi.fn(async () => {
      launches++;
      return {
        newPage: vi.fn(async () => ({
          setCookie: vi.fn(async (cookie: (typeof cookies)[number]) => {
            cookies.push(cookie);
          }),
          setViewport: vi.fn(async (vp: { width: number }) => {
            viewports.push(vp.width);
          }),
          goto: vi.fn(async (url: string, options: { timeout: number }) => {
            lastUrl = url;
            navigationTimeout = options.timeout;
          }),
          waitForFunction: vi.fn(async (expression: string) => {
            waitForFunctionCalls.push(expression);
          }),
          evaluate: vi.fn(async (expression: string) =>
            expression.includes('widgetRenderError') ? renderError : reportedContentWidth,
          ),
          screenshot: vi.fn(async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])),
          close: vi.fn(async () => {}),
        })),
        close: vi.fn(async () => {
          closes++;
        }),
      };
    }),
  };
}

beforeEach(() => {
  launches = 0;
  closes = 0;
  lastUrl = '';
  reportedContentWidth = WIDGET_VIEWPORT_WIDTH;
  viewports = [];
  waitForFunctionCalls = [];
  renderError = '';
  cookies = [];
});

describe('HeadlessRenderer', () => {
  test('presents its site cookie only to pages of that origin', async () => {
    const r = new Rasterizer({ launcher: fakePuppeteer() as never });
    await r.rasterize('http://127.0.0.1:3010/widget/w1');
    expect(cookies).toEqual([]);
    const own = { name: 'board_session', value: 'v', url: 'http://127.0.0.1:3010' };
    setRendererSiteCookie(own);
    await r.rasterize('http://127.0.0.1:3010/widget/w1?mode=rasterize');
    await r.rasterize('http://127.0.0.1:4000/elsewhere');
    await r.rasterize({ html: '<p>map</p>' });
    expect(cookies).toEqual([
      { name: 'board_session', value: 'v', url: 'http://127.0.0.1:3010', httpOnly: true, sameSite: 'Strict' },
    ]);
    clearRendererSiteCookie({ ...own });
    await r.rasterize('http://127.0.0.1:3010/widget/w2');
    expect(cookies).toHaveLength(2);
    clearRendererSiteCookie(own);
    await r.rasterize('http://127.0.0.1:3010/widget/w3');
    expect(cookies).toHaveLength(2);
    await r.shutdown();
  });
  test('lets an external-map template budget navigation separately from the widget default', async () => {
    const normal = new Rasterizer({ launcher: fakePuppeteer() as never });
    await normal.rasterize('http://example/widget');
    expect(navigationTimeout).toBe(10_000);
    await normal.shutdown();
    const map = new Rasterizer({ launcher: fakePuppeteer() as never, navigationTimeoutMs: 30_000 });
    await map.rasterize('http://example/map');
    expect(navigationTimeout).toBe(30_000);
    await map.shutdown();
  });
  test('lazy init on first call', async () => {
    const r = new Rasterizer({ idleMs: 60_000, launcher: fakePuppeteer() as never });
    expect(launches).toBe(0);
    await r.rasterize('http://example/widget/w1?mode=rasterize');
    expect(launches).toBe(1);
    expect(lastUrl).toBe('http://example/widget/w1?mode=rasterize');
    await r.shutdown();
  });

  test('reuses browser on subsequent calls', async () => {
    const r = new Rasterizer({ idleMs: 60_000, launcher: fakePuppeteer() as never });
    await r.rasterize('http://example/widget/w1?mode=rasterize');
    await r.rasterize('http://example/widget/w2?mode=rasterize');
    expect(launches).toBe(1);
    await r.shutdown();
  });

  test('returns PNG bytes (Buffer starting with PNG magic)', async () => {
    const r = new Rasterizer({ idleMs: 60_000, launcher: fakePuppeteer() as never });
    const bytes = await r.rasterize('http://example/widget/w1?mode=rasterize');
    expect(bytes[0]).toBe(0x89);
    expect(bytes[1]).toBe(0x50);
    expect(bytes[2]).toBe(0x4e);
    expect(bytes[3]).toBe(0x47);
    await r.shutdown();
  });

  test('waits for the bridge render-ready contract before capture', async () => {
    const r = new Rasterizer({ idleMs: 60_000, launcher: fakePuppeteer() as never });
    await r.rasterize('http://example/widget/w1?mode=rasterize');
    expect(waitForFunctionCalls).toHaveLength(1);
    expect(waitForFunctionCalls[0]).toContain('widgetReady');
    await r.shutdown();
  });

  test('fails capture when the iframe reports a render error', async () => {
    const r = new Rasterizer({ idleMs: 60_000, launcher: fakePuppeteer() as never });
    renderError = 'widget script failed to load';
    await expect(r.rasterize('http://example/widget/w1?mode=rasterize')).rejects.toThrow(
      'widget render failed: widget script failed to load',
    );
    await r.shutdown();
  });

  test('keeps the base viewport when content fits (no widen)', async () => {
    const r = new Rasterizer({ idleMs: 60_000, launcher: fakePuppeteer() as never });
    reportedContentWidth = WIDGET_VIEWPORT_WIDTH;
    await r.rasterize('http://example/widget/w1?mode=rasterize');
    expect(viewports).toEqual([WIDGET_VIEWPORT_WIDTH]);
    await r.shutdown();
  });

  test('widens the viewport to capture content wider than the base', async () => {
    const r = new Rasterizer({ idleMs: 60_000, launcher: fakePuppeteer() as never });
    reportedContentWidth = 1400;
    await r.rasterize('http://example/widget/w1?mode=rasterize');
    expect(viewports).toEqual([WIDGET_VIEWPORT_WIDTH, 1400]);
    await r.shutdown();
  });

  test('caps the widened viewport at the default maximum width', async () => {
    const r = new Rasterizer({ idleMs: 60_000, launcher: fakePuppeteer() as never });
    reportedContentWidth = 99_999;
    await r.rasterize('http://example/widget/w1?mode=rasterize');
    expect(viewports).toEqual([WIDGET_VIEWPORT_WIDTH, IFRAME_MAX_WIDTH]);
    await r.shutdown();
  });

  test('idle timer closes browser', async () => {
    vi.useFakeTimers();
    const r = new Rasterizer({ idleMs: 50, launcher: fakePuppeteer() as never });
    const rasterizeP = r.rasterize('http://example/widget/w1?mode=rasterize');
    await vi.advanceTimersByTimeAsync(400);
    await rasterizeP;
    expect(closes).toBe(1);
    vi.useRealTimers();
    await r.shutdown();
  });

  test('shutdown is idempotent', async () => {
    const r = new Rasterizer({ idleMs: 60_000, launcher: fakePuppeteer() as never });
    await r.shutdown();
    await r.shutdown();
    expect(closes).toBe(0);
  });

  test('applies per-request layout and time budgets over the renderer defaults', async () => {
    const r = new Rasterizer({ idleMs: 60_000, launcher: fakePuppeteer() as never });
    reportedContentWidth = 99_999;
    await r.rasterize('http://example/map', { viewportWidth: 700, maxWidth: 1200, navigationTimeoutMs: 30_000 });
    expect(viewports).toEqual([700, 1200]);
    expect(navigationTimeout).toBe(30_000);
    await r.shutdown();
  });

  test('loads an HTML document as a data URL and an address object as given', async () => {
    const r = new Rasterizer({ idleMs: 60_000, launcher: fakePuppeteer() as never });
    await r.rasterize({ html: '<p>a b</p>' });
    expect(lastUrl).toBe(`data:text/html;charset=utf-8,${encodeURIComponent('<p>a b</p>')}`);
    await r.rasterize({ url: 'http://example/widget/w3' });
    expect(lastUrl).toBe('http://example/widget/w3');
    await r.shutdown();
  });
});
