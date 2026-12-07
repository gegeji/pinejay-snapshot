import type Database from 'better-sqlite3';

import { safeFetch } from '../../shared/util/safe-fetch.js';
import { sleep } from '../../shared/util/backoff.js';
import { recordFetchFailure, recordFetchSuccess } from './backoff.js';
import { atomLinkHref, decodeXmlEntities, extractBlocks, firstBlock, tagText, unwrapCdata } from './feed-xml.js';
import { readFeedSource, upsertItems, type FeedItemInput } from './queries.js';

export interface PodcastEpisode {
  id: string;
  title: string;
  published: string;
  url: string;
  author?: string | null;
}

export type ListEpisodesFn = (identifier: string) => Promise<{ episodes: PodcastEpisode[] }>;
export type FetchTranscriptFn = (videoUrl: string) => Promise<string>;
export type FetchPodcastHttpFn = (url: string) => Promise<{ ok: boolean; status: number; body: string }>;
export type FetchPodcastTranscriptHttpFn = (req: {
  url: string;
  method: 'GET' | 'POST';
  body?: string;
}) => Promise<{ ok: boolean; status: number; text?: string; json?: unknown }>;

export interface DefaultListEpisodesOptions {
  fetchHttp?: FetchPodcastHttpFn;
}

export interface DefaultFetchTranscriptOptions {
  fetchHttp?: FetchPodcastTranscriptHttpFn;
}

export interface PodcastFetchOptions {
  listEpisodes?: ListEpisodesFn;
  fetchTranscript?: FetchTranscriptFn;
}

type FeedItemExternalIdRow = {
  external_id: string;
};

const YOUTUBE_RSS_BASE = 'https://www.youtube.com/feeds/videos.xml';
const YOUTUBE_PLAYER_API = 'https://www.youtube.com/youtubei/v1/player';
const INNERTUBE_CONTEXT = {
  client: { clientName: 'ANDROID', clientVersion: '20.10.38' },
};
const MAX_EPISODE_CANDIDATES = 5;
const YOUTUBE_RSS_RETRY_DELAY_MS = 1_000;

export const defaultPodcastFetchHttp: FetchPodcastHttpFn = async (url) => {
  const response = await safeFetch(url, {
    timeoutMs: 15_000,
  });

  return {
    ok: response.ok,
    status: response.status,
    body: await response.text(),
  };
};

export const defaultPodcastTranscriptHttp: FetchPodcastTranscriptHttpFn = async (req) => {
  const response = await safeFetch(req.url, {
    method: req.method,
    headers: req.method === 'POST' ? { 'content-type': 'application/json' } : undefined,
    body: req.body,
    timeoutMs: 30_000,
  });
  const contentType = response.headers.get('content-type') ?? '';

  if (contentType.toLowerCase().includes('application/json')) {
    return {
      ok: response.ok,
      status: response.status,
      json: await response.json(),
    };
  }

  return {
    ok: response.ok,
    status: response.status,
    text: await response.text(),
  };
};

export const defaultListEpisodes = async (
  identifier: string,
  opts: DefaultListEpisodesOptions = {},
): Promise<{ episodes: PodcastEpisode[] }> => {
  const fetchHttp = opts.fetchHttp ?? defaultPodcastFetchHttp;
  const url = podcastIdentifierToRssUrl(identifier);
  const response = await fetchYouTubeRssWithRetry(fetchHttp, url);
  if (!response.ok) {
    throw new Error(`YouTube RSS fetch failed with HTTP ${response.status}`);
  }

  return {
    episodes: parseYouTubeRssEpisodes(response.body),
  };
};

async function fetchYouTubeRssWithRetry(
  fetchHttp: FetchPodcastHttpFn,
  url: string,
): Promise<{
  ok: boolean;
  status: number;
  body: string;
}> {
  const first = await fetchHttp(url);
  if (!isRetryableYouTubeRssStatus(first.status)) return first;

  await sleep(YOUTUBE_RSS_RETRY_DELAY_MS);
  return fetchHttp(url);
}

function isRetryableYouTubeRssStatus(status: number): boolean {
  return status === 404 || status === 429;
}

export const defaultFetchTranscript = async (
  videoUrl: string,
  opts: DefaultFetchTranscriptOptions = {},
): Promise<string> => {
  const fetchHttp = opts.fetchHttp ?? defaultPodcastTranscriptHttp;
  const videoId = videoIdFromUrl(videoUrl) ?? videoUrl;
  const playerResponse = await fetchHttp({
    url: YOUTUBE_PLAYER_API,
    method: 'POST',
    body: JSON.stringify({ context: INNERTUBE_CONTEXT, videoId }),
  });
  if (!playerResponse.ok) {
    throw new Error(`YouTube player API failed with HTTP ${playerResponse.status}`);
  }

  const captionTracks = extractCaptionTracks(playerResponse.json);
  const captionTrack = captionTracks.find((track) => track.kind !== 'asr') ?? captionTracks[0];
  if (!captionTrack) {
    throw new Error(`No caption tracks for ${videoId}`);
  }

  const captionResponse = await fetchHttp({
    url: captionFetchUrl(captionTrack.baseUrl),
    method: 'GET',
  });
  if (!captionResponse.ok) {
    throw new Error(`YouTube caption fetch failed with HTTP ${captionResponse.status}`);
  }

  const captionText = parseTranscriptText(captionResponse.text ?? '');
  if (!captionText) {
    throw new Error(`Empty caption text for ${videoId}`);
  }

  return captionText;
};

