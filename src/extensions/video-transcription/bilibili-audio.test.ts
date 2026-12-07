import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/util/safe-fetch.js', () => ({
  assertPublicHost: vi.fn(async (url: string, opts?: { allowedSchemes?: readonly string[] }) => {
    const parsed = new URL(url);
    if (parsed.hostname.endsWith('.internal')) throw new Error(`private address for ${parsed.hostname}`);
    if (opts?.allowedSchemes && !opts.allowedSchemes.includes(parsed.protocol)) throw new Error('scheme blocked');
    return parsed;
  }),
}));

import {
  audioUrls,
  BilibiliAudioSource,
  bilibiliCookieHeader,
  resolveB23ShortUrl,
  type BilibiliFetch,
} from './bilibili-audio.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-bili-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const SPI = 'https://api.bilibili.com/x/frontend/finger/spi';
const withDeviceId =
  (rest: BilibiliFetch): BilibiliFetch =>
  async (url, init) =>
    url === SPI ? json({ code: 0, data: { b_3: 'dev3', b_4: 'dev4' } }) : rest(url, init);
const bvVideo = {
  platform: 'bilibili' as const,
  videoId: 'BV1xx411c7mD',
  canonicalUrl: 'https://www.bilibili.com/video/BV1xx411c7mD/',
};

describe('audioUrls', () => {
  it('lists DASH audio lowest bitrate first with backups, https only', () => {
    expect(
      audioUrls({
        dash: {
          audio: [
            { bandwidth: 130000, baseUrl: 'https://cdn.example/high.m4s' },
            {
              bandwidth: 66000,
              baseUrl: 'https://cdn.example/low.m4s',
              backupUrl: ['https://backup.example/low.m4s', 'http://plain.example/x'],
            },
          ],
        },
      }),
    ).toEqual(['https://cdn.example/low.m4s', 'https://backup.example/low.m4s', 'https://cdn.example/high.m4s']);
  });

  it('falls back to the muxed file for uploads without DASH and fails when nothing is offered', () => {
    expect(audioUrls({ durl: [{ url: 'https://cdn.example/old.flv' }] })).toEqual(['https://cdn.example/old.flv']);
    expect(() => audioUrls({})).toThrow(/no audio track/);
  });
});

describe('bilibiliCookieHeader', () => {
  it('keeps only bilibili.com cookies, including HttpOnly lines', () => {
    const file = path.join(tmpDir, 'cookies.txt');
    fs.writeFileSync(
      file,
      [
        '# Netscape HTTP Cookie File',
        '#HttpOnly_.bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\tsecret-session',
        '.bilibili.com\tTRUE\t/\tFALSE\t0\tbuvid3\tdevice',
        '.example.com\tTRUE\t/\tFALSE\t0\tother\tnope',
      ].join('\n'),
    );
    expect(bilibiliCookieHeader(file)).toBe('SESSDATA=secret-session; buvid3=device');
  });
});

