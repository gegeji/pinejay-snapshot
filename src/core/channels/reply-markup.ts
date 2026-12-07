import type { ChannelAdapter } from '../../shared/channels/adapter.js';
import { getChannelAdapter } from '../../shared/channels/channel-registry.js';
import type { ChannelRoute, ReplyMarkupEdit } from '../../shared/contracts/host-capabilities.js';

export async function editDeliveredReplyMarkup(
  route: ChannelRoute,
  platformMessageId: string,
  markup: ReplyMarkupEdit,
  lookup: (channelType: string) => ChannelAdapter | undefined = getChannelAdapter,
): Promise<'edited' | 'unsupported'> {
  const adapter = route.channelType ? lookup(route.channelType) : undefined;
  if (!adapter?.editReplyMarkup || !route.platformId) return 'unsupported';
  await adapter.editReplyMarkup(route.platformId, route.threadId, platformMessageId, markup.buttons);
  return 'edited';
}
