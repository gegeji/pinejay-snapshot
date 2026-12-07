import { describe, expect, it } from 'vitest';

import { canonicalizeYouTubeUrl } from './youtube.js';

describe('canonicalizeYouTubeUrl', () => {
  it('canonicalizes the long-form watch URL and strips tracking params', () => {
    expect(
      canonicalizeYouTubeUrl('https://www.youtube.com/watch?v=TTCDLykCk5I&list=PLAB&t=42s&feature=share&pp=ygUH'),
    ).toEqual({
      videoId: 'TTCDLykCk5I',
      canonicalUrl: 'https://www.youtube.com/watch?v=TTCDLykCk5I',
    });
  });

  it('canonicalizes the youtu.be share short link including ?si= tracking', () => {
    expect(canonicalizeYouTubeUrl('https://youtu.be/TTCDLykCk5I?si=r3Ux5iNdsJodISZW')).toEqual({
      videoId: 'TTCDLykCk5I',
      canonicalUrl: 'https://www.youtube.com/watch?v=TTCDLykCk5I',
    });
  });

  it('normalizes mobile, music, and bare-domain hosts to the www watch URL', () => {
    for (const host of ['m.youtube.com', 'music.youtube.com', 'youtube.com']) {
      expect(canonicalizeYouTubeUrl(`https://${host}/watch?v=TTCDLykCk5I`)).toEqual({
        videoId: 'TTCDLykCk5I',
        canonicalUrl: 'https://www.youtube.com/watch?v=TTCDLykCk5I',
      });
    }
  });

  it('accepts shorts, embed, and live URL surfaces', () => {
    for (const path of ['shorts', 'embed', 'live', 'v']) {
      expect(canonicalizeYouTubeUrl(`https://www.youtube.com/${path}/TTCDLykCk5I`)).toEqual({
        videoId: 'TTCDLykCk5I',
        canonicalUrl: 'https://www.youtube.com/watch?v=TTCDLykCk5I',
      });
    }
  });

  it('rejects watch URLs that omit the v param', () => {
    expect(() => canonicalizeYouTubeUrl('https://www.youtube.com/watch?list=PLAB')).toThrow(/unsupported_url/);
  });

  it('rejects ids that are not 11 base64url chars', () => {
    expect(() => canonicalizeYouTubeUrl('https://youtu.be/short')).toThrow(/unsupported_url/);
    expect(() => canonicalizeYouTubeUrl('https://youtu.be/12345678901extra')).toThrow(/unsupported_url/);
  });

  it('rejects non-YouTube hosts', () => {
    expect(() => canonicalizeYouTubeUrl('https://example.com/watch?v=TTCDLykCk5I')).toThrow(/unsupported_url/);
  });

  it('rejects malformed URLs', () => {
    expect(() => canonicalizeYouTubeUrl('not a url')).toThrow(/unsupported_url/);
  });
});
