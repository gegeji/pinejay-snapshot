import type { CliResource } from '../../../shared/contracts/cli-resource.js';

export const droppedMessagesResource: CliResource = {
  name: 'dropped-message',
  plural: 'dropped-messages',
  table: 'unregistered_senders',
  description:
    "Dropped message log — tracks messages that were dropped by the router or access gate. One row PER CHAT, keyed by (channel_type, platform_id): every dropped sender in the same chat shares that row, so message_count is the chat's total and user_id/sender_name identify only the FIRST sender seen there, not the sender of the latest drop. Reasons include: no_agent_wired (no wiring exists), no_agent_engaged (wiring exists but engage rules didn't fire), unknown_sender_strict (sender not recognized, strict policy), unknown_sender_request_approval (sender not recognized, approval requested).",
  idColumn: 'channel_type',
  columns: [
    { name: 'channel_type', type: 'string', description: 'Channel adapter type of the dropped message.' },
    { name: 'platform_id', type: 'string', description: 'Platform chat ID where the message was dropped.' },
    {
      name: 'user_id',
      type: 'string',
      description:
        'FIRST resolved sender on this chat, not the most recent — the upsert COALESCEs, so once set it never changes. Null until some drop resolves a sender.',
    },
    {
      name: 'sender_name',
      type: 'string',
      description: 'Display name of that same first resolved sender. Same COALESCE caveat as user_id.',
    },
    {
      name: 'reason',
      type: 'string',
      description: 'Why the message was dropped.',
      enum: ['no_agent_wired', 'no_agent_engaged', 'unknown_sender_strict', 'unknown_sender_request_approval'],
    },
    { name: 'messaging_group_id', type: 'string', description: 'Messaging group ID if resolved.' },
    { name: 'agent_group_id', type: 'string', description: 'Target agent group ID if resolved.' },
    {
      name: 'message_count',
      type: 'number',
      description:
        'Drops on this CHAT across all senders — the row is keyed by chat, not by sender, so this is not a per-sender count.',
    },
    { name: 'first_seen', type: 'string', description: 'First drop timestamp.' },
    { name: 'last_seen', type: 'string', description: 'Most recent drop timestamp.' },
  ],
  operations: { list: 'open' },
};
