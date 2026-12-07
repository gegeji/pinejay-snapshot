import fs from 'fs';
import path from 'path';

import { getCurrentTurn } from '../../core/db/current-turn.js';
import { findByName, getAllDestinations } from '../../core/destinations.js';
import {
  getMessageIdBySeq,
  getRoutingBySeq,
  mintIdempotentOutboundId,
  writeMessageOutIdempotent,
  type WriteMessageOut,
} from '../../core/db/messages-out.js';
import { getCurrentReplyRouting, getSessionRouting } from '../../core/db/session-routing.js';
import { newId } from '@shared/ids.js';
import { codexSensitiveExtras } from '../providers/codex-guard-hook.js';
import { openOutboundFile, type OutboundFileOpen } from '../providers/tool-guards.js';
import {
  currentProactiveTurn,
  outboundRowExists,
  proactiveSendsToday,
  PROACTIVE_DAILY_LIMIT,
} from './proactive-turn.js';
import { registerModuleTools } from './server.js';
import { z } from 'zod';

import { defineTool, err, ok } from './types.js';

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

function generateId(): string {
  return newId('msg');
}

function writeOutboundDeduped(msg: Omit<WriteMessageOut, 'id'>): { id: string; seq: number; deduped: boolean } {
  const id = mintIdempotentOutboundId(msg) ?? generateId();
  const result = writeMessageOutIdempotent({ ...msg, id });
  return { id, ...result };
}

function destinationList(): string {
  const all = getAllDestinations();
  if (all.length === 0) return '(none)';
  return all.map((d) => d.name).join(', ');
}

export function resolveRouting(
  to: string | undefined,
): { channel_type: string; platform_id: string; thread_id: string | null; resolvedName: string } | { error: string } {
  if (!to || to === 'current') {
    const session = getCurrentReplyRouting();
    if (session.channel_type && session.platform_id) {
      return {
        channel_type: session.channel_type,
        platform_id: session.platform_id,
        thread_id: session.thread_id,
        resolvedName: '(current conversation)',
      };
    }
    const all = getAllDestinations();
    if (all.length === 0) return { error: 'No destinations configured.' };
    if (all.length > 1) {
      return {
        error: `You have multiple destinations — specify "to". Options: ${all.map((d) => d.name).join(', ')}`,
      };
    }
    to = all[0].name;
  }
  const dest = findByName(to);
  if (!dest) return { error: `Unknown destination "${to}". Known: ${destinationList()}` };
  if (dest.type === 'channel') {
    const session = getSessionRouting();
    const threadId =
      session.channel_type === dest.channelType && session.platform_id === dest.platformId ? session.thread_id : null;
    return {
      channel_type: dest.channelType!,
      platform_id: dest.platformId!,
      thread_id: threadId,
      resolvedName: to,
    };
  }
  return { channel_type: 'agent', platform_id: dest.agentGroupId!, thread_id: null, resolvedName: to };
}

type Routing = Exclude<ReturnType<typeof resolveRouting>, { error: string }>;

function proactiveRouting(
  to: string | undefined,
  row: Omit<WriteMessageOut, 'id' | 'platform_id' | 'channel_type' | 'thread_id'>,
): { routing: Routing } | { error: string } | null {
  const turn = currentProactiveTurn();
  if (!turn) return null;
  const { channel_type, platform_id, thread_id } = turn.route;
  if (!channel_type || !platform_id) return null;
  if (to && to !== 'current') {
    const named = resolveRouting(to);
    if ('error' in named) return named;
    if (named.channel_type !== channel_type || named.platform_id !== platform_id) {
      return { error: 'In a mail check or a quiet follow-up, messages go only to the private chat. Leave out `to`.' };
    }
  }
  const routing: Routing = { channel_type, platform_id, thread_id, resolvedName: 'the private chat' };
  const id = mintIdempotentOutboundId({ ...row, channel_type, platform_id, thread_id });
  if (id && outboundRowExists(id)) return { routing };
  const sent = proactiveSendsToday(new Date(), turn.sentElsewhereToday);
  if (sent >= PROACTIVE_DAILY_LIMIT) {
    return {
      error:
        `Not sent: mail checks and quiet follow-ups may send ${PROACTIVE_DAILY_LIMIT} messages a day, ` +
        `and ${sent} went out today. If it can wait, schedule a quiet follow-up for tomorrow morning.`,
    };
  }
  return { routing };
}

