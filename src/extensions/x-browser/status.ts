import { assertCapability } from '../../shared/capabilities.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { log } from '../../shared/log.js';
import {
  formatPlaywrightLaunchError,
  formatUnknownError,
  hasXLogin,
  loadPlaywright,
  openXBrowserSession,
  type PlaywrightModule,
  type PlaywrightPage,
  type XBrowserSession,
} from './session.js';
import { xBrowserEnv, xBrowserSetting } from './runtime-env.js';
import {
  collectTweetResults,
  extractAuthorName,
  extractMediaUrls,
  quotedTweetResult,
  tweetFromResult,
  type XTweet,
} from './tweet.js';

export type XStatusResult =
  | { ok: true; url: string; title: string; content: string }
  | { ok: false; url: string; reason: 'login-expired' | 'failed'; error: string };

export interface FetchXStatusesOptions {
  budgetMs: number;
  env?: NodeJS.ProcessEnv;
  playwright?: PlaywrightModule;
  entryPoint: string;
}

const STATUS_ID_RE = /\/status\/(\d+)/;
const LOGIN_PATH_RE = /^https:\/\/(?:x|twitter)\.com\/(?:i\/flow\/)?login\b/;
const MAX_THREAD_TWEETS = 25;

export function isXBrowserLoginConfigured(env?: NodeJS.ProcessEnv): boolean {
  const read = (key: string): string | undefined => (env ? env[key] : xBrowserSetting(key));
  return Boolean(read('NANOCLAW_X_STORAGE_STATE')?.trim() || read('NANOCLAW_X_USER_DATA_DIR')?.trim());
}

let queue: Promise<unknown> = Promise.resolve();

export function fetchXStatuses(urls: string[], options: FetchXStatusesOptions): Promise<XStatusResult[]> {
  const run = queue.then(() => fetchSerially(urls, options));
  queue = run.catch(() => undefined);
  return run;
}

async function fetchSerially(urls: string[], options: FetchXStatusesOptions): Promise<XStatusResult[]> {
  assertCapability('x_scrape', { entryPoint: options.entryPoint, operation: `read ${urls.length} X post(s)` });
  const deadline = Date.now() + options.budgetMs;
  const env = options.env ?? xBrowserEnv();

  let session: XBrowserSession;
  try {
    session = await openXBrowserSession(options.playwright ?? (await loadPlaywright()), env);
  } catch (error) {
    const message = formatPlaywrightLaunchError(error).message;
    return urls.map((url) => ({ ok: false, url, reason: 'failed', error: message }));
  }

  const results: XStatusResult[] = [];
  try {
    for (const url of urls) {
      const remaining = deadline - Date.now();
      if (remaining < 1_000) {
        results.push({ ok: false, url, reason: 'failed', error: 'time budget exhausted before this URL' });
        continue;
      }
      const result = await fetchOne(session, url, remaining);
      results.push(result);
      if (!result.ok && result.reason === 'login-expired') {
        for (const rest of urls.slice(results.length)) results.push({ ...result, url: rest });
        break;
      }
    }
  } finally {
    await session.close().catch((error: unknown) => {
      log.warn('x-browser: closing the session failed', { err: formatUnknownError(error) });
    });
  }

  const expired = results.find((result) => !result.ok && result.reason === 'login-expired');
  if (expired && !expired.ok) {
    recordRuntimeEvent({
      severity: 'warn',
      summary: 'X login expired; rerun scripts/x-auth-sync.ts on the Mac',
      detail: {
        kind: 'x-auth.session-expired',
        entryPoint: options.entryPoint,
        url: expired.url,
        error: expired.error,
        affectedUrls: urls.length,
      },
    });
  }
  return results;
}

async function fetchOne(session: XBrowserSession, url: string, timeoutMs: number): Promise<XStatusResult> {
  const id = STATUS_ID_RE.exec(url)?.[1];
  if (!id) return { ok: false, url, reason: 'failed', error: 'not an X status URL' };

  const page = await session.context.newPage();
  try {
    return await readStatusPage(session, page, url, id, timeoutMs);
  } catch (error) {
    return { ok: false, url, reason: 'failed', error: formatUnknownError(error) };
  } finally {
    await page.close?.().catch(() => undefined);
  }
}

