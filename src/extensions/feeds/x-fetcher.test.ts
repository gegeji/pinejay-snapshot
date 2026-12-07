import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const capabilityState = vi.hoisted(() => ({ unavailable: new Set<string>(), recordRuntimeEvent: vi.fn() }));
vi.mock('../../shared/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/config.js')>()),
  UNAVAILABLE_CAPABILITIES: capabilityState.unavailable,
}));
vi.mock('../../shared/db/runtime-events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/db/runtime-events.js')>()),
  recordRuntimeEvent: capabilityState.recordRuntimeEvent,
}));

import { CapabilityUnavailableError } from '../../shared/capabilities.js';
import { recordFetchSuccess } from './backoff.js';
import { closeFeedDb, openFeedDb } from './db.js';
import { insertSource } from './queries.js';
import {
  collectXTimelineWithPage,
  createXTimelineCapture,
  extractXTimelinePage,
  fetchXSource,
  type FetchXRunner,
} from './x-fetcher.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { xBrowserSettings } from '../x-browser/runtime-env.js';

xBrowserSettings.set(hostExtensionSettings);

let tmpDir: string;
let dbPath: string;
let db: ReturnType<typeof openFeedDb>;

const NOW = new Date('2026-05-08T12:00:00.000Z');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-x-'));
  dbPath = path.join(tmpDir, 'feed.db');
  db = openFeedDb(dbPath);
});

afterEach(() => {
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.useRealTimers();
});

function stateRow(sourceId: number): Record<string, unknown> {
  return db.prepare('SELECT * FROM feed_state WHERE source_id = ?').get(sourceId) as Record<string, unknown>;
}

function itemRows(sourceId: number): Array<Record<string, unknown>> {
  return db.prepare('SELECT * FROM feed_items WHERE source_id = ? ORDER BY external_id ASC').all(sourceId) as Array<
    Record<string, unknown>
  >;
}