export const sendMessage = defineTool({
  name: 'send_message',
  description: 'Send a message to a named destination. If you have only one destination, you can omit `to`.',
  input: z.object({
    to: z
      .string()
      .optional()
      .describe('Destination name (e.g., "family", "worker-1"). Optional if you have only one destination.'),
    text: z.string().describe('Message content'),
    basis: z
      .string()
      .optional()
      .describe(
        'Optional. What you checked to say this, in a line or two. Shown collapsed under the message where the ' +
          'channel supports it, otherwise after the message.',
      ),
  }),
  async handler({ to, text, basis: rawBasis }) {
    if (!text) return err('text is required');
    const basis = rawBasis?.trim() ?? '';

    const content = basis ? { text: `${text}\n\n${basis}`, body: text, basis } : { text };
    const row = {
      in_reply_to: getCurrentTurn()?.inReplyTo ?? null,
      kind: 'chat',
      content: JSON.stringify(content),
    };
    const proactive = proactiveRouting(to, row);
    if (proactive && 'error' in proactive) return err(proactive.error);
    const routing = proactive ? proactive.routing : resolveRouting(to);
    if ('error' in routing) return err(routing.error);

    const { seq, deduped } = writeOutboundDeduped({
      ...row,
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
    });

    log(`send_message: #${seq} → ${routing.resolvedName}${deduped ? ' (deduped: already written this turn)' : ''}`);
    return ok(`Message sent to ${routing.resolvedName} (id: ${seq})`);
  },
});

export const sendFile = defineTool({
  name: 'send_file',
  description: 'Send a file to a named destination. If you have only one destination, you can omit `to`.',
  input: z.object({
    to: z.string().optional().describe('Destination name. Optional if you have only one destination.'),
    path: z.string().describe('File path (relative to /workspace/agent/ or absolute)'),
    text: z.string().optional().describe('Optional accompanying message'),
    filename: z.string().optional().describe('Display name (default: basename of path)'),
  }),
  async handler({ to, path: filePath, text, filename }) {
    if (!filePath) return err('path is required');
    return sendFileBatch({ files: [{ path: filePath, filename }], text, to });
  },
});

export function openOutboundPath(toolName: string, rawPath: string, cwd: string): OutboundFileOpen {
  return openOutboundFile(toolName, rawPath, cwd, codexSensitiveExtras());
}

function copyFromDescriptor(fd: number, destination: string): void {
  const out = fs.openSync(destination, 'w');
  try {
    const buffer = Buffer.allocUnsafe(1 << 20);
    let position = 0;
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, position);
      if (read === 0) break;
      fs.writeSync(out, buffer, 0, read);
      position += read;
    }
  } finally {
    fs.closeSync(out);
  }
}

export interface SendFileDirs {
  workspace: string;
  outbox: string;
}

const CONTAINER_SEND_FILE_DIRS: SendFileDirs = { workspace: '/workspace/agent', outbox: '/workspace/outbox' };

export async function sendFileBatch(
  args: {
    files: Array<{ path: string; filename?: string }>;
    text?: string;
    to?: string;
  },
  dirs: SendFileDirs = CONTAINER_SEND_FILE_DIRS,
) {
  const routing = resolveRouting(args.to);
  if ('error' in routing) return err(routing.error);
  if (!args.files.length) return err('files are required');
  const files: Array<{ fd: number; filename: string }> = [];
  try {
    for (const file of args.files) {
      const resolvedPath = path.isAbsolute(file.path) ? file.path : path.resolve(dirs.workspace, file.path);
      const opened = openOutboundPath('send_file', file.path, dirs.workspace);
      if ('verdict' in opened) {
        log(`send_file: blocked sensitive-path access — ${opened.verdict.reason}`);
        return err(opened.verdict.stopReason);
      }
      if ('error' in opened) {
        if (opened.error === 'not-regular') return err(`Path is not a regular file: ${resolvedPath}`);
        if (opened.error === 'changed') return err(`File changed while it was being checked: ${resolvedPath}`);
        return err(`File not found: ${resolvedPath}`);
      }
      files.push({ fd: opened.fd, filename: file.filename || path.basename(resolvedPath) });
    }
    for (const file of files) {
      if (path.basename(file.filename) !== file.filename) return err('filename must be a basename');
    }
    if (new Set(files.map((file) => file.filename)).size !== files.length) return err('file names must be unique');
    return stageAndQueue(routing, files, args.text, dirs);
  } finally {
    for (const file of files) fs.closeSync(file.fd);
  }
}

