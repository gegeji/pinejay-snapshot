import type { InboundHook } from '../../shared/contracts/host-hooks.js';
import type { PrefetchedLinkHint } from '../../shared/channels/canonical-message.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import { urlHash } from '../../core/inbound/inbound-documents.js';
import { prefetchUrls } from './url-prefetch.js';

export function createUrlPrefetchHook(): InboundHook {
  return {
    name: 'url prefetch',
    timeoutMs: null,
    async handle(content, context) {
      if (getGroupConfig(context.agentGroupId)?.urlPrefetch !== true) return undefined;
      if (!content.text) return undefined;

      const items = await prefetchUrls(content.text);
      if (items.length === 0) return undefined;

      const hints: PrefetchedLinkHint[] = items.map((it) => ({
        url: it.url,
        ...(it.title ? { title: it.title } : {}),
        source: it.source,
        size_bytes: Buffer.byteLength(it.content, 'utf8'),
        hash: urlHash(it.url),
      }));
      return {
        ...content,
        hints: { ...content.hints, prefetched_urls: hints },
        documents: [...content.documents, ...items],
      };
    },
  };
}
