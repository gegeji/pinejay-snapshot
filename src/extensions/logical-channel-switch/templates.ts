import type { LogicalChannelTemplates } from '../../shared/contracts/shared/logical-channel-binding-card.js';

let lookup: () => LogicalChannelTemplates | null = () => null;

export const topicTemplates = Object.freeze({
  set(next: () => LogicalChannelTemplates | null): void {
    lookup = next;
  },
  get(): LogicalChannelTemplates | null {
    return lookup();
  },
});