describe('BilibiliAudioSource', () => {
  it('locates a video through the view and play APIs and downloads the audio', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchFn: BilibiliFetch = async (url, init) => {
      calls.push({ url, headers: init.headers as Record<string, string> });
      if (url.includes('/x/web-interface/view')) return json({ code: 0, data: { cid: 77, duration: 258 } });
      if (url.includes('/x/player/playurl'))
        return json({ code: 0, data: { dash: { audio: [{ bandwidth: 1, baseUrl: 'https://cdn.example/a.m4s' }] } } });
      return new Response('audio-bytes', { status: 200 });
    };
    const source = new BilibiliAudioSource({ fetch: withDeviceId(fetchFn) });

    const track = await source.locate(bvVideo);
    await source.download(track, path.join(tmpDir, 'a.m4a'));

    expect(track).toEqual({ durationSec: 258, urls: ['https://cdn.example/a.m4s'] });
    expect(calls[1].url).toContain('bvid=BV1xx411c7mD&cid=77');
    expect(calls[0].headers.cookie).toBe('buvid3=dev3; buvid4=dev4');
    expect(calls[1].headers.cookie).toBe('buvid3=dev3; buvid4=dev4');
    expect(calls[2].headers.referer).toBe('https://www.bilibili.com/');
    expect(calls[2].headers.cookie).toBeUndefined();
    expect(fs.readFileSync(path.join(tmpDir, 'a.m4a'), 'utf8')).toBe('audio-bytes');
  });

  it('sends the login cookie to the bilibili.com APIs but not to the media host', async () => {
    const cookies = path.join(tmpDir, 'cookies.txt');
    fs.writeFileSync(cookies, '.bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\tsecret-session\n');
    const seen: Array<{ url: string; cookie?: string }> = [];
    const fetchFn: BilibiliFetch = async (url, init) => {
      seen.push({ url, cookie: (init.headers as Record<string, string>).cookie });
      if (url.includes('/x/web-interface/view')) return json({ code: 0, data: { cid: 77, duration: 258 } });
      if (url.includes('/x/player/playurl'))
        return json({
          code: 0,
          data: { dash: { audio: [{ bandwidth: 1, baseUrl: 'https://cdn.example.invalid/a.m4s' }] } },
        });
      return new Response('audio-bytes', { status: 200 });
    };
    const source = new BilibiliAudioSource({ fetch: withDeviceId(fetchFn), cookiesFile: cookies });

    await source.download(await source.locate(bvVideo), path.join(tmpDir, 'a.m4a'));

    const api = 'SESSDATA=secret-session; buvid3=dev3; buvid4=dev4';
    expect(seen.map((s) => s.cookie)).toEqual([api, api, undefined]);
  });

  it('keeps the device id from the cookie file and still works when the fingerprint API fails', async () => {
    const cookies = path.join(tmpDir, 'cookies.txt');
    fs.writeFileSync(cookies, '.bilibili.com\tTRUE\t/\tFALSE\t0\tbuvid3\tmine\n');
    const seen: string[] = [];
    const answer: BilibiliFetch = async (url, init) => {
      seen.push(`${new URL(url).pathname} ${(init.headers as Record<string, string>).cookie ?? '-'}`);
      if (url === SPI) return new Response('', { status: 500 });
      return json({
        code: 0,
        data: { cid: 77, duration: 258, dash: { audio: [{ baseUrl: 'https://cdn.example/a' }] } },
      });
    };

    await new BilibiliAudioSource({ fetch: answer, cookiesFile: cookies }).locate(bvVideo);
    await new BilibiliAudioSource({ fetch: answer }).locate(bvVideo);

    expect(seen).toEqual([
      '/x/web-interface/view buvid3=mine',
      '/x/player/playurl buvid3=mine',
      '/x/frontend/finger/spi -',
      '/x/web-interface/view -',
      '/x/player/playurl -',
    ]);
  });

  it('fails the download, rather than the process, when the file cannot be written', async () => {
    const source = new BilibiliAudioSource({ fetch: async () => new Response('audio-bytes', { status: 200 }) });
    await expect(
      source.download({ durationSec: 1, urls: ['https://cdn.example/a'] }, path.join(tmpDir, 'missing-dir', 'a.m4a')),
    ).rejects.toThrow(/download_failed: .*ENOENT/);
  });

  it('refuses a paid episode the play API only previews', async () => {
    const fetchFn: BilibiliFetch = async (url) => {
      if (url.includes('/pgc/view/web/season'))
        return json({ code: 0, result: { episodes: [{ id: 1786841, cid: 31028743471, duration: 2785000 }] } });
      return json({ code: 0, result: { is_preview: 1, durl: [{ url: 'https://cdn.example/preview.mp4' }] } });
    };
    const source = new BilibiliAudioSource({ fetch: withDeviceId(fetchFn) });

    await expect(
      source.locate({
        platform: 'bilibili',
        videoId: 'ep1786841',
        canonicalUrl: 'https://www.bilibili.com/bangumi/play/ep1786841',
      }),
    ).rejects.toThrow(/only serves a preview/);
  });

  it('reports an API refusal with its code and message', async () => {
    const source = new BilibiliAudioSource({
      fetch: withDeviceId(async () => json({ code: -404, message: '啥都木有' })),
    });
    await expect(source.locate(bvVideo)).rejects.toThrow(
      'download_failed: Bilibili API /x/web-interface/view returned code -404 (啥都木有)',
    );
  });

  it('follows a media redirect only after checking the next hop is public', async () => {
    const requested: Array<{ url: string; redirect?: string }> = [];
    const fetchFn: BilibiliFetch = async (url, init) => {
      requested.push({ url, redirect: init.redirect });
      if (url === 'https://cdn.example/a')
        return new Response(null, { status: 302, headers: { location: 'https://edge.example/a?token=1' } });
      return new Response('ok', { status: 200 });
    };
    await new BilibiliAudioSource({ fetch: fetchFn }).download(
      { durationSec: 1, urls: ['https://cdn.example/a'] },
      path.join(tmpDir, 'r'),
    );
    expect(requested).toEqual([
      { url: 'https://cdn.example/a', redirect: 'manual' },
      { url: 'https://edge.example/a?token=1', redirect: 'manual' },
    ]);
    expect(fs.readFileSync(path.join(tmpDir, 'r'), 'utf8')).toBe('ok');
  });

  it('refuses a redirect to a private address and moves on to the next candidate', async () => {
    const requested: string[] = [];
    const fetchFn: BilibiliFetch = async (url) => {
      requested.push(url);
      if (url === 'https://cdn.example/a')
        return new Response(null, { status: 302, headers: { location: 'https://metadata.internal/latest?token=1' } });
      return new Response('ok', { status: 200 });
    };
    await new BilibiliAudioSource({ fetch: fetchFn }).download(
      { durationSec: 1, urls: ['https://cdn.example/a', 'https://backup.example/a'] },
      path.join(tmpDir, 'p'),
    );
    expect(requested).toEqual(['https://cdn.example/a', 'https://backup.example/a']);

    const only = new BilibiliAudioSource({ fetch: fetchFn }).download(
      { durationSec: 1, urls: ['https://cdn.example/a'] },
      path.join(tmpDir, 'q'),
    );
    await expect(only).rejects.toThrow('download_failed: audio host metadata.internal is not a public https address');
    await expect(only).rejects.not.toThrow(/token=/);
  });

  it('keeps credentials and signed queries out of download errors', async () => {
    const redirectToUserInfo: BilibiliFetch = async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://user:pass@cdn2.example/a?token=signed-secret' },
      });
    const failing = new BilibiliAudioSource({ fetch: redirectToUserInfo }).download(
      { durationSec: 1, urls: ['https://cdn.example/a'] },
      path.join(tmpDir, 'u'),
    );
    await expect(failing).rejects.toThrow('audio host cdn2.example is not a public https address');
    await expect(failing).rejects.not.toThrow(/pass|signed-secret/);

    const throwing: BilibiliFetch = async (url) => {
      throw new TypeError(`fetch failed for ${url}`);
    };
    const network = new BilibiliAudioSource({ fetch: throwing }).download(
      { durationSec: 1, urls: ['https://cdn.example/a?token=signed-secret'] },
      path.join(tmpDir, 'n'),
    );
    await expect(network).rejects.toThrow('request to audio host cdn.example failed');
    await expect(network).rejects.not.toThrow(/signed-secret/);
  });

  it('gives up after too many media redirects', async () => {
    let n = 0;
    const fetchFn: BilibiliFetch = async () =>
      new Response(null, { status: 302, headers: { location: `https://cdn.example/hop${++n}` } });
    await expect(
      new BilibiliAudioSource({ fetch: fetchFn }).download(
        { durationSec: 1, urls: ['https://cdn.example/a'] },
        path.join(tmpDir, 'l'),
      ),
    ).rejects.toThrow('redirected more than 5 times');
  });

  it('tries the backup URL when the first host fails', async () => {
    const fetchFn: BilibiliFetch = async (url) =>
      url.includes('bad') ? new Response('', { status: 403 }) : new Response('ok', { status: 200 });
    const source = new BilibiliAudioSource({ fetch: fetchFn });
    await source.download(
      { durationSec: 1, urls: ['https://bad.example/a', 'https://good.example/a'] },
      path.join(tmpDir, 'b'),
    );
    expect(fs.readFileSync(path.join(tmpDir, 'b'), 'utf8')).toBe('ok');
  });
});

describe('resolveB23ShortUrl', () => {
  it('follows redirects to the first bilibili.com address without fetching it', async () => {
    const fetched: string[] = [];
    const fetchFn: BilibiliFetch = async (url) => {
      fetched.push(url);
      return new Response(null, {
        status: 302,
        headers: { location: 'https://www.bilibili.com/video/BV1RNR4BKE9f/?share_source=copy' },
      });
    };

    await expect(resolveB23ShortUrl('https://b23.tv/CjXDyVQ', undefined, fetchFn)).resolves.toBe(
      'https://www.bilibili.com/video/BV1RNR4BKE9f/?share_source=copy',
    );
    expect(fetched).toEqual(['https://b23.tv/CjXDyVQ']);
  });

  it('fails when the short link does not redirect', async () => {
    await expect(
      resolveB23ShortUrl('https://b23.tv/missing', undefined, async () => new Response('gone', { status: 404 })),
    ).rejects.toThrow(/HTTP 404 without a redirect/);
  });
});