function stageAndQueue(
  routing: Exclude<ReturnType<typeof resolveRouting>, { error: string }>,
  files: Array<{ fd: number; filename: string }>,
  text: string | undefined,
  dirs: SendFileDirs,
) {
  const row: Omit<WriteMessageOut, 'id'> = {
    in_reply_to: getCurrentTurn()?.inReplyTo ?? null,
    kind: 'chat',
    platform_id: routing.platform_id,
    channel_type: routing.channel_type,
    thread_id: routing.thread_id,
    content: JSON.stringify({ text: text || '', files: files.map((file) => file.filename) }),
  };
  const id = mintIdempotentOutboundId(row) ?? generateId();

  const outboxDir = path.join(dirs.outbox, id);
  fs.mkdirSync(outboxDir, { recursive: true });
  for (const file of files) copyFromDescriptor(file.fd, path.join(outboxDir, file.filename));

  const { deduped } = writeMessageOutIdempotent({ ...row, id });

  log(
    `send_file: ${id} → ${routing.resolvedName} (${files.map((file) => file.filename).join(', ')})${deduped ? ' (deduped)' : ''}`,
  );
  return ok(`Files sent to ${routing.resolvedName} (id: ${id}, count: ${files.length})`);
}

function numericMessageId(args: Record<string, unknown>): Record<string, unknown> {
  return typeof args.messageId === 'string' && /^\d+$/.test(args.messageId)
    ? { ...args, messageId: Number(args.messageId) }
    : args;
}

export const editMessage = defineTool({
  name: 'edit_message',
  description: 'Edit a previously sent message. Targets the same destination the original message was sent to.',
  input: z.object({
    messageId: z.int().describe('Message ID (the numeric id shown in messages)'),
    text: z.string().describe('New message content'),
  }),
  prepare: numericMessageId,
  async handler({ messageId: seq, text }) {
    if (!seq || !text) return err('messageId and text are required');

    const platformId = getMessageIdBySeq(seq);
    if (!platformId) return err(`Message #${seq} not found`);

    const routing = getRoutingBySeq(seq);
    if (!routing || !routing.channel_type || !routing.platform_id) {
      return err(`Cannot determine destination for message #${seq}`);
    }

    writeOutboundDeduped({
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ operation: 'edit', messageId: platformId, text }),
    });

    log(`edit_message: #${seq} → ${platformId}`);
    return ok(`Message edit queued for #${seq}`);
  },
});

export const addReaction = defineTool({
  name: 'add_reaction',
  description: 'Add an emoji reaction to a message.',
  input: z.object({
    messageId: z.int().describe('Message ID (the numeric id shown in messages)'),
    emoji: z.string().describe('Emoji name (e.g., thumbs_up, heart, check)'),
  }),
  prepare: numericMessageId,
  async handler({ messageId: seq, emoji }) {
    if (!seq || !emoji) return err('messageId and emoji are required');

    const platformId = getMessageIdBySeq(seq);
    if (!platformId) return err(`Message #${seq} not found`);

    const routing = getRoutingBySeq(seq);
    if (!routing || !routing.channel_type || !routing.platform_id) {
      return err(`Cannot determine destination for message #${seq}`);
    }

    writeOutboundDeduped({
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ operation: 'reaction', messageId: platformId, emoji }),
    });

    log(`add_reaction: #${seq} → ${emoji} on ${platformId}`);
    return ok(`Reaction queued for #${seq}`);
  },
});

registerModuleTools('core', null, [sendMessage, sendFile, editMessage, addReaction]);
