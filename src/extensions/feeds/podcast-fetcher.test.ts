import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeFeedDb, openFeedDb } from './db.js';
import { insertSource } from './queries.js';
import {
  defaultFetchTranscript,
  defaultListEpisodes,
  fetchPodcastSource,
  type FetchTranscriptFn,
  type ListEpisodesFn,
} from './podcast-fetcher.js';

let tmpDir: string;
let dbPath: string;
let db: ReturnType<typeof openFeedDb>;

const NOW = new Date('2026-05-08T12:00:00.000Z');
const LONG_TRANSCRIPT =
  'This podcast transcript is deliberately long enough to pass the feed item quality gate and represent a useful summary source.';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-podcast-'));
  dbPath = path.join(tmpDir, 'feed.db');
  db = openFeedDb(dbPath);
});

afterEach(() => {
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.useRealTimers();
});

function stateRow(sourceId: number): Record<string, unknown> | undefined {
  return db.prepare('SELECT * FROM feed_state WHERE source_id = ?').get(sourceId) as
    Record<string, unknown> | undefined;
}

function itemRows(sourceId: number): Array<Record<string, unknown>> {
  return db.prepare('SELECT * FROM feed_items WHERE source_id = ? ORDER BY external_id ASC').all(sourceId) as Array<
    Record<string, unknown>
  >;
}

