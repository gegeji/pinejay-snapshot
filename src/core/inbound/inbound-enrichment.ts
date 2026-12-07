import type { InboundContent, InboundHookContext } from '../../shared/contracts/host-hooks.js';

type InboundEnrichment = (content: InboundContent, context: InboundHookContext) => Promise<InboundContent>;

let enrichment: InboundEnrichment = async (content) => content;

export function installInboundEnrichment(next: InboundEnrichment): void {
  enrichment = next;
}

export function enrichInbound(content: InboundContent, context: InboundHookContext): Promise<InboundContent> {
  return enrichment(content, context);
}
