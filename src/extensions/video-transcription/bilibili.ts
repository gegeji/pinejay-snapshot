export interface CanonicalBilibiliUrl {
  videoId: string;
  bvid?: string;
  episodeId?: string;
  canonicalUrl: string;
}

const BVID_RE = /^BV[0-9A-Za-z]{10,}$/;
const EPISODE_RE = /^ep([0-9]+)$/;

export function canonicalizeBilibiliUrl(input: string): CanonicalBilibiliUrl {
  const trimmed = input.trim();
  const direct = extractBvid(trimmed);
  if (direct) return toCanonicalVideo(direct);

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch (err) {
    throw new Error('unsupported_url: expected a Bilibili BV id or video URL', { cause: err });
  }

  const host = url.hostname.toLowerCase();
  if (host === 'www.bilibili.com' || host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
    const videoMatch = url.pathname.match(/\/video\/(BV[0-9A-Za-z]{10,})/);
    if (videoMatch) return toCanonicalVideo(videoMatch[1]);

    const episodeMatch = url.pathname.match(/\/bangumi\/play\/(ep[0-9]+)(?:\/|$)/);
    if (episodeMatch) return toCanonicalEpisode(episodeMatch[1]);
  }

  if (host === 'b23.tv') {
    const match = url.pathname.match(/\/?(BV[0-9A-Za-z]{10,})/);
    if (match) return toCanonicalVideo(match[1]);
  }

  throw new Error('unsupported_url: expected a Bilibili BV id or video URL');
}

function extractBvid(value: string): string | null {
  return isBareBilibiliVideoId(value) ? value : null;
}

export function isBareBilibiliVideoId(value: string): boolean {
  return BVID_RE.test(value.trim());
}

function toCanonicalVideo(bvid: string): CanonicalBilibiliUrl {
  return {
    videoId: bvid,
    bvid,
    canonicalUrl: `https://www.bilibili.com/video/${bvid}/`,
  };
}

function toCanonicalEpisode(episode: string): CanonicalBilibiliUrl {
  const match = EPISODE_RE.exec(episode);
  if (!match) throw new Error('unsupported_url: invalid Bilibili bangumi episode id');
  return {
    videoId: episode,
    episodeId: match[1],
    canonicalUrl: `https://www.bilibili.com/bangumi/play/${episode}`,
  };
}
