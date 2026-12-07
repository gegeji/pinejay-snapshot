import fs from 'fs';
import path from 'path';

import { AGENT_ERROR_FIELD } from '@shared/outbound-content.js';
import { TURN_CRASH_MAX_TRIES } from '@shared/runtime-event-kinds.js';
import type { MessageInRow } from './db/messages-in.js';

import { getCurrentTurn } from './db/current-turn.js';
import {
  mintIdempotentOutboundId,
  writeMessageOut,
  writeMessageOutIdempotent,
  type WriteMessageOut,
} from './db/messages-out.js';
import { getSessionRouting } from './db/session-routing.js';
import { findByName, getAllDestinations, type DestinationEntry } from './destinations.js';
import { stripInternalTags, type RoutingContext } from './formatter.js';
import { parseMessageBlocks } from './message-blocks.js';
import type { ProviderEvent } from '../shared/providers/types.js';
import { writeStructuredError } from './structured-events.js';
import { newId } from '@shared/ids.js';

function log(msg: string): void {
  console.error(`[poll-loop] ${msg}`);
}

function generateId(): string {
  return newId('msg');
}

export function deliverTurnFailureNotice(routing: RoutingContext, detail: string): void {
  writeAutomaticReply({
    in_reply_to: routing.inReplyTo,
    kind: 'chat',
    platform_id: routing.platformId,
    channel_type: routing.channelType,
    thread_id: routing.threadId,
    content: JSON.stringify({ text: `⚠️ 本轮未能生成回复:${detail}`, [AGENT_ERROR_FIELD]: true }),
  });
}

function parksOnCrash(row: Pick<MessageInRow, 'content'>): boolean {
  try {
    return (JSON.parse(row.content) as { replayPolicy?: unknown }).replayPolicy === 'park';
  } catch {
    return false;
  }
}

export function toolGuardStartupNotice(batch: Pick<MessageInRow, 'tries' | 'content'>[]): string | null {
  const replayable = batch.filter((row) => !parksOnCrash(row));
  if (replayable.some((row) => row.tries >= TURN_CRASH_MAX_TRIES)) {
    return '重试多次后仍然无法启动，这条消息没有处理，请稍后重新发送。';
  }
  if (replayable.length > 0 && replayable.every((row) => row.tries === 0)) {
    return '启动时出了问题，正在自动重试，成功后会回复这条消息。';
  }
  return null;
}

export function deliverErrorResult(text: string, routing: RoutingContext): string {
  return writeAutomaticReply({
    in_reply_to: routing.inReplyTo,
    kind: 'chat',
    platform_id: routing.platformId,
    channel_type: routing.channelType,
    thread_id: routing.threadId,
    content: JSON.stringify({ text, [AGENT_ERROR_FIELD]: true }),
  });
}

function writeAutomaticReply(message: Omit<WriteMessageOut, 'id'>): string {
  const id = mintIdempotentOutboundId(message) ?? generateId();
  writeMessageOutIdempotent({ ...message, id });
  return id;
}

export function deliverGeneratedImage(
  event: Extract<ProviderEvent, { type: 'generated-image' }>,
  routing: RoutingContext,
  outboxRoot = '/workspace/outbox',
): string {
  const sourcePath = path.resolve(event.path);
  if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
    throw new Error(`generated image file is missing: ${event.path}`);
  }

  const id = generateId();
  const requestedName = path.basename(event.filename || sourcePath);
  const filename = requestedName && requestedName !== '.' ? requestedName : `generated-image-${id}.png`;
  const outboxDir = path.join(outboxRoot, id);
  fs.mkdirSync(outboxDir, { recursive: true });
  fs.copyFileSync(sourcePath, path.join(outboxDir, filename), fs.constants.COPYFILE_EXCL);

  writeMessageOut({
    id,
    in_reply_to: routing.inReplyTo,
    kind: 'chat',
    platform_id: routing.platformId,
    channel_type: routing.channelType,
    thread_id: routing.threadId,
    content: JSON.stringify({ text: '', files: [filename] }),
  });
  return id;
}

