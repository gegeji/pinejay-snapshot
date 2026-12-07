import { describe, expect, it } from 'vitest';

import { canonicalizeVideoUrl, videoUrlHash } from './video-url.js';

describe('canonicalizeVideoUrl', () => {
  it('routes bare BV ids to the bilibili canonicalizer', () => {
    expect(canonicalizeVideoUrl('BV1xx411c7mD')).toEqual({
      platform: 'bilibili',
      videoId: 'BV1xx411c7mD',
      canonicalUrl: 'https://www.bilibili.com/video/BV1xx411c7mD/',
    });
  });

  it('routes bilibili URLs to the bilibili canonicalizer', () => {
    expect(canonicalizeVideoUrl('https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=x')).toEqual({
      platform: 'bilibili',
      videoId: 'BV1xx411c7mD',
      canonicalUrl: 'https://www.bilibili.com/video/BV1xx411c7mD/',
    });
  });

  it('routes Bilibili bangumi episode URLs without translating through an anonymous API', () => {
    expect(canonicalizeVideoUrl('https://www.bilibili.com/bangumi/play/ep3605989?from_spmid=x')).toEqual({
      platform: 'bilibili',
      videoId: 'ep3605989',
      canonicalUrl: 'https://www.bilibili.com/bangumi/play/ep3605989',
    });
  });

  it('routes youtube long URLs to the youtube canonicalizer', () => {
    expect(canonicalizeVideoUrl('https://www.youtube.com/watch?v=TTCDLykCk5I')).toEqual({
      platform: 'youtube',
      videoId: 'TTCDLykCk5I',
      canonicalUrl: 'https://www.youtube.com/watch?v=TTCDLykCk5I',
    });
  });

  it('routes youtu.be short URLs (with si tracking) to the youtube canonicalizer', () => {
    expect(canonicalizeVideoUrl('https://youtu.be/TTCDLykCk5I?si=r3Ux5iNdsJodISZW')).toEqual({
      platform: 'youtube',
      videoId: 'TTCDLykCk5I',
      canonicalUrl: 'https://www.youtube.com/watch?v=TTCDLykCk5I',
    });
  });

  it('rejects unknown hosts with an unsupported_url error', () => {
    expect(() => canonicalizeVideoUrl('https://vimeo.com/12345')).toThrow(/unsupported_url/);
  });
});

describe('videoUrlHash', () => {
  it('computes a stable 16-character sha256 prefix', () => {
    expect(videoUrlHash('https://www.bilibili.com/video/BV1xx411c7mD/')).toBe('5ead41994208f468');
    expect(videoUrlHash('https://www.bilibili.com/video/BV1xx411c7mD/')).toMatch(/^[0-9a-f]{16}$/);
  });

  it('produces distinct hashes per canonical URL', () => {
    expect(videoUrlHash('https://www.youtube.com/watch?v=TTCDLykCk5I')).not.toBe(
      videoUrlHash('https://www.bilibili.com/video/BV1xx411c7mD/'),
    );
  });
});
