import { createHash } from 'node:crypto';

import { canonicalizeBilibiliUrl } from './bilibili.js';
import { canonicalizeYouTubeUrl, isYouTubeHost } from './youtube.js';

export type VideoPlatform = 'bilibili' | 'youtube';

export interface CanonicalVideoUrl {
  platform: VideoPlatform;
  videoId: string;
  canonicalUrl: string;
}

export function canonicalizeVideoUrl(input: string): CanonicalVideoUrl {
  const trimmed = input.trim();
  if (!trimmed) throw new Error('unsupported_url: empty input');

  let host: string | null;
  try {
    host = new URL(trimmed).hostname.toLowerCase();
  } catch {
    host = null;
  }

  if (host && isYouTubeHost(host)) {
    const result = canonicalizeYouTubeUrl(trimmed);
    return { platform: 'youtube', videoId: result.videoId, canonicalUrl: result.canonicalUrl };
  }

  const result = canonicalizeBilibiliUrl(trimmed);
  return { platform: 'bilibili', videoId: result.videoId, canonicalUrl: result.canonicalUrl };
}

export function videoUrlHash(canonicalUrl: string): string {
  return createHash('sha256').update(canonicalUrl).digest('hex').slice(0, 16);
}
