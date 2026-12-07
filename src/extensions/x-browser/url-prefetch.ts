import { isCapabilityAvailable } from '../../shared/capabilities.js';
import { log } from '../../shared/log.js';
import { safeFetch } from '../../shared/util/safe-fetch.js';
import { fetchXStatuses, isXBrowserLoginConfigured } from './status.js';

const FETCH_TIMEOUT_MS = 12_000;
const X_BROWSER_BUDGET_MS = 25_000;
const MAX_CONTENT_CHARS = 10_000;
const MAX_URLS_PER_SOURCE = 3;

const X_URL_RE = /https?:\/\/(?:(?:www\.)?(?:twitter|x)\.com)\/[A-Za-z0-9_]+\/status\/\d+/g;
const WECHAT_URL_RE = /https?:\/\/mp\.weixin\.qq\.com\/s[/?][^\s)>\]]+/g;

const WECHAT_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1 MicroMessenger/8.0.40';

const JINA_BASE = 'https://r.jina.ai/';

import type { PrefetchedContent } from '../../shared/types.js';

export type { PrefetchedContent };

function uniqueCap<T extends string>(arr: T[], cap: number): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const u of arr) {
    if (seen.has(u)) continue;
    seen.add(u);
    out.push(u);
    if (out.length >= cap) break;
  }
  return out;
}

function extractUrls(text: string): { x: string[]; wechat: string[] } {
  const x = uniqueCap(
    [...text.matchAll(X_URL_RE)].map((m) => m[0]),
    MAX_URLS_PER_SOURCE,
  );
  const wechat = uniqueCap(
    [...text.matchAll(WECHAT_URL_RE)].map((m) => m[0]),
    MAX_URLS_PER_SOURCE,
  );
  return { x, wechat };
}

export async function prefetchUrls(text: string): Promise<PrefetchedContent[]> {
  const { x, wechat } = extractUrls(text);
  if (x.length === 0 && wechat.length === 0) return [];

  const tasks: Promise<PrefetchedContent | null>[] = [
    ...(await fetchXWithFallback(x)),
    ...wechat.map((url) => fetchWechat(url)),
  ];
  const results = await Promise.allSettled(tasks);
  return results
    .filter((r): r is PromiseFulfilledResult<PrefetchedContent | null> => r.status === 'fulfilled' && r.value !== null)
    .map((r) => r.value!);
}

async function fetchXWithFallback(urls: string[]): Promise<Promise<PrefetchedContent | null>[]> {
  if (urls.length === 0) return [];
  if (!isCapabilityAvailable('x_scrape') || !isXBrowserLoginConfigured()) {
    return urls.map((url) => fetchViaJina(url));
  }
  const results = await fetchXStatuses(urls, { budgetMs: X_BROWSER_BUDGET_MS, entryPoint: 'url-prefetch' }).catch(
    (err: unknown) => {
      log.warn('X browser prefetch failed', { err });
      return [];
    },
  );
  return urls.map((url) => {
    const result = results.find((item) => item.url === url);
    if (result?.ok) {
      const content =
        result.content.length > MAX_CONTENT_CHARS
          ? result.content.slice(0, MAX_CONTENT_CHARS) + '\n[…truncated]'
          : result.content;
      return Promise.resolve({ url, title: result.title, content, source: 'x_browser' as const });
    }
    if (result) log.info('X browser prefetch fell back to Jina', { url, reason: result.reason, error: result.error });
    return fetchViaJina(url);
  });
}

async function fetchViaJina(url: string): Promise<PrefetchedContent | null> {
  try {
    const res = await safeFetch(`${JINA_BASE}${url}`, {
      headers: { Accept: 'text/markdown' },
      timeoutMs: FETCH_TIMEOUT_MS,
    });
    if (!res.ok) {
      log.debug('Jina prefetch failed', { url, status: res.status });
      return null;
    }
    let text = await res.text();
    if (text.length > MAX_CONTENT_CHARS) {
      text = text.slice(0, MAX_CONTENT_CHARS) + '\n[…truncated]';
    }
    const titleMatch = text.match(/^#\s+(.+)$/m);
    return {
      url,
      title: titleMatch?.[1]?.trim(),
      content: text,
      source: 'jina',
    };
  } catch (err) {
    log.debug('Jina prefetch error', { url, err });
    return null;
  }
}

async function fetchWechat(url: string): Promise<PrefetchedContent | null> {
  try {
    const res = await safeFetch(url, {
      headers: { 'User-Agent': WECHAT_UA },
      timeoutMs: FETCH_TIMEOUT_MS,
    });
    if (!res.ok) {
      log.debug('WeChat prefetch failed', { url, status: res.status });
      return null;
    }
    return parseWechatHtml(url, await res.text());
  } catch (err) {
    log.debug('WeChat prefetch error', { url, err });
    return null;
  }
}

export function parseWechatHtml(url: string, html: string): PrefetchedContent | null {
  const titleMatch = html.match(/id\s*=\s*["']activity-name["'][^>]*>([\s\S]*?)<\//);
  const title = titleMatch?.[1]
    ?.replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .trim();

  const bodyStartMatch = html.match(/id\s*=\s*["']js_content["'][^>]*>/);
  if (!bodyStartMatch || bodyStartMatch.index === undefined) {
    log.debug('WeChat HTML: could not find js_content', { url });
    return null;
  }
  const contentStart = bodyStartMatch.index + bodyStartMatch[0].length;
  const remaining = html.slice(contentStart);

  let depth = 1;
  let endIdx = 0;
  const tags: Array<{ pos: number; isOpen: boolean }> = [];
  let m: RegExpExecArray | null;
  const divOpenRe = /<div[\s>]/gi;
  const divCloseRe = /<\/div>/gi;
  while ((m = divOpenRe.exec(remaining)) !== null) tags.push({ pos: m.index, isOpen: true });
  while ((m = divCloseRe.exec(remaining)) !== null) tags.push({ pos: m.index, isOpen: false });
  tags.sort((a, b) => a.pos - b.pos);
  for (const tag of tags) {
    if (tag.isOpen) depth++;
    else depth--;
    if (depth === 0) {
      endIdx = tag.pos;
      break;
    }
  }
  const bodyHtml = endIdx > 0 ? remaining.slice(0, endIdx) : remaining.slice(0, 50_000);
  if (!bodyHtml.trim()) return null;

  let body = bodyHtml
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!body || body.length < 20) return null;

  if (body.length > MAX_CONTENT_CHARS) {
    body = body.slice(0, MAX_CONTENT_CHARS) + '\n[…truncated]';
  }
  return { url, title: title || undefined, content: body, source: 'wechat_ua' };
}

export const _internals = { extractUrls };
