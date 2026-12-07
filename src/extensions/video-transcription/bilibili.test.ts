import { describe, expect, it } from 'vitest';

import { canonicalizeBilibiliUrl } from './bilibili.js';

describe('canonicalizeBilibiliUrl', () => {
  it('accepts a bare BV id and returns the canonical video URL', () => {
    expect(canonicalizeBilibiliUrl('BV1xx411c7mD')).toEqual({
      videoId: 'BV1xx411c7mD',
      bvid: 'BV1xx411c7mD',
      canonicalUrl: 'https://www.bilibili.com/video/BV1xx411c7mD/',
    });
  });

  it('canonicalizes a Bilibili URL and strips tracking query params', () => {
    expect(
      canonicalizeBilibiliUrl(
        'https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333.337.search-card.all.click&t=12',
      ),
    ).toEqual({
      videoId: 'BV1xx411c7mD',
      bvid: 'BV1xx411c7mD',
      canonicalUrl: 'https://www.bilibili.com/video/BV1xx411c7mD/',
    });
  });

  it('accepts short Bilibili video URLs', () => {
    expect(canonicalizeBilibiliUrl('https://b23.tv/BV1xx411c7mD')).toEqual({
      videoId: 'BV1xx411c7mD',
      bvid: 'BV1xx411c7mD',
      canonicalUrl: 'https://www.bilibili.com/video/BV1xx411c7mD/',
    });
  });

  it('canonicalizes a bangumi episode URL and strips tracking parameters', () => {
    expect(
      canonicalizeBilibiliUrl('https://www.bilibili.com/bangumi/play/ep3605989?from_spmid=666.19.0.0#reply'),
    ).toEqual({
      videoId: 'ep3605989',
      episodeId: '3605989',
      canonicalUrl: 'https://www.bilibili.com/bangumi/play/ep3605989',
    });
  });

  it('rejects unsupported URLs before a host job is created', () => {
    expect(() => canonicalizeBilibiliUrl('https://example.com/video/BV1xx411c7mD')).toThrow(/unsupported_url/);
  });
});