async function readStatusPage(
  session: XBrowserSession,
  page: PlaywrightPage,
  url: string,
  id: string,
  timeoutMs: number,
): Promise<XStatusResult> {
  if (!page.waitForResponse) throw new Error('browser page cannot wait for responses');
  const detail = page
    .waitForResponse((response) => /\/i\/api\/graphql\/[^/]+\/TweetDetail\b/.test(response.url()), {
      timeout: timeoutMs,
    })
    .then(
      (response) => ({ response }),
      (error: unknown) => ({ error }),
    );

  await page.goto(`https://x.com/i/status/${id}`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  const outcome = await detail;

  if (await isLoggedOut(session, page, 'response' in outcome ? outcome.response.status?.() : undefined)) {
    return {
      ok: false,
      url,
      reason: 'login-expired',
      error: `X did not accept the stored login (landed on ${page.url?.() ?? 'unknown'})`,
    };
  }
  if (!('response' in outcome)) {
    return {
      ok: false,
      url,
      reason: 'failed',
      error: `TweetDetail response not observed: ${formatUnknownError(outcome.error)}`,
    };
  }
  const status = outcome.response.status?.();
  if (status !== undefined && status >= 400) {
    return { ok: false, url, reason: 'failed', error: `TweetDetail returned HTTP ${status}` };
  }

  const rendered = renderTweetDetail(await outcome.response.json(), id);
  if (!rendered) return { ok: false, url, reason: 'failed', error: `post ${id} not found in TweetDetail response` };
  return { ok: true, url, ...rendered };
}

async function isLoggedOut(
  session: XBrowserSession,
  page: PlaywrightPage,
  status: number | undefined,
): Promise<boolean> {
  if (LOGIN_PATH_RE.test(page.url?.() ?? '')) return true;
  if (status === 401) return true;
  const state = await session.context.storageState?.();
  return state ? !hasXLogin(state) : false;
}

export function renderTweetDetail(payload: unknown, id: string): { title: string; content: string } | null {
  const results = collectTweetResults(payload);
  const focalIndex = results.findIndex((result) => tweetFromResult(result)?.id === id);
  if (focalIndex < 0) return null;
  const focal = results[focalIndex];
  const focalTweet = tweetFromResult(focal)!;

  const seen = new Set<string>();
  const unique = (list: Record<string, unknown>[]) =>
    list.filter((result) => {
      const tweetId = tweetFromResult(result)?.id;
      if (!tweetId || seen.has(tweetId)) return false;
      seen.add(tweetId);
      return true;
    });

  seen.add(id);
  const above = unique(results.slice(0, focalIndex));
  const chain = new Set([id]);
  const continuation = unique(
    results.slice(focalIndex + 1).filter((result) => {
      const tweet = tweetFromResult(result);
      if (!tweet || tweet.author !== focalTweet.author || !tweet.in_reply_to_id || !chain.has(tweet.in_reply_to_id)) {
        return false;
      }
      chain.add(tweet.id);
      return true;
    }),
  );

  const sections: string[] = [];
  if (above.length > 0) {
    sections.push('## Reply chain above', ...above.slice(-MAX_THREAD_TWEETS).map(renderTweet));
  }
  sections.push('## Post', renderTweet(focal));
  if (continuation.length > 0) {
    sections.push('## Author continuation', ...continuation.slice(0, MAX_THREAD_TWEETS).map(renderTweet));
  }

  const firstLine = focalTweet.text.replace(/\s+/g, ' ').trim();
  return {
    title: `@${focalTweet.author ?? 'unknown'}: ${firstLine.length > 80 ? `${firstLine.slice(0, 80)}…` : firstLine}`,
    content: sections.join('\n\n'),
  };
}

function renderTweet(result: Record<string, unknown>): string {
  const tweet = tweetFromResult(result)!;
  const lines = [heading(tweet, extractAuthorName(result)), '', tweet.text];

  const quoted = quotedTweetResult(result);
  const quotedTweet = quoted ? tweetFromResult(quoted) : null;
  if (quoted && quotedTweet) {
    lines.push(
      '',
      `> Quoting ${heading(quotedTweet, extractAuthorName(quoted))}`,
      ...quotedTweet.text.split('\n').map((line) => `> ${line}`),
    );
  }

  const links = tweet.urls ?? [];
  if (links.length > 0) lines.push('', `Links: ${links.join(' ')}`);
  const media = extractMediaUrls(result);
  if (media.length > 0) lines.push('', `Media: ${media.join(' ')}`);
  return lines.join('\n');
}

function heading(tweet: XTweet, name: string | null): string {
  const handle = tweet.author ? `@${tweet.author}` : '@unknown';
  const permalink = tweet.author
    ? `https://x.com/${tweet.author}/status/${tweet.id}`
    : `https://x.com/i/status/${tweet.id}`;
  return `${name ? `${name} ` : ''}${handle} · ${tweet.created_at} · ${permalink}`;
}