describe('fetchXSource', () => {
  it('persists cursor and inserts new tweets', async () => {
    const sourceId = insertSource(db, { kind: 'x_user', identifier: '@karpathy' });
    const runner = vi.fn<FetchXRunner>().mockResolvedValueOnce({
      cursor: 'cursor-a',
      tweets: [
        {
          id: 'tweet-1',
          text: 'tweet A',
          created_at: '2026-05-08T01:00:00.000Z',
          author: 'Andrej',
          urls: ['https://example.test/a'],
        },
        {
          id: 'tweet-2',
          text: 'tweet B',
          created_at: '2026-05-08T02:00:00.000Z',
          url: 'https://x.com/custom/status/tweet-2',
          is_retweet: true,
          is_reply: false,
        },
      ],
    });

    const result = await fetchXSource(db, sourceId, { runner });

    expect(result).toEqual({ inserted: 2, cursor: 'cursor-a' });
    expect(stateRow(sourceId)).toMatchObject({
      last_cursor: 'cursor-a',
      last_fetch_status: 'ok',
      consecutive_fails: 0,
    });
    expect(itemRows(sourceId)).toEqual([
      expect.objectContaining({
        external_id: 'tweet-1',
        body: 'tweet A',
        url: 'https://x.com/i/status/tweet-1',
        author: 'Andrej',
        posted_at: '2026-05-08T01:00:00.000Z',
        fetched_at: NOW.toISOString(),
        is_retweet: null,
        is_reply: null,
        linked_urls: JSON.stringify(['https://example.test/a']),
      }),
      expect.objectContaining({
        external_id: 'tweet-2',
        body: 'tweet B',
        url: 'https://x.com/custom/status/tweet-2',
        posted_at: '2026-05-08T02:00:00.000Z',
        fetched_at: NOW.toISOString(),
        is_retweet: 1,
        is_reply: 0,
      }),
    ]);
  });

  it('passes previous last_cursor to runner on subsequent fetch', async () => {
    const sourceId = insertSource(db, { kind: 'x_user', identifier: '@karpathy' });
    recordFetchSuccess(db, sourceId, 'prev-cursor');
    const runner = vi.fn<FetchXRunner>().mockResolvedValueOnce({ cursor: 'next-cursor', tweets: [] });

    await fetchXSource(db, sourceId, { runner });

    expect(runner).toHaveBeenCalledWith({
      kind: 'x_user',
      identifier: '@karpathy',
      cursor: 'prev-cursor',
    });
  });

  it('runner error increments consecutive_fails and sets retry', async () => {
    const sourceId = insertSource(db, { kind: 'x_user', identifier: '@karpathy' });
    const runner = vi.fn<FetchXRunner>().mockRejectedValueOnce(new Error('rate limited'));

    await expect(fetchXSource(db, sourceId, { runner })).rejects.toThrow('rate limited');

    expect(stateRow(sourceId)).toMatchObject({
      last_fetch_status: 'retry',
      last_fetch_error: 'rate limited',
      consecutive_fails: 1,
      next_fetch_at: new Date(NOW.getTime() + 12 * 60_000).toISOString(),
    });
  });

  it('duplicate tweets return inserted count 0 on replay', async () => {
    const sourceId = insertSource(db, { kind: 'x_user', identifier: '@karpathy' });
    const tweet = {
      id: 'tweet-1',
      text: 'tweet A',
      created_at: '2026-05-08T01:00:00.000Z',
    };
    const runner = vi
      .fn<FetchXRunner>()
      .mockResolvedValueOnce({ cursor: 'cursor-a', tweets: [tweet] })
      .mockResolvedValueOnce({ cursor: 'cursor-b', tweets: [tweet] });

    expect(await fetchXSource(db, sourceId, { runner })).toEqual({ inserted: 1, cursor: 'cursor-a' });
    expect(await fetchXSource(db, sourceId, { runner })).toEqual({ inserted: 0, cursor: 'cursor-b' });
    expect(itemRows(sourceId)).toHaveLength(1);
  });

  it('x_list sources pass kind and identifier correctly', async () => {
    const sourceId = insertSource(db, { kind: 'x_list', identifier: '123456789' });
    const runner = vi.fn<FetchXRunner>().mockResolvedValueOnce({ cursor: 'list-cursor', tweets: [] });

    await fetchXSource(db, sourceId, { runner });

    expect(runner).toHaveBeenCalledWith({
      kind: 'x_list',
      identifier: '123456789',
      cursor: undefined,
    });
  });

  it('x_home sources pass kind and stable identifier correctly', async () => {
    const sourceId = insertSource(db, { kind: 'x_home', identifier: 'home' });
    recordFetchSuccess(db, sourceId, 'prev-home-cursor');
    const runner = vi.fn<FetchXRunner>().mockResolvedValueOnce({ cursor: 'home-cursor', tweets: [] });

    await fetchXSource(db, sourceId, { runner });

    expect(runner).toHaveBeenCalledWith({
      kind: 'x_home',
      identifier: 'home',
      cursor: 'prev-home-cursor',
    });
  });

  it('rejects unsupported feed source kinds and records fetch failure', async () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/feed.xml' });
    const runner = vi.fn<FetchXRunner>();

    await expect(fetchXSource(db, sourceId, { runner })).rejects.toThrow('Unsupported X feed source kind: rss');

    expect(runner).not.toHaveBeenCalled();
    expect(stateRow(sourceId)).toMatchObject({
      last_fetch_status: 'retry',
      last_fetch_error: 'Unsupported X feed source kind: rss',
      consecutive_fails: 1,
    });
  });

  it('refuses the Playwright runner on a deployment without X scraping and records no failure', async () => {
    const sourceId = insertSource(db, { kind: 'x_user', identifier: '@karpathy' });
    capabilityState.unavailable.add('x_scrape');
    try {
      await expect(fetchXSource(db, sourceId)).rejects.toBeInstanceOf(CapabilityUnavailableError);
      expect(stateRow(sourceId)).toBeUndefined();
      expect(capabilityState.recordRuntimeEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          detail: expect.objectContaining({ capability: 'x_scrape', entryPoint: 'feeds.x-fetcher' }),
        }),
      );
    } finally {
      capabilityState.unavailable.clear();
    }
  });
});