export function dispatchResultText(text: string, routing: RoutingContext): string | null {
  let sent = 0;
  const scratchpadParts: string[] = [];
  let firstWrittenId: string | null = null;

  for (const segment of parseMessageBlocks(text)) {
    if (segment.kind === 'text') {
      scratchpadParts.push(segment.text);
      continue;
    }
    const toName = segment.to;
    const body = segment.body;

    const dest = findByName(toName);
    if (!dest) {
      if (
        routing.channelType &&
        routing.platformId &&
        toName === `unknown:${routing.channelType}:${routing.platformId}`
      ) {
        const id = writeAutomaticReply({
          in_reply_to: routing.inReplyTo,
          kind: 'chat',
          platform_id: routing.platformId,
          channel_type: routing.channelType,
          thread_id: routing.threadId,
          content: JSON.stringify({ text: body }),
        });
        if (firstWrittenId === null) firstWrittenId = id;
        sent++;
        continue;
      }
      log(`Unknown destination in <message to="${toName}">, dropping block`);
      writeStructuredError({
        severity: 'warn',
        summary: `Unknown destination "${toName}" — dropping message block`,
        detail: {
          kind: 'agent.unknown-destination',
          toName,
          droppedBodyPreview: body.slice(0, 500),
          channelType: routing.channelType ?? undefined,
          platformId: routing.platformId ?? undefined,
          threadId: routing.threadId ?? undefined,
        },
      });
      scratchpadParts.push(`[dropped: unknown destination "${toName}"]`);
      continue;
    }
    const writtenId = sendToDestination(dest, body, routing);
    if (firstWrittenId === null) firstWrittenId = writtenId;
    sent++;
  }

  const scratchpad = stripInternalTags(scratchpadParts.join(''));

  if (sent === 0 && scratchpad) {
    if (routing.channelType && routing.platformId) {
      const id = writeAutomaticReply({
        in_reply_to: routing.inReplyTo,
        kind: 'chat',
        platform_id: routing.platformId,
        channel_type: routing.channelType,
        thread_id: routing.threadId,
        content: JSON.stringify({ text: scratchpad }),
      });
      return id;
    }
    const sessionRouting = getSessionRouting();
    if (sessionRouting.channel_type && sessionRouting.platform_id) {
      const id = writeAutomaticReply({
        in_reply_to: routing.inReplyTo,
        kind: 'chat',
        platform_id: sessionRouting.platform_id,
        channel_type: sessionRouting.channel_type,
        thread_id: sessionRouting.thread_id,
        content: JSON.stringify({ text: scratchpad }),
      });
      return id;
    }
    const all = getAllDestinations();
    if (all.length === 1) {
      const writtenId = sendToDestination(all[0], scratchpad, routing);
      return writtenId;
    }
  }

  if (scratchpad) {
    log(`[scratchpad] ${scratchpad.slice(0, 500)}${scratchpad.length > 500 ? '…' : ''}`);
  }

  if (sent === 0 && text.trim()) {
    log(`WARNING: agent output had no <message to="..."> blocks — nothing was sent`);
    const severity = getAllDestinations().length === 0 || !scratchpad ? 'info' : 'warn';
    writeStructuredError({
      severity,
      summary: 'Agent output had no <message> blocks and no fallback channel',
      detail: {
        kind: 'agent.no-message-blocks',
        turnClassification: getCurrentTurn()?.classification,
        sourceTaskId: getCurrentTurn()?.taskId,
        droppedTextLength: text.length,
        droppedTextPreview: text.slice(0, 500),
        channelType: routing.channelType ?? undefined,
        platformId: routing.platformId ?? undefined,
        threadId: routing.threadId ?? undefined,
      },
    });
  }

  return firstWrittenId;
}

function sendToDestination(dest: DestinationEntry, body: string, routing: RoutingContext): string {
  const platformId = dest.type === 'channel' ? dest.platformId! : dest.agentGroupId!;
  const channelType = dest.type === 'channel' ? dest.channelType! : 'agent';
  return writeAutomaticReply({
    in_reply_to: routing.inReplyTo,
    kind: 'chat',
    platform_id: platformId,
    channel_type: channelType,
    thread_id: routing.threadId,
    content: JSON.stringify({ text: body }),
  });
}
