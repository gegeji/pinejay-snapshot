import type { ChannelInboundPolicy } from '../../shared/contracts/host-hooks.js';
import { isOwner } from '../../core/permissions/db/user-roles.js';
import { listSwitchableChannels, switchLogicalChannel } from './index.js';
import {
  parseChCommand,
  formatList,
  formatSwitch,
  formatNotFound,
  formatAmbiguous,
  formatIndexOutOfRange,
  formatHelp,
} from './wechat-ch-command.js';

export type WechatChInput = {
  senderId: string;
  platformId: string;
  text: string;
};

export type WechatChOutcome =
  { kind: 'intercepted'; reply: string } | { kind: 'rejected' } | { kind: 'not-intercepted' };

function isWechatChCandidate(text: string): boolean {
  return parseChCommand(text) !== null;
}

function isWechatChForOwner(input: Pick<WechatChInput, 'senderId' | 'text'>): boolean {
  return isWechatChCandidate(input.text) && isOwner(input.senderId);
}

export function handleWechatTextForCh(input: WechatChInput): WechatChOutcome {
  const cmd = parseChCommand(input.text);
  if (!cmd) return { kind: 'not-intercepted' };
  if (!isOwner(input.senderId)) return { kind: 'rejected' };

  const endpoint = { channelType: 'wechat', platformId: input.platformId, threadId: null };

  switch (cmd.kind) {
    case 'help': {
      return { kind: 'intercepted', reply: formatHelp() };
    }
    case 'list': {
      const channels = listSwitchableChannels(input.senderId, endpoint);
      return { kind: 'intercepted', reply: formatList(channels) };
    }
    case 'switch': {
      const result = switchLogicalChannel({
        ...endpoint,
        selector: cmd.selector,
        requestingUserId: input.senderId,
      });
      if (result.ok) return { kind: 'intercepted', reply: formatSwitch(result) };
      switch (result.error) {
        case 'logical_channel_not_found':
          return { kind: 'intercepted', reply: formatNotFound(cmd.selector, result.suggestions, result.total) };
        case 'ambiguous':
          return { kind: 'intercepted', reply: formatAmbiguous(cmd.selector, result.candidates) };
        case 'index_out_of_range':
          return { kind: 'intercepted', reply: formatIndexOutOfRange(result.index, result.total) };
        case 'not_owner':
        case 'policy_blocked':
          return { kind: 'rejected' };
      }
    }
  }
}

export const wechatChInboundPolicy: ChannelInboundPolicy = {
  name: 'wechat /ch',
  channelTypes: ['wechat'],
  claims: (event) => !event.isGroup && isWechatChCandidate(event.text),
  accepts: (event) => isWechatChForOwner({ senderId: event.senderId ?? '', text: event.text }),
  handle(event) {
    const outcome = handleWechatTextForCh({
      senderId: event.senderId ?? '',
      platformId: event.platformId,
      text: event.text,
    });
    if (outcome.kind === 'intercepted') return { decision: 'handled', reason: 'ch-command', reply: outcome.reply };
    if (outcome.kind === 'rejected') return { decision: 'refused', reason: 'ch-command-rejected' };
    return { decision: 'continue' };
  },
};