describe('extractXTimelinePage', () => {
  it('extracts tweet entries and returns newest tweet id as durable high-water cursor', () => {
    expect(
      extractXTimelinePage({
        data: {
          user: {
            result: {
              timeline_v2: {
                timeline: {
                  instructions: [
                    {
                      type: 'TimelineAddEntries',
                      entries: [
                        {
                          entryId: 'tweet-1800000000000000002',
                          content: {
                            itemContent: {
                              tweet_results: {
                                result: {
                                  rest_id: '1800000000000000002',
                                  core: {
                                    user_results: {
                                      result: {
                                        legacy: {
                                          screen_name: 'alice',
                                        },
                                      },
                                    },
                                  },
                                  legacy: {
                                    full_text: 'first tweet',
                                    created_at: 'Fri May 08 01:00:00 +0000 2026',
                                    entities: {
                                      urls: [
                                        {
                                          expanded_url: 'https://example.test/a',
                                        },
                                      ],
                                    },
                                  },
                                },
                              },
                            },
                          },
                        },
                        {
                          entryId: 'cursor-bottom-1',
                          content: {
                            operation: {
                              cursor: {
                                cursorType: 'Bottom',
                                value: 'bottom-cursor-1',
                              },
                            },
                          },
                        },
                      ],
                    },
                  ],
                },
              },
            },
          },
        },
      }),
    ).toEqual({
      cursor: '1800000000000000002',
      tweets: [
        {
          id: '1800000000000000002',
          text: 'first tweet',
          created_at: '2026-05-08T01:00:00.000Z',
          url: 'https://x.com/i/status/1800000000000000002',
          author: 'alice',
          is_retweet: false,
          is_reply: false,
          urls: ['https://example.test/a'],
        },
      ],
    });
  });

  it('filters tweets at or below a numeric high-water cursor and falls back to newest id', () => {
    const page = extractXTimelinePage(
      {
        data: {
          list: {
            tweets_timeline: {
              timeline: {
                instructions: [
                  {
                    type: 'TimelineAddEntries',
                    entries: [
                      tweetEntry('1800000000000000003', 'newer'),
                      tweetEntry('1800000000000000002', 'old high-water'),
                      tweetEntry('1800000000000000001', 'older'),
                    ],
                  },
                ],
              },
            },
          },
        },
      },
      '1800000000000000002',
    );

    expect(page).toEqual({
      cursor: '1800000000000000003',
      tweets: [
        {
          id: '1800000000000000003',
          text: 'newer',
          created_at: '2026-05-08T01:00:00.000Z',
          url: 'https://x.com/i/status/1800000000000000003',
          author: null,
          is_retweet: false,
          is_reply: false,
          urls: [],
        },
      ],
    });
  });

  it('extracts article links from note tweet entity sets when legacy urls are empty', () => {
    const page = extractXTimelinePage({
      data: {
        user: {
          result: {
            timeline_v2: {
              timeline: {
                instructions: [
                  {
                    entries: [
                      {
                        entryId: 'tweet-1800000000000000004',
                        content: {
                          itemContent: {
                            tweet_results: {
                              result: {
                                rest_id: '1800000000000000004',
                                legacy: {
                                  full_text: 'short placeholder',
                                  created_at: 'Fri May 08 01:00:00 +0000 2026',
                                  entities: { urls: [] },
                                },
                                note_tweet: {
                                  note_tweet_results: {
                                    result: {
                                      text: 'full article-style tweet body https://t.co/article',
                                      entity_set: {
                                        urls: [
                                          {
                                            url: 'https://t.co/article',
                                            expanded_url: 'https://x.com/i/article/1800000000000000004',
                                          },
                                        ],
                                      },
                                    },
                                  },
                                },
                              },
                            },
                          },
                        },
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
      },
    });

    expect(page.tweets).toEqual([
      expect.objectContaining({
        id: '1800000000000000004',
        text: 'full article-style tweet body https://t.co/article',
        urls: ['https://x.com/i/article/1800000000000000004'],
      }),
    ]);
  });

  it('extracts article links from tweet card binding values', () => {
    const page = extractXTimelinePage({
      data: {
        user: {
          result: {
            timeline_v2: {
              timeline: {
                instructions: [
                  {
                    entries: [
                      {
                        entryId: 'tweet-1800000000000000005',
                        content: {
                          itemContent: {
                            tweet_results: {
                              result: {
                                rest_id: '1800000000000000005',
                                legacy: {
                                  full_text: 'attached article card',
                                  created_at: 'Fri May 08 01:00:00 +0000 2026',
                                  entities: { urls: [] },
                                },
                                card: {
                                  legacy: {
                                    binding_values: [
                                      {
                                        key: 'card_url',
                                        value: {
                                          type: 'STRING',
                                          string_value: 'https://x.com/i/article/1800000000000000005',
                                        },
                                      },
                                      {
                                        key: 'vanity_url',
                                        value: {
                                          type: 'STRING',
                                          string_value: 'x.com/i/article/1800000000000000005',
                                        },
                                      },
                                    ],
                                  },
                                },
                              },
                            },
                          },
                        },
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
      },
    });

    expect(page.tweets).toEqual([
      expect.objectContaining({
        id: '1800000000000000005',
        urls: ['https://x.com/i/article/1800000000000000005'],
      }),
    ]);
  });
});

describe('createXTimelineCapture', () => {
  it('fails when a matching X GraphQL response cannot be parsed as JSON', async () => {
    const capture = createXTimelineCapture(undefined);
    capture.handleResponse(
      graphQLResponse(
        'https://x.com/i/api/graphql/op/UserTweets',
        Promise.reject(new Error('Unexpected token < in JSON')),
      ),
    );

    await capture.settle();

    expect(() => capture.result()).toThrow('X GraphQL timeline responses were not usable: Unexpected token < in JSON');
  });

  it('fails when matching X GraphQL responses parse but yield no usable timeline page', async () => {
    const capture = createXTimelineCapture('1800000000000000002');
    capture.handleResponse(graphQLResponse('https://x.com/i/api/graphql/op/UserTweets', Promise.resolve({ data: {} })));

    await capture.settle();

    expect(() => capture.result()).toThrow('X GraphQL timeline responses were not usable');
  });

  it('treats a parseable timeline with only old tweets as a successful quiet capture', async () => {
    const capture = createXTimelineCapture('1800000000000000003');
    capture.handleResponse(
      graphQLResponse(
        'https://x.com/i/api/graphql/op/UserTweets',
        Promise.resolve({
          data: {
            user: {
              result: {
                timeline_v2: {
                  timeline: {
                    instructions: [
                      {
                        entries: [
                          tweetEntry('1800000000000000003', 'current high-water'),
                          tweetEntry('1800000000000000002', 'older'),
                        ],
                      },
                    ],
                  },
                },
              },
            },
          },
        }),
      ),
    );

    await capture.settle();

    expect(capture.result()).toEqual({
      cursor: '1800000000000000003',
      tweets: [],
    });
  });

  it('does not count an unseedable bottom cursor as usable without tweets or high-water marker', async () => {
    const capture = createXTimelineCapture(undefined);
    capture.handleResponse(
      graphQLResponse(
        'https://x.com/i/api/graphql/op/UserTweets',
        Promise.resolve({
          data: {
            user: {
              result: {
                timeline_v2: {
                  timeline: {
                    instructions: [
                      {
                        entries: [
                          {
                            entryId: 'cursor-bottom-1',
                            content: { operation: { cursor: { cursorType: 'Bottom', value: 'bottom-cursor-1' } } },
                          },
                        ],
                      },
                    ],
                  },
                },
              },
            },
          },
        }),
      ),
    );

    await capture.settle();

    expect(() => capture.result()).toThrow('X GraphQL timeline responses were not usable');
  });

  it('fails when no matching X GraphQL timeline response was observed', async () => {
    const capture = createXTimelineCapture(undefined);
    capture.handleResponse(graphQLResponse('https://x.com/i/api/graphql/op/UserByScreenName', Promise.resolve({})));

    await capture.settle();

    expect(() => capture.result()).toThrow('X GraphQL timeline response was not observed');
  });

  it('recognizes HomeTimeline GraphQL responses as timeline responses', async () => {
    const capture = createXTimelineCapture(undefined);
    capture.handleResponse(
      graphQLResponse(
        'https://x.com/i/api/graphql/0Q7Duc1hJgZkVNZrHeJOXw/HomeTimeline',
        Promise.resolve({
          data: {
            home: {
              home_timeline_urt: {
                instructions: [{ entries: [tweetEntry('2050000000000000001', 'home tweet')] }],
              },
            },
          },
        }),
      ),
    );

    await capture.settle();

    expect(capture.result()).toMatchObject({
      cursor: '2050000000000000001',
      tweets: [expect.objectContaining({ id: '2050000000000000001', text: 'home tweet' })],
    });
  });
});

describe('collectXTimelineWithPage', () => {
  it('waits for a late profile timeline response after domcontentloaded', async () => {
    let responseHandler: ((response: ReturnType<typeof graphQLResponse>) => void) | undefined;
    const timelineResponse = graphQLResponse(
      'https://x.com/i/api/graphql/lrMzG9qPQHpqJdP3AbM-bQ/UserTweets',
      Promise.resolve({
        data: {
          user: {
            result: {
              timeline_v2: {
                timeline: {
                  instructions: [
                    {
                      entries: [tweetEntry('1800000000000000004', 'late tweet')],
                    },
                  ],
                },
              },
            },
          },
        },
      }),
    );
    const page = {
      on: vi.fn((event: string, handler: (response: ReturnType<typeof graphQLResponse>) => void) => {
        if (event === 'response') responseHandler = handler;
      }),
      goto: vi.fn().mockResolvedValue(undefined),
      waitForResponse: vi.fn(async (predicate: (response: ReturnType<typeof graphQLResponse>) => boolean) => {
        expect(predicate(timelineResponse)).toBe(true);
        responseHandler?.(timelineResponse);
        return timelineResponse;
      }),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      mouse: { wheel: vi.fn().mockResolvedValue(undefined) },
    };

    const result = await collectXTimelineWithPage(page, { kind: 'x_user', identifier: '@karpathy' });

    expect(page.waitForResponse).toHaveBeenCalled();
    expect(result).toEqual({
      cursor: '1800000000000000004',
      tweets: [
        {
          id: '1800000000000000004',
          text: 'late tweet',
          created_at: '2026-05-08T01:00:00.000Z',
          url: 'https://x.com/i/status/1800000000000000004',
          author: null,
          is_retweet: false,
          is_reply: false,
          urls: [],
        },
      ],
    });
  });

  it('navigates x_home sources to the authenticated home timeline', async () => {
    const page = {
      on: vi.fn(),
      goto: vi.fn().mockResolvedValue(undefined),
      waitForResponse: vi.fn().mockResolvedValue(undefined),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      mouse: { wheel: vi.fn().mockResolvedValue(undefined) },
    };

    await expect(collectXTimelineWithPage(page, { kind: 'x_home', identifier: 'home' })).rejects.toThrow(
      'X GraphQL timeline response was not observed',
    );

    expect(page.goto).toHaveBeenCalledWith('https://x.com/home', {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    });
  });

  it('rejects whitespace-padded x_home identifiers before navigation', async () => {
    const page = {
      on: vi.fn(),
      goto: vi.fn().mockResolvedValue(undefined),
      waitForResponse: vi.fn().mockResolvedValue(undefined),
      waitForTimeout: vi.fn().mockResolvedValue(undefined),
      mouse: { wheel: vi.fn().mockResolvedValue(undefined) },
    };

    await expect(collectXTimelineWithPage(page, { kind: 'x_home', identifier: ' home ' })).rejects.toThrow(
      'X home source identifier must be "home"',
    );

    expect(page.goto).not.toHaveBeenCalled();
  });
});

function tweetEntry(id: string, text: string): unknown {
  return {
    entryId: `tweet-${id}`,
    content: {
      itemContent: {
        tweet_results: {
          result: {
            rest_id: id,
            legacy: {
              full_text: text,
              created_at: 'Fri May 08 01:00:00 +0000 2026',
            },
          },
        },
      },
    },
  };
}

function graphQLResponse(url: string, jsonResult: Promise<unknown>) {
  return {
    url: () => url,
    json: () => jsonResult,
  };
}