describe('fetchPodcastSource', () => {
  it('fetches new episodes and retrieves transcript', async () => {
    const sourceId = insertSource(db, {
      kind: 'podcast',
      identifier: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC1',
    });
    const listEpisodes = vi.fn<ListEpisodesFn>().mockResolvedValueOnce({
      episodes: [
        {
          id: 'vid1',
          title: 'Ep 1',
          published: '2026-05-08T00:00:00.000Z',
          url: 'https://youtu.be/vid1',
        },
      ],
    });
    const fetchTranscript = vi.fn<FetchTranscriptFn>().mockResolvedValueOnce(LONG_TRANSCRIPT);

    const result = await fetchPodcastSource(db, sourceId, { listEpisodes, fetchTranscript });

    expect(result).toEqual({ inserted: 1 });
    expect(listEpisodes).toHaveBeenCalledWith('https://www.youtube.com/feeds/videos.xml?channel_id=UC1');
    expect(fetchTranscript).toHaveBeenCalledWith('https://youtu.be/vid1');
    expect(itemRows(sourceId)).toEqual([
      expect.objectContaining({
        external_id: 'vid1',
        title: 'Ep 1',
        body: LONG_TRANSCRIPT,
        url: 'https://youtu.be/vid1',
        posted_at: '2026-05-08T00:00:00.000Z',
        fetched_at: NOW.toISOString(),
      }),
    ]);
    expect(stateRow(sourceId)).toMatchObject({
      last_cursor: null,
      last_fetch_status: 'ok',
      consecutive_fails: 0,
    });
  });

  it('preserves podcast episode author when inserting feed items', async () => {
    const sourceId = insertSource(db, {
      kind: 'podcast',
      identifier: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC1',
    });
    const listEpisodes = vi.fn<ListEpisodesFn>().mockResolvedValueOnce({
      episodes: [
        {
          id: 'vid1',
          title: 'Ep 1',
          published: '2026-05-08T00:00:00.000Z',
          url: 'https://youtu.be/vid1',
          author: 'Latent Space',
        },
      ],
    });
    const fetchTranscript = vi.fn<FetchTranscriptFn>().mockResolvedValueOnce(LONG_TRANSCRIPT);

    await fetchPodcastSource(db, sourceId, { listEpisodes, fetchTranscript });

    expect(itemRows(sourceId)).toEqual([
      expect.objectContaining({
        external_id: 'vid1',
        author: 'Latent Space',
      }),
    ]);
  });

  it('skips already-fetched episodes without re-fetching transcripts', async () => {
    const sourceId = insertSource(db, {
      kind: 'podcast',
      identifier: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC1',
    });
    const listEpisodes = vi.fn<ListEpisodesFn>().mockResolvedValue({
      episodes: [
        {
          id: 'vid1',
          title: 'Ep',
          published: '2026-05-08T00:00:00.000Z',
          url: 'https://youtu.be/vid1',
        },
      ],
    });
    const fetchTranscript = vi.fn<FetchTranscriptFn>().mockResolvedValue(LONG_TRANSCRIPT);

    await fetchPodcastSource(db, sourceId, { listEpisodes, fetchTranscript });
    const result = await fetchPodcastSource(db, sourceId, { listEpisodes, fetchTranscript });

    expect(result).toEqual({ inserted: 0 });
    expect(listEpisodes).toHaveBeenCalledTimes(2);
    expect(fetchTranscript).toHaveBeenCalledTimes(1);
    expect(itemRows(sourceId)).toHaveLength(1);
  });

  it('skips episodes with transcript failures while inserting later episodes', async () => {
    const sourceId = insertSource(db, {
      kind: 'podcast',
      identifier: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC1',
    });
    const listEpisodes = vi.fn<ListEpisodesFn>().mockResolvedValueOnce({
      episodes: [
        { id: 'vid1', title: 'No captions', published: '2026-05-08T00:00:00.000Z', url: 'https://youtu.be/vid1' },
        { id: 'vid2', title: 'Has captions', published: '2026-05-08T01:00:00.000Z', url: 'https://youtu.be/vid2' },
      ],
    });
    const fetchTranscript = vi
      .fn<FetchTranscriptFn>()
      .mockRejectedValueOnce(new Error('No caption tracks for vid1'))
      .mockResolvedValueOnce(LONG_TRANSCRIPT);

    await expect(fetchPodcastSource(db, sourceId, { listEpisodes, fetchTranscript })).resolves.toEqual({ inserted: 1 });

    expect(itemRows(sourceId)).toEqual([
      expect.objectContaining({
        external_id: 'vid2',
        title: 'Has captions',
        body: LONG_TRANSCRIPT,
      }),
    ]);
    expect(stateRow(sourceId)).toMatchObject({
      last_fetch_status: 'ok',
      consecutive_fails: 0,
    });
  });

  it('skips short transcripts while keeping the source fetch successful', async () => {
    const sourceId = insertSource(db, {
      kind: 'podcast',
      identifier: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC1',
    });
    const listEpisodes = vi.fn<ListEpisodesFn>().mockResolvedValueOnce({
      episodes: [
        { id: 'short', title: 'Too Short', published: '2026-05-08T00:00:00.000Z', url: 'https://youtu.be/short' },
        { id: 'long', title: 'Long Enough', published: '2026-05-08T01:00:00.000Z', url: 'https://youtu.be/long' },
      ],
    });
    const fetchTranscript = vi
      .fn<FetchTranscriptFn>()
      .mockResolvedValueOnce('too short')
      .mockResolvedValueOnce(LONG_TRANSCRIPT);

    await expect(fetchPodcastSource(db, sourceId, { listEpisodes, fetchTranscript })).resolves.toEqual({ inserted: 1 });

    expect(itemRows(sourceId)).toEqual([
      expect.objectContaining({
        external_id: 'long',
        title: 'Long Enough',
        body: LONG_TRANSCRIPT,
      }),
    ]);
    expect(stateRow(sourceId)).toMatchObject({
      last_fetch_status: 'ok',
      consecutive_fails: 0,
    });
  });

  it('rejects missing and non-podcast sources before listing episodes or recording backoff', async () => {
    const rssSourceId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/feed.xml' });
    const listEpisodes = vi.fn<ListEpisodesFn>();
    const fetchTranscript = vi.fn<FetchTranscriptFn>();

    await expect(fetchPodcastSource(db, rssSourceId, { listEpisodes, fetchTranscript })).rejects.toThrow(
      'Unsupported podcast feed source kind: rss',
    );
    await expect(fetchPodcastSource(db, rssSourceId + 1000, { listEpisodes, fetchTranscript })).rejects.toThrow(
      `Feed source not found: ${rssSourceId + 1000}`,
    );

    expect(listEpisodes).not.toHaveBeenCalled();
    expect(fetchTranscript).not.toHaveBeenCalled();
    expect(stateRow(rssSourceId)).toBeUndefined();
  });

  it('records list failures without clearing existing progress markers', async () => {
    const sourceId = insertSource(db, {
      kind: 'podcast',
      identifier: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC1',
    });
    db.prepare(
      `
        INSERT INTO feed_state (
          source_id,
          last_cursor,
          last_modified,
          jina_profile_hash,
          last_fetch_at,
          last_fetch_status,
          last_fetch_error,
          consecutive_fails,
          next_fetch_at
        )
        VALUES (?, 'cursor-1', 'modified-1', 'hash-1', ?, 'ok', NULL, 0, NULL)
      `,
    ).run(sourceId, '2026-05-08T11:00:00.000Z');
    const listEpisodes = vi.fn<ListEpisodesFn>().mockRejectedValueOnce(new Error('episode list failed'));
    const fetchTranscript = vi.fn<FetchTranscriptFn>();

    await expect(fetchPodcastSource(db, sourceId, { listEpisodes, fetchTranscript })).rejects.toThrow(
      'episode list failed',
    );

    expect(fetchTranscript).not.toHaveBeenCalled();
    expect(stateRow(sourceId)).toMatchObject({
      last_cursor: 'cursor-1',
      last_modified: 'modified-1',
      jina_profile_hash: 'hash-1',
      last_fetch_status: 'retry',
      last_fetch_error: 'episode list failed',
      consecutive_fails: 1,
      next_fetch_at: new Date(NOW.getTime() + 12 * 60_000).toISOString(),
    });
  });

  it('treats all episode transcript failures as a successful zero-insert fetch', async () => {
    const sourceId = insertSource(db, {
      kind: 'podcast',
      identifier: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC1',
    });
    const listEpisodes = vi.fn<ListEpisodesFn>().mockResolvedValueOnce({
      episodes: [
        {
          id: 'vid1',
          title: 'Ep',
          published: '2026-05-08T00:00:00.000Z',
          url: 'https://youtu.be/vid1',
        },
      ],
    });
    const fetchTranscript = vi.fn<FetchTranscriptFn>().mockRejectedValueOnce(new Error('transcript failed'));

    await expect(fetchPodcastSource(db, sourceId, { listEpisodes, fetchTranscript })).resolves.toEqual({ inserted: 0 });

    expect(itemRows(sourceId)).toHaveLength(0);
    expect(stateRow(sourceId)).toMatchObject({
      last_fetch_status: 'ok',
      last_fetch_error: null,
      consecutive_fails: 0,
      next_fetch_at: null,
    });
  });
});

