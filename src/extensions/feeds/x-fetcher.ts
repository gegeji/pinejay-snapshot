import type Database from 'better-sqlite3';

import { assertCapability } from '../../shared/capabilities.js';
import {
  formatPlaywrightLaunchError,
  formatUnknownError,
  loadPlaywright,
  openXBrowserSession,
  parsePositiveIntEnv,
  type PlaywrightPage,
  type PlaywrightResponse,
  type XBrowserSession,
} from '../x-browser/session.js';
import { xBrowserEnv, xBrowserSetting } from '../x-browser/runtime-env.js';
import { collectTimelineEntries, extractTweet, isRecord, type XTweet } from '../x-browser/tweet.js';
import { recordFetchFailure, recordFetchSuccess } from './backoff.js';
import { readFeedSource, upsertItems } from './queries.js';

export type XSourceKind = 'x_home' | 'x_user' | 'x_list';

export type FetchXRunnerOptions = {
  kind: XSourceKind;
  identifier: string;
  cursor?: string;
};

export type FetchXTweet = XTweet;

export type FetchXRunnerResult = {
  cursor: string | null;
  tweets: FetchXTweet[];
};

export type FetchXRunner = (opts: FetchXRunnerOptions) => Promise<FetchXRunnerResult>;

export type FetchXSourceOptions = {
  runner?: FetchXRunner;
};

export type FetchXSourceResult = {
  inserted: number;
  cursor: string | null;
};

type FeedStateCursorRow = {
  last_cursor: string | null;
};

type TimelinePage = {
  cursor: string | null;
  tweets: FetchXTweet[];
};

type TimelinePageWithCursorKind = TimelinePage & {
  cursorKind: 'bottom' | 'high_water' | null;
  sawTweetEntries: boolean;
};

export type XTimelineCapture = {
  handleResponse(response: PlaywrightResponse): void;
  settle(): Promise<void>;
  observedResponseCount(): number;
  result(): FetchXRunnerResult;
};

export const defaultXGraphQLRunner: FetchXRunner = async (opts) => {
  const playwright = await loadPlaywright();
  let session: XBrowserSession;
  try {
    session = await openXBrowserSession(playwright, xBrowserEnv());
  } catch (error) {
    throw formatPlaywrightLaunchError(error);
  }

  try {
    const context = session.context;
    const page = await context.newPage();
    try {
      return await collectXTimelineWithPage(page, opts);
    } finally {
      await page.close?.();
    }
  } finally {
    await session.close();
  }
};

export async function fetchXSource(
  db: Database.Database,
  source_id: number,
  opts: FetchXSourceOptions = {},
): Promise<FetchXSourceResult> {
  if (!opts.runner) {
    assertCapability('x_scrape', { entryPoint: 'feeds.x-fetcher', operation: `fetch feed source ${source_id}` });
  }
  const source = readFeedSource(db, source_id);
  const runner = opts.runner ?? defaultXGraphQLRunner;

  try {
    if (!isXSourceKind(source.kind)) {
      throw new Error(`Unsupported X feed source kind: ${source.kind}`);
    }

    const result = await runner({
      kind: source.kind,
      identifier: source.identifier,
      cursor: readLastCursor(db, source_id) ?? undefined,
    });
    const fetchedAt = new Date().toISOString();
    const inserted = upsertItems(
      db,
      source_id,
      result.tweets.map((tweet) => ({
        external_id: tweet.id,
        body: tweet.text,
        url: tweet.url ?? `https://x.com/i/status/${tweet.id}`,
        author: tweet.author ?? null,
        posted_at: tweet.created_at,
        fetched_at: fetchedAt,
        is_retweet: tweet.is_retweet ?? null,
        is_reply: tweet.is_reply ?? null,
        linked_urls: tweet.urls ?? null,
      })),
    );

    recordFetchSuccess(db, source_id, result.cursor);
    return { inserted, cursor: result.cursor };
  } catch (error) {
    recordFetchFailure(db, source_id, error);
    throw error;
  }
}

