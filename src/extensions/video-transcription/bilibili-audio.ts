import fs from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { assertPublicHost } from '../../shared/util/safe-fetch.js';
import type { CanonicalVideoUrl } from './video-url.js';

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';
const API_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
const MAX_AUDIO_BYTES = 400 * 1024 * 1024;
const MAX_SHORT_LINK_HOPS = 5;
const MAX_MEDIA_REDIRECTS = 5;

export type BilibiliFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface BilibiliAudioOptions {
  cookiesFile?: string;
  fetch?: BilibiliFetch;
}

export interface BilibiliTrack {
  durationSec: number;
  urls: string[];
}

export class BilibiliAudioSource {
  private readonly fetchFn: BilibiliFetch;
  private deviceCookie: Promise<string> | null = null;

  constructor(private readonly options: BilibiliAudioOptions = {}) {
    this.fetchFn = options.fetch ?? ((url, init) => fetch(url, init));
  }

  async locate(video: CanonicalVideoUrl, signal?: AbortSignal): Promise<BilibiliTrack> {
    const episode = /^ep(\d+)$/.exec(video.videoId);
    return episode ? this.locateEpisode(episode[1], signal) : this.locateVideo(video.videoId, signal);
  }

  async download(track: BilibiliTrack, destPath: string, signal?: AbortSignal): Promise<void> {
    const failures: string[] = [];
    for (const url of track.urls) {
      try {
        await this.downloadOne(url, destPath, signal);
        return;
      } catch (err) {
        if (signal?.aborted) throw err;
        failures.push(errMessage(err));
        fs.rmSync(destPath, { force: true });
      }
    }
    throw new Error(`download_failed: ${failures.slice(-3).join('; ') || 'no audio URL'}`);
  }

  private async locateVideo(bvid: string, signal?: AbortSignal): Promise<BilibiliTrack> {
    const view = await this.api<{ cid?: number; duration?: number }>(
      `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
      'data',
      signal,
    );
    if (typeof view.cid !== 'number' || typeof view.duration !== 'number')
      throw new Error('download_failed: Bilibili video record has no cid or duration');
    const play = await this.api<PlayInfo>(
      `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${view.cid}&fnval=16&fnver=0&fourk=0`,
      'data',
      signal,
    );
    return { durationSec: view.duration, urls: audioUrls(play) };
  }

  private async locateEpisode(epId: string, signal?: AbortSignal): Promise<BilibiliTrack> {
    const season = await this.api<{
      episodes?: Array<{ id?: number; ep_id?: number; cid?: number; duration?: number }>;
    }>(`https://api.bilibili.com/pgc/view/web/season?ep_id=${encodeURIComponent(epId)}`, 'result', signal);
    const episode = season.episodes?.find((e) => String(e.id ?? e.ep_id) === epId);
    if (!episode || typeof episode.cid !== 'number' || typeof episode.duration !== 'number')
      throw new Error(`download_failed: Bilibili season has no episode ep${epId}`);
    const play = await this.api<PlayInfo & { is_preview?: number }>(
      `https://api.bilibili.com/pgc/player/web/playurl?ep_id=${encodeURIComponent(epId)}&cid=${episode.cid}&fnval=16&fnver=0&fourk=0`,
      'result',
      signal,
    );
    if (play.is_preview === 1)
      throw new Error(
        'download_failed: Bilibili only serves a preview of this episode; configure a cookie file from an account that can watch it',
      );
    return { durationSec: episode.duration / 1000, urls: audioUrls(play) };
  }

  private async api<T>(url: string, field: 'data' | 'result', signal?: AbortSignal): Promise<T> {
    const res = await this.fetchFn(url, {
      headers: await this.apiHeaders(signal),
      signal: withTimeout(signal, API_TIMEOUT_MS),
    });
    if (!res.ok)
      throw new Error(`download_failed: Bilibili API returned HTTP ${res.status} for ${new URL(url).pathname}`);
    const body = (await res.json()) as { code?: number; message?: string; data?: T; result?: T };
    const payload = body[field];
    if (body.code !== 0 || !payload)
      throw new Error(
        `download_failed: Bilibili API ${new URL(url).pathname} returned code ${body.code ?? '?'} (${body.message ?? 'no message'})`,
      );
    return payload;
  }

  private async downloadOne(url: string, destPath: string, signal?: AbortSignal): Promise<void> {
    const res = await this.openMedia(url, withTimeout(signal, DOWNLOAD_TIMEOUT_MS));
    if (!res.ok || !res.body) throw new Error(`audio host ${new URL(res.url || url).host} returned HTTP ${res.status}`);
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > MAX_AUDIO_BYTES)
      throw new Error(`audio track is ${declared} bytes, over the ${MAX_AUDIO_BYTES} limit`);
    let written = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        written += chunk.length;
        if (written > MAX_AUDIO_BYTES) callback(new Error(`audio track exceeds the ${MAX_AUDIO_BYTES} byte limit`));
        else callback(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
      limit,
      fs.createWriteStream(destPath),
    );
  }