describe('defaultListEpisodes', () => {
  it('extracts YouTube RSS entries from a full channel feed URL using injected fetchHttp', async () => {
    const fetchHttp = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: `
        <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015">
          <entry>
            <yt:videoId>abc123</yt:videoId>
            <title>Episode One</title>
            <published>2026-05-08T00:00:00+00:00</published>
            <author><name>Latent Space</name></author>
            <link rel="alternate" href="https://www.youtube.com/watch?v=abc123"/>
          </entry>
        </feed>
      `,
    });

    await expect(
      defaultListEpisodes('https://www.youtube.com/feeds/videos.xml?channel_id=UC1', { fetchHttp }),
    ).resolves.toEqual({
      episodes: [
        {
          id: 'abc123',
          title: 'Episode One',
          published: '2026-05-08T00:00:00+00:00',
          url: 'https://www.youtube.com/watch?v=abc123',
          author: 'Latent Space',
        },
      ],
    });
    expect(fetchHttp).toHaveBeenCalledWith('https://www.youtube.com/feeds/videos.xml?channel_id=UC1');
  });

  it('supports shorthand identifiers youtube_channel:<id> and youtube_playlist:<id>', async () => {
    const fetchHttp = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: '<feed></feed>',
    });

    await defaultListEpisodes('youtube_channel:UCabc', { fetchHttp });
    await defaultListEpisodes('youtube_playlist:PLxyz', { fetchHttp });

    expect(fetchHttp).toHaveBeenNthCalledWith(1, 'https://www.youtube.com/feeds/videos.xml?channel_id=UCabc');
    expect(fetchHttp).toHaveBeenNthCalledWith(2, 'https://www.youtube.com/feeds/videos.xml?playlist_id=PLxyz');
  });

  it('retries one transient YouTube RSS 404 before failing the source', async () => {
    const fetchHttp = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        body: 'edge miss',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: '<feed></feed>',
      });

    const pending = defaultListEpisodes('https://www.youtube.com/feeds/videos.xml?channel_id=UC1', { fetchHttp });
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(pending).resolves.toEqual({ episodes: [] });
    expect(fetchHttp).toHaveBeenCalledTimes(2);
    expect(fetchHttp).toHaveBeenNthCalledWith(1, 'https://www.youtube.com/feeds/videos.xml?channel_id=UC1');
    expect(fetchHttp).toHaveBeenNthCalledWith(2, 'https://www.youtube.com/feeds/videos.xml?channel_id=UC1');
  });

  it('falls back to YouTube watch link when yt:videoId is absent', async () => {
    const fetchHttp = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: `
        <feed>
          <entry>
            <title>Episode Two</title>
            <published>2026-05-08T01:00:00+00:00</published>
            <link rel="alternate" href="https://www.youtube.com/watch?v=def456"/>
          </entry>
        </feed>
      `,
    });

    const result = await defaultListEpisodes('youtube_channel:UC1', { fetchHttp });

    expect(result.episodes[0]).toMatchObject({
      id: 'def456',
      title: 'Episode Two',
      url: 'https://www.youtube.com/watch?v=def456',
    });
  });

  it('limits parsing to the first five latest YouTube RSS entries before filtering invalid entries', async () => {
    const fetchHttp = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: `
        <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015">
          <entry>
            <yt:videoId>v1</yt:videoId>
            <title>Episode 1</title>
            <published>2026-05-08T06:00:00+00:00</published>
            <link rel="alternate" href="https://www.youtube.com/watch?v=v1"/>
          </entry>
          <entry>
            <yt:videoId>v2</yt:videoId>
            <title>Episode 2</title>
            <published>2026-05-08T05:00:00+00:00</published>
            <link rel="alternate" href="https://www.youtube.com/watch?v=v2"/>
          </entry>
          <entry>
            <yt:videoId>v3</yt:videoId>
            <title>Episode 3</title>
            <published>2026-05-08T04:00:00+00:00</published>
            <link rel="alternate" href="https://www.youtube.com/watch?v=v3"/>
          </entry>
          <entry>
            <yt:videoId>v4</yt:videoId>
            <title>Episode 4</title>
            <published>2026-05-08T03:00:00+00:00</published>
            <link rel="alternate" href="https://www.youtube.com/watch?v=v4"/>
          </entry>
          <entry>
            <title>Invalid Episode 5</title>
            <published>2026-05-08T02:00:00+00:00</published>
            <link rel="alternate" href="https://www.youtube.com/@channel/posts"/>
          </entry>
          <entry>
            <yt:videoId>v6</yt:videoId>
            <title>Older Episode 6</title>
            <published>2026-05-08T01:00:00+00:00</published>
            <link rel="alternate" href="https://www.youtube.com/watch?v=v6"/>
          </entry>
        </feed>
      `,
    });

    const result = await defaultListEpisodes('youtube_channel:UC1', { fetchHttp });

    expect(result.episodes.map((episode) => episode.id)).toEqual(['v1', 'v2', 'v3', 'v4']);
  });

  it('throws YouTube RSS fetch failed with HTTP 503 on failed RSS response', async () => {
    const fetchHttp = vi.fn().mockResolvedValueOnce({ ok: false, status: 503, body: 'unavailable' });

    await expect(defaultListEpisodes('youtube_channel:UC1', { fetchHttp })).rejects.toThrow(
      'YouTube RSS fetch failed with HTTP 503',
    );
  });
});