export async function fetchPodcastSource(
  db: Database.Database,
  source_id: number,
  opts: PodcastFetchOptions = {},
): Promise<{ inserted: number }> {
  const source = readFeedSource(db, source_id);
  if (source.kind !== 'podcast') {
    throw new Error(`Unsupported podcast feed source kind: ${source.kind}`);
  }

  const listEpisodes = opts.listEpisodes ?? defaultListEpisodes;
  const fetchTranscript = opts.fetchTranscript ?? defaultFetchTranscript;

  try {
    const { episodes } = await listEpisodes(source.identifier);
    const knownExternalIds = readKnownExternalIds(db, source_id);
    const fetchedAt = new Date().toISOString();
    const items: FeedItemInput[] = [];
    for (const episode of episodes.filter((episode) => !knownExternalIds.has(episode.id))) {
      try {
        const body = await fetchTranscript(episode.url);
        if (body.trim().length < 100) {
          continue;
        }
        items.push({
          external_id: episode.id,
          title: episode.title,
          body,
          url: episode.url,
          author: episode.author ?? null,
          posted_at: episode.published,
          fetched_at: fetchedAt,
        });
      } catch {
        continue;
      }
    }

    const inserted = upsertItems(db, source_id, items);
    recordFetchSuccess(db, source_id, null);
    return { inserted };
  } catch (error) {
    recordFetchFailure(db, source_id, error);
    throw error;
  }
}

function readKnownExternalIds(db: Database.Database, source_id: number): Set<string> {
  const rows = db
    .prepare('SELECT external_id FROM feed_items WHERE source_id = ?')
    .all(source_id) as FeedItemExternalIdRow[];

  return new Set(rows.map((row) => row.external_id));
}

function podcastIdentifierToRssUrl(identifier: string): string {
  if (/^https?:\/\//i.test(identifier)) return identifier;

  const channel = /^youtube_channel:(.+)$/i.exec(identifier);
  if (channel?.[1]) {
    return `${YOUTUBE_RSS_BASE}?channel_id=${encodeURIComponent(channel[1])}`;
  }

  const playlist = /^youtube_playlist:(.+)$/i.exec(identifier);
  if (playlist?.[1]) {
    return `${YOUTUBE_RSS_BASE}?playlist_id=${encodeURIComponent(playlist[1])}`;
  }

  throw new Error(`Unsupported podcast source identifier: ${identifier}`);
}

function parseYouTubeRssEpisodes(xml: string): PodcastEpisode[] {
  return extractBlocks(xml, 'entry')
    .slice(0, MAX_EPISODE_CANDIDATES)
    .map(parseYouTubeRssEntry)
    .filter((episode): episode is PodcastEpisode => episode !== null);
}

function parseYouTubeRssEntry(entry: string): PodcastEpisode | null {
  const link = atomLinkHref(entry);
  const id = tagText(entry, 'yt:videoId') ?? videoIdFromUrl(link);
  if (!id) return null;

  return {
    id,
    title: tagText(entry, 'title') ?? '',
    published: tagText(entry, 'published') ?? tagText(entry, 'updated') ?? '',
    url: link ?? `https://www.youtube.com/watch?v=${id}`,
    author: tagText(firstBlock(entry, 'author') ?? '', 'name') ?? tagText(entry, 'author'),
  };
}

function extractCaptionTracks(playerJson: unknown): Array<{ baseUrl: string; kind?: string }> {
  const player = asRecord(playerJson);
  const captions = asRecord(player?.captions);
  const tracklist = asRecord(captions?.playerCaptionsTracklistRenderer);
  const tracks = tracklist?.captionTracks;
  if (!Array.isArray(tracks)) return [];

  return tracks.flatMap((track) => {
    const record = asRecord(track);
    if (typeof record?.baseUrl !== 'string') return [];
    if (typeof record.kind === 'string') {
      return [{ baseUrl: record.baseUrl, kind: record.kind }];
    }
    return [{ baseUrl: record.baseUrl }];
  });
}

function parseTranscriptText(xml: string): string {
  return collapseWhitespace(extractBlocks(xml, 'text').map(normalizeCaptionText).filter(Boolean).join(' '));
}

function captionFetchUrl(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    if (url.searchParams.get('fmt') === 'srv3') {
      url.searchParams.delete('fmt');
    }
    return url.toString();
  } catch {
    return baseUrl.replace(/([?&])fmt=srv3(&|$)/, (_match, prefix: string, suffix: string) =>
      prefix === '?' && suffix ? '?' : suffix ? prefix : '',
    );
  }
}

function normalizeCaptionText(value: string): string {
  return collapseWhitespace(decodeXmlEntities(unwrapCdata(value)).replace(/<[^>]+>/g, ' '));
}

function videoIdFromUrl(value: string | null): string | null {
  if (!value) return null;

  try {
    const url = new URL(value);
    const watchId = url.searchParams.get('v');
    if (watchId) return watchId;
    if (url.hostname === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0];
      return id || null;
    }
  } catch {
    return null;
  }

  return null;
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}
