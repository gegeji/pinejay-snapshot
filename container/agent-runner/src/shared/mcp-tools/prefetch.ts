import { createHash } from 'node:crypto';
import { Database } from 'bun:sqlite';

import { registerModuleTools } from './server.js';
import { z } from 'zod';

import { defineTool, err, ok } from './types.js';

const DEFAULT_INBOUND_PATH = '/workspace/inbound.db';

function inboundPath(): string {
  return process.env.NANOCLAW_INBOUND_DB || DEFAULT_INBOUND_PATH;
}

export function urlHash(url: string): string {
  return createHash('sha256').update(url).digest('hex').slice(0, 16);
}

export type PrefetchHit = {
  content: string;
  title: string | null;
  source: string;
  fetched_at: string;
};
export type PrefetchMiss = { error: 'not_cached' };

export function readPrefetchedUrl(inboundDbPath: string, url: string): PrefetchHit | PrefetchMiss {
  const db = new Database(inboundDbPath, { readonly: true });
  try {
    const row = db
      .prepare(
        `SELECT content_text, title, source, fetched_at
         FROM prefetched_content WHERE url_hash = ?`,
      )
      .get(urlHash(url)) as
      { content_text: string; title: string | null; source: string; fetched_at: string } | undefined;
    if (!row) return { error: 'not_cached' };
    return {
      content: row.content_text,
      title: row.title,
      source: row.source,
      fetched_at: row.fetched_at,
    };
  } finally {
    db.close();
  }
}

export const readPrefetchedUrlTool = defineTool({
  name: 'read_prefetched_url',
  description:
    'Read the host-cached body of an X status URL or WeChat 公众号 URL that was prefetched into this session\'s inbound.db. Returns {content, title, source, fetched_at} on hit, or {error: "not_cached"} if the URL is not in the cache. When you see <prefetched_link url="..."/> in a chat message, call this tool with that url to retrieve the body — do NOT use WebFetch on prefetched URLs (it would refetch from the network unnecessarily).',
  input: z.object({
    url: z.string().describe('The URL from a <prefetched_link/> element to retrieve the cached body for.'),
  }),
  async handler({ url }) {
    if (url.length === 0) {
      return err('url is required');
    }
    const result = readPrefetchedUrl(inboundPath(), url);
    return ok(JSON.stringify(result));
  },
});

registerModuleTools('prefetch', 'x-browser', [readPrefetchedUrlTool]);