function readLastCursor(db: Database.Database, source_id: number): string | null {
  const row = db.prepare('SELECT last_cursor FROM feed_state WHERE source_id = ?').get(source_id) as
    FeedStateCursorRow | undefined;

  return row?.last_cursor ?? null;
}

function isXSourceKind(kind: string): kind is XSourceKind {
  return kind === 'x_home' || kind === 'x_user' || kind === 'x_list';
}

export async function collectXTimelineWithPage(
  page: PlaywrightPage,
  opts: FetchXRunnerOptions,
): Promise<FetchXRunnerResult> {
  const capture = createXTimelineCapture(opts.cursor);

  page.on('response', (response) => capture.handleResponse(response));

  await page.goto(sourceUrl(opts), {
    waitUntil: 'domcontentloaded',
    timeout: parsePositiveIntEnv(xBrowserSetting('NANOCLAW_X_TIMEOUT_MS'), 30_000),
  });
  await waitForInitialTimelineResponse(page, capture);
  await capture.settle();

  for (let i = 0; i < parsePositiveIntEnv(xBrowserSetting('NANOCLAW_X_MAX_SCROLLS'), 6); i++) {
    await page.mouse.wheel(0, 1600);
    await page.waitForTimeout(750);
    await capture.settle();
  }

  return capture.result();
}

async function waitForInitialTimelineResponse(page: PlaywrightPage, capture: XTimelineCapture): Promise<void> {
  if (capture.observedResponseCount() > 0 || !page.waitForResponse) {
    return;
  }

  await page
    .waitForResponse((response) => isXTimelineGraphQLResponse(response.url()), {
      timeout: parsePositiveIntEnv(xBrowserSetting('NANOCLAW_X_INITIAL_RESPONSE_TIMEOUT_MS'), 15_000),
    })
    .catch(() => undefined);
}

function sourceUrl(opts: FetchXRunnerOptions): string {
  if (opts.kind === 'x_home') {
    if (opts.identifier !== 'home') {
      throw new Error('X home source identifier must be "home"');
    }
    return 'https://x.com/home';
  }

  if (opts.kind === 'x_user') {
    const username = opts.identifier.trim().replace(/^@+/, '');
    if (!username) throw new Error('X user source identifier is empty');
    return `https://x.com/${encodeURIComponent(username)}`;
  }

  const listId = opts.identifier.trim();
  if (!listId) throw new Error('X list source identifier is empty');
  return `https://x.com/i/lists/${encodeURIComponent(listId)}`;
}

function isXTimelineGraphQLResponse(url: string): boolean {
  if (!url.includes('/i/api/graphql/')) {
    return false;
  }

  return /(?:UserTweets|UserTweetsAndReplies|ListLatestTweetsTimeline|ListTweetsTimeline|HomeTimeline|HomeLatestTimeline)/.test(
    url,
  );
}

export function createXTimelineCapture(previousCursor: string | undefined): XTimelineCapture {
  const pendingResponses: Array<Promise<void>> = [];
  const pages: TimelinePageWithCursorKind[] = [];
  const parseFailures: string[] = [];
  let matchingResponses = 0;

  return {
    handleResponse(response) {
      if (!isXTimelineGraphQLResponse(response.url())) {
        return;
      }

      matchingResponses += 1;
      pendingResponses.push(
        response
          .json()
          .then((payload) => {
            const pageResult = extractXTimelinePageInternal(payload, previousCursor);
            if (pageResult.cursorKind === 'high_water' || pageResult.tweets.length > 0 || pageResult.sawTweetEntries) {
              pages.push(pageResult);
            }
          })
          .catch((error: unknown) => {
            parseFailures.push(formatUnknownError(error));
          }),
      );
    },
    async settle() {
      while (pendingResponses.length > 0) {
        await Promise.allSettled(pendingResponses.splice(0));
      }
    },
    observedResponseCount() {
      return matchingResponses;
    },
    result() {
      if (matchingResponses === 0) {
        throw new Error('X GraphQL timeline response was not observed');
      }
      if (pages.length === 0) {
        const reason =
          parseFailures.length > 0
            ? Array.from(new Set(parseFailures)).join('; ')
            : `${matchingResponses} matching response(s) yielded no tweets, high-water cursor, or pre-filter tweet entries`;
        throw new Error(`X GraphQL timeline responses were not usable: ${reason}`);
      }

      return mergeTimelinePages(pages, previousCursor);
    },
  };
}

