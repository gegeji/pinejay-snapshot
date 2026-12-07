export interface CanonicalYouTubeUrl {
  videoId: string;
  canonicalUrl: string;
}

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const HOST_ALIASES = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);

export function canonicalizeYouTubeUrl(input: string): CanonicalYouTubeUrl {
  const trimmed = input.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch (err) {
    throw new Error('unsupported_url: expected a YouTube video URL', { cause: err });
  }
  const host = url.hostname.toLowerCase();

  if (host === 'youtu.be') {
    const id = stripLeadingSlash(url.pathname).split('/')[0] ?? '';
    return toCanonical(id);
  }

  if (HOST_ALIASES.has(host)) {
    if (url.pathname === '/watch' || url.pathname === '/watch/') {
      return toCanonical(url.searchParams.get('v') ?? '');
    }
    const segments = stripLeadingSlash(url.pathname).split('/');
    if (segments.length >= 2 && ['shorts', 'embed', 'live', 'v'].includes(segments[0])) {
      return toCanonical(segments[1]);
    }
  }

  throw new Error('unsupported_url: expected a YouTube video URL');
}

export function isYouTubeHost(host: string): boolean {
  const normalized = host.toLowerCase();
  return normalized === 'youtu.be' || HOST_ALIASES.has(normalized);
}

function stripLeadingSlash(pathname: string): string {
  return pathname.startsWith('/') ? pathname.slice(1) : pathname;
}

function toCanonical(videoId: string): CanonicalYouTubeUrl {
  if (!YOUTUBE_ID_RE.test(videoId)) throw new Error('unsupported_url: YouTube video id must be 11 base64url chars');
  return {
    videoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
  };
}