  private async openMedia(url: string, signal: AbortSignal): Promise<Response> {
    let current = url;
    for (let hop = 0; hop <= MAX_MEDIA_REDIRECTS; hop++) {
      const host = safeHost(current);
      try {
        if (hasUserInfo(current)) throw new Error('URL carries credentials');
        await assertPublicHost(current, { allowedSchemes: ['https:'] });
      } catch (err) {
        throw new Error(`audio host ${host} is not a public https address`, { cause: err });
      }
      let res: Response;
      try {
        res = await this.fetchFn(current, {
          headers: { 'user-agent': USER_AGENT, referer: REFERER },
          redirect: 'manual',
          signal,
        });
      } catch (err) {
        if (signal.aborted) throw err;
        throw new Error(`request to audio host ${host} failed`, { cause: err });
      }
      const location = res.headers.get('location');
      if (res.status < 300 || res.status >= 400 || !location) return res;
      await res.body?.cancel().catch(() => undefined);
      try {
        current = new URL(location, current).toString();
      } catch (err) {
        throw new Error(`audio host ${host} sent an invalid redirect`, { cause: err });
      }
    }
    throw new Error(`audio host ${safeHost(url)} redirected more than ${MAX_MEDIA_REDIRECTS} times`);
  }

  private async apiHeaders(signal?: AbortSignal): Promise<Record<string, string>> {
    const headers: Record<string, string> = { 'user-agent': USER_AGENT, referer: REFERER };
    const login = this.options.cookiesFile ? bilibiliCookieHeader(this.options.cookiesFile) : '';
    const device = login.includes('buvid3=') ? '' : await this.anonymousDeviceCookie(signal);
    const cookie = [login, device].filter(Boolean).join('; ');
    if (cookie) headers.cookie = cookie;
    return headers;
  }

  private anonymousDeviceCookie(signal?: AbortSignal): Promise<string> {
    this.deviceCookie ??= (async () => {
      try {
        const res = await this.fetchFn('https://api.bilibili.com/x/frontend/finger/spi', {
          headers: { 'user-agent': USER_AGENT, referer: REFERER },
          signal: withTimeout(signal, API_TIMEOUT_MS),
        });
        if (!res.ok) return '';
        const body = (await res.json()) as { code?: number; data?: { b_3?: unknown; b_4?: unknown } };
        const pairs: string[] = [];
        if (typeof body.data?.b_3 === 'string' && body.data.b_3) pairs.push(`buvid3=${body.data.b_3}`);
        if (typeof body.data?.b_4 === 'string' && body.data.b_4) pairs.push(`buvid4=${body.data.b_4}`);
        return pairs.join('; ');
      } catch (err) {
        if (signal?.aborted) throw err;
        return '';
      }
    })();
    return this.deviceCookie;
  }
}

interface PlayInfo {
  dash?: {
    audio?: Array<{
      bandwidth?: number;
      baseUrl?: string;
      base_url?: string;
      backupUrl?: string[];
      backup_url?: string[];
    }>;
  };
  durl?: Array<{ url?: string; backup_url?: string[] }>;
}

export function audioUrls(play: PlayInfo): string[] {
  const tracks = [...(play.dash?.audio ?? [])].sort((a, b) => (a.bandwidth ?? 0) - (b.bandwidth ?? 0));
  const urls = tracks.flatMap((t) => [t.baseUrl ?? t.base_url, ...(t.backupUrl ?? t.backup_url ?? [])]);
  if (urls.length === 0) for (const d of play.durl ?? []) urls.push(d.url, ...(d.backup_url ?? []));
  const usable = urls.filter((u): u is string => typeof u === 'string' && u.startsWith('https://'));
  if (usable.length === 0) throw new Error('download_failed: Bilibili returned no audio track');
  return [...new Set(usable)];
}

export function bilibiliCookieHeader(file: string): string {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error('download_failed: cannot read the configured Bilibili cookie file', { cause: err });
  }
  const pairs: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const entry = line.startsWith('#HttpOnly_') ? line.slice('#HttpOnly_'.length) : line;
    if (!entry || entry.startsWith('#')) continue;
    const fields = entry.split('\t');
    if (fields.length < 7) continue;
    const domain = fields[0].replace(/^\./, '').toLowerCase();
    if (domain !== 'bilibili.com' && !domain.endsWith('.bilibili.com')) continue;
    pairs.push(`${fields[5]}=${fields[6]}`);
  }
  return pairs.join('; ');
}

export async function resolveB23ShortUrl(
  url: string,
  signal?: AbortSignal,
  fetchFn: BilibiliFetch = (u, init) => fetch(u, init),
): Promise<string> {
  let current = url;
  for (let hop = 0; hop < MAX_SHORT_LINK_HOPS; hop++) {
    await assertPublicHost(current);
    const host = new URL(current).hostname.toLowerCase();
    if (hop > 0 && (host === 'bilibili.com' || host.endsWith('.bilibili.com'))) return current;
    const res = await fetchFn(current, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'user-agent': USER_AGENT },
      signal: withTimeout(signal, API_TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => undefined);
    const location = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !location) {
      if (hop > 0) return current;
      throw new Error(`short link answered HTTP ${res.status} without a redirect`);
    }
    current = new URL(location, current).toString();
  }
  throw new Error('short link redirected too many times');
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function hasUserInfo(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.username !== '' || parsed.password !== '';
  } catch {
    return false;
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'unknown';
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