function mergeTimelinePages(
  pages: TimelinePageWithCursorKind[],
  previousCursor: string | undefined,
): FetchXRunnerResult {
  const tweetsById = new Map<string, FetchXTweet>();

  for (const page of pages) {
    for (const tweet of page.tweets) {
      if (!tweetsById.has(tweet.id)) {
        tweetsById.set(tweet.id, tweet);
      }
    }
  }

  const tweets = Array.from(tweetsById.values());
  return {
    cursor: newestTweetId(tweets) ?? previousCursor ?? null,
    tweets,
  };
}

export function extractXTimelinePage(payload: unknown, highWaterCursor?: string): TimelinePage {
  const { cursor, tweets } = extractXTimelinePageInternal(payload, highWaterCursor);
  return { cursor, tweets };
}

function extractXTimelinePageInternal(payload: unknown, highWaterCursor?: string): TimelinePageWithCursorKind {
  const entries = collectTimelineEntries(payload);
  const bottomCursor = firstNonNull(entries.map((entry) => extractBottomCursor(entry)));
  const tweets = dedupeTweets(entries.map((entry) => extractTweet(entry)).filter((tweet) => tweet !== null));
  const filteredTweets = filterByHighWater(tweets, highWaterCursor);
  const newestSeenTweetId = newestTweetId(filteredTweets);

  return {
    cursor: newestSeenTweetId ?? highWaterCursor ?? null,
    cursorKind: newestSeenTweetId ? 'high_water' : bottomCursor ? 'bottom' : null,
    sawTweetEntries: tweets.length > 0,
    tweets: filteredTweets,
  };
}

function extractBottomCursor(entry: unknown): string | null {
  if (!isRecord(entry)) return null;
  const entryId = typeof entry.entryId === 'string' ? entry.entryId.toLowerCase() : '';
  if (!entryId.includes('cursor-bottom')) {
    return findCursorValue(entry, false);
  }

  return findCursorValue(entry, true);
}

function findCursorValue(value: unknown, acceptWithoutType: boolean): string | null {
  if (!isRecord(value)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = findCursorValue(item, acceptWithoutType);
        if (found) return found;
      }
    }
    return null;
  }

  const cursorType = typeof value.cursorType === 'string' ? value.cursorType.toLowerCase() : '';
  if (typeof value.value === 'string' && (cursorType === 'bottom' || acceptWithoutType)) {
    return value.value;
  }

  for (const child of Object.values(value)) {
    const found = findCursorValue(child, acceptWithoutType);
    if (found) return found;
  }
  return null;
}

function filterByHighWater(tweets: FetchXTweet[], highWaterCursor: string | undefined): FetchXTweet[] {
  const highWater = parseNumericCursor(highWaterCursor);
  if (highWater === null) {
    return tweets;
  }

  return tweets.filter((tweet) => {
    const id = parseNumericCursor(tweet.id);
    return id === null || id > highWater;
  });
}

function newestTweetId(tweets: FetchXTweet[]): string | null {
  let newest: bigint | null = null;
  let newestId: string | null = null;

  for (const tweet of tweets) {
    const id = parseNumericCursor(tweet.id);
    if (id !== null && (newest === null || id > newest)) {
      newest = id;
      newestId = tweet.id;
    }
  }

  return newestId;
}

function dedupeTweets(tweets: FetchXTweet[]): FetchXTweet[] {
  const seen = new Set<string>();
  return tweets.filter((tweet) => {
    if (seen.has(tweet.id)) return false;
    seen.add(tweet.id);
    return true;
  });
}

function parseNumericCursor(value: string | undefined): bigint | null {
  if (!value || !/^\d+$/.test(value)) {
    return null;
  }
  return BigInt(value);
}

function firstNonNull<T>(values: Array<T | null>): T | null {
  for (const value of values) {
    if (value !== null) return value;
  }
  return null;
}