describe('defaultFetchTranscript', () => {
  it('defaultFetchTranscript calls keyless innertube and prefers manual captions', async () => {
    const fetchHttp = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: {
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [
                { baseUrl: 'https://caption.test/asr', languageCode: 'en', kind: 'asr' },
                { baseUrl: 'https://caption.test/manual', languageCode: 'en' },
              ],
            },
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: '<transcript><text start="0">Hello &amp; welcome</text><text start="1">Second line</text></transcript>',
      });

    await expect(defaultFetchTranscript('https://www.youtube.com/watch?v=abc123', { fetchHttp })).resolves.toBe(
      'Hello & welcome Second line',
    );

    expect(fetchHttp).toHaveBeenNthCalledWith(1, {
      url: 'https://www.youtube.com/youtubei/v1/player',
      method: 'POST',
      body: expect.stringContaining('"videoId":"abc123"'),
    });
    expect(fetchHttp).toHaveBeenNthCalledWith(2, {
      url: 'https://caption.test/manual',
      method: 'GET',
    });
  });

  it('defaultFetchTranscript falls back to ASR captions', async () => {
    const fetchHttp = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: {
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [{ baseUrl: 'https://caption.test/asr', languageCode: 'en', kind: 'asr' }],
            },
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: '<transcript><text>Auto caption</text></transcript>',
      });

    await expect(defaultFetchTranscript('https://youtu.be/abc123', { fetchHttp })).resolves.toBe('Auto caption');
  });

  it('defaultFetchTranscript strips srv3 caption format from selected caption URLs', async () => {
    const fetchHttp = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: {
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [
                {
                  baseUrl: 'https://caption.test/manual?lang=en&fmt=srv3&name=English',
                  languageCode: 'en',
                },
              ],
            },
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: '<transcript><text>Manual caption</text></transcript>',
      });

    await expect(defaultFetchTranscript('abc123', { fetchHttp })).resolves.toBe('Manual caption');
    expect(fetchHttp).toHaveBeenNthCalledWith(2, {
      url: 'https://caption.test/manual?lang=en&name=English',
      method: 'GET',
    });
  });

  it('defaultFetchTranscript strips tags after decoding escaped caption markup', async () => {
    const fetchHttp = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: {
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [{ baseUrl: 'https://caption.test/manual', languageCode: 'en' }],
            },
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: '<transcript><text>&lt;i&gt;Hello&lt;/i&gt;\nworld</text></transcript>',
      });

    await expect(defaultFetchTranscript('abc123', { fetchHttp })).resolves.toBe('Hello world');
  });

  it('defaultFetchTranscript throws when a video has no captions', async () => {
    const fetchHttp = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: { captions: {} },
    });

    await expect(defaultFetchTranscript('https://youtu.be/abc123', { fetchHttp })).rejects.toThrow(
      'No caption tracks for abc123',
    );
  });
});
