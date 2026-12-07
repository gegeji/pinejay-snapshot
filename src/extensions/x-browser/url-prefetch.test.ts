import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { parseWechatHtml, _internals } from './url-prefetch.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { xBrowserSettings } from './runtime-env.js';

xBrowserSettings.set(hostExtensionSettings);

describe('parseWechatHtml', () => {
  it('extracts title and body from a typical 公众号 article', () => {
    const html = `
      <h1 id="activity-name">  Hello &amp; World  </h1>
      <div id="js_content">
        <p>第一段：这是一段较长的正文，用来满足 20 字符门槛。</p>
        <p>第二段：第二段内容，也用来确保 cleaned body 足够长。</p>
      </div>
    `;
    const got = parseWechatHtml('https://mp.weixin.qq.com/s/abc', html);
    expect(got).not.toBeNull();
    expect(got!.title).toBe('Hello & World');
    expect(got!.content).toContain('第一段');
    expect(got!.content).toContain('第二段');
    expect(got!.source).toBe('wechat_ua');
  });

  it('returns null when js_content is missing', () => {
    expect(parseWechatHtml('https://mp.weixin.qq.com/s/x', '<html></html>')).toBeNull();
  });

  it('returns null when body is shorter than 20 chars after extraction', () => {
    const html = `<div id="js_content">短</div>`;
    expect(parseWechatHtml('https://mp.weixin.qq.com/s/y', html)).toBeNull();
  });

  it('truncates content over MAX_CONTENT_CHARS', () => {
    const long = '甲'.repeat(15_000);
    const html = `<div id="js_content"><p>${long}</p></div>`;
    const got = parseWechatHtml('https://mp.weixin.qq.com/s/z', html);
    expect(got).not.toBeNull();
    expect(got!.content.length).toBeLessThanOrEqual(10_050);
    expect(got!.content).toContain('[…truncated]');
  });
});

describe('extractUrls', () => {
  it('extracts X and twitter.com status URLs', () => {
    const text = `see https://x.com/lidangzzz/status/123 and https://twitter.com/u/status/456`;
    const { x } = _internals.extractUrls(text);
    expect(x).toEqual(['https://x.com/lidangzzz/status/123', 'https://twitter.com/u/status/456']);
  });

  it('extracts WeChat 公众号 URLs', () => {
    const text = `link: https://mp.weixin.qq.com/s/abcdEFG_123?foo=bar`;
    const { wechat } = _internals.extractUrls(text);
    expect(wechat).toEqual(['https://mp.weixin.qq.com/s/abcdEFG_123?foo=bar']);
  });

  it('dedupes within source and caps at 3', () => {
    const xs = Array.from({ length: 5 }, (_, i) => `https://x.com/u/status/${i}`).join(' ');
    const text = `${xs} ${xs}`;
    const { x } = _internals.extractUrls(text);
    expect(x).toHaveLength(3);
    expect(new Set(x).size).toBe(3);
  });
});

describe('prefetchUrls', () => {
  let dnsSpy: ReturnType<typeof vi.spyOn> | null = null;

  beforeEach(async () => {
    const dnsModule = await import('node:dns/promises');
    dnsSpy = vi.spyOn(dnsModule.default, 'lookup').mockResolvedValue([{ address: '192.0.2.34', family: 4 }] as never);

    vi.stubGlobal('fetch', (url: string | URL) => {
      const s = url.toString();
      if (s.startsWith('https://r.jina.ai/')) {
        return Promise.resolve(new Response('# Title\n\nbody markdown', { status: 200 }));
      }
      if (s.startsWith('https://mp.weixin.qq.com/')) {
        return Promise.resolve(
          new Response(
            `<h1 id="activity-name">WX Title</h1><div id="js_content"><p>body content here longer than twenty chars total</p></div>`,
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response('', { status: 404 }));
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    dnsSpy?.mockRestore();
    dnsSpy = null;
  });

  it('returns one item per successful URL', async () => {
    const { prefetchUrls } = await import('./url-prefetch.js');
    const got = await prefetchUrls('a https://x.com/u/status/1 b https://mp.weixin.qq.com/s/abc');
    expect(got).toHaveLength(2);
    expect(got.find((g) => g.source === 'jina')).toBeDefined();
    expect(got.find((g) => g.source === 'wechat_ua')).toBeDefined();
  });

  it('returns [] when no matching URLs', async () => {
    const { prefetchUrls } = await import('./url-prefetch.js');
    expect(await prefetchUrls('plain message no url')).toEqual([]);
  });

  it('skips failed fetches without throwing (allSettled semantics)', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('', { status: 500 })));
    const { prefetchUrls } = await import('./url-prefetch.js');
    expect(await prefetchUrls('https://x.com/u/status/1')).toEqual([]);
  });
});

describe('prefetchUrls with the logged-in X browser', () => {
  let dnsSpy: ReturnType<typeof vi.spyOn> | null = null;

  beforeEach(async () => {
    const dnsModule = await import('node:dns/promises');
    dnsSpy = vi.spyOn(dnsModule.default, 'lookup').mockResolvedValue([{ address: '192.0.2.34', family: 4 }] as never);
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('# Jina\n\njina body', { status: 200 })));
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock('./status.js');
    vi.doUnmock('../../shared/capabilities.js');
    dnsSpy?.mockRestore();
    dnsSpy = null;
  });

  async function loadWith(results: Array<Record<string, unknown>>) {
    const fetchXStatuses = vi.fn().mockResolvedValue(results);
    vi.doMock('./status.js', () => ({ isXBrowserLoginConfigured: () => true, fetchXStatuses }));
    const { prefetchUrls } = await import('./url-prefetch.js');
    return { prefetchUrls, fetchXStatuses };
  }

  it('uses the browser result when the post was read', async () => {
    const url = 'https://x.com/u/status/1';
    const { prefetchUrls, fetchXStatuses } = await loadWith([
      { ok: true, url, title: '@u: hi', content: '## Post\n\nhi' },
    ]);
    expect(await prefetchUrls(`see ${url}`)).toEqual([
      { url, title: '@u: hi', content: '## Post\n\nhi', source: 'x_browser' },
    ]);
    expect(fetchXStatuses).toHaveBeenCalledWith([url], expect.objectContaining({ entryPoint: 'url-prefetch' }));
  });

  it('uses only Jina when the deployment does not provide x_scrape', async () => {
    vi.doMock('../../shared/capabilities.js', () => ({ isCapabilityAvailable: () => false }));
    const url = 'https://x.com/u/status/1';
    const { prefetchUrls, fetchXStatuses } = await loadWith([]);
    expect(await prefetchUrls(url)).toEqual([expect.objectContaining({ url, source: 'jina' })]);
    expect(fetchXStatuses).not.toHaveBeenCalled();
  });

  it('falls back to Jina for a post the browser could not read', async () => {
    const url = 'https://x.com/u/status/1';
    const { prefetchUrls } = await loadWith([{ ok: false, url, reason: 'failed', error: 'timeout' }]);
    expect(await prefetchUrls(url)).toEqual([expect.objectContaining({ url, source: 'jina' })]);
  });
});
