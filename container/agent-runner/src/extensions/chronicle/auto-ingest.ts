import path from 'node:path';

import { enqueueChronicleCommand } from './chronicle-enqueue.js';
import type { MessageInRow } from '../../core/db/messages-in.js';
import { resolveTimezone } from '@shared/timezone.js';

import { TIMEZONE } from '../../core/timezone.js';

const CHRONICLE_AGENT_GROUP_ID = 'chronicle_agent';
const DEFAULT_ACTOR = '对话官';

export interface ChronicleIngestOptions {
  agentGroupId?: string;
  cwd?: string;
  dbPath?: string;
  actor?: string;
  timezone?: string;
}

export interface ChronicleIngestResult {
  enqueued: number;
  skipped: number;
}

interface ChronicleFragment {
  messageId: string;
  rawText: string;
  sourceMessageIds: string;
  conversationDate: string;
}

export function ingestChronicleMessages(
  messages: MessageInRow[],
  options: ChronicleIngestOptions = {},
): ChronicleIngestResult {
  if (options.agentGroupId !== CHRONICLE_AGENT_GROUP_ID) return { enqueued: 0, skipped: 0 };

  void options.dbPath;
  void path;

  const { fragments, skipped } = extractFragments(messages, options.timezone ?? TIMEZONE);
  if (fragments.length === 0) return { enqueued: 0, skipped };

  const actor = options.actor ?? DEFAULT_ACTOR;

  let enqueued = 0;
  for (const fragment of fragments) {
    enqueueChronicleCommand({
      op: 'add-fragment-if-new',
      argv: [fragment.rawText, fragment.sourceMessageIds, fragment.conversationDate, 'self'],
      actor,
    });
    enqueued++;
  }

  return { enqueued, skipped };
}

function extractFragments(
  messages: MessageInRow[],
  timezone: string,
): { fragments: ChronicleFragment[]; skipped: number } {
  const fragments: ChronicleFragment[] = [];
  let skipped = 0;
  for (const msg of messages) {
    if (msg.kind !== 'chat' && msg.kind !== 'chat-sdk') continue;

    const text = extractArchiveText(msg.content).trim();
    if (!text || text.startsWith('/')) {
      skipped++;
      continue;
    }

    fragments.push({
      messageId: msg.id,
      rawText: text,
      sourceMessageIds: JSON.stringify([msg.id]),
      conversationDate: localDate(msg.timestamp, timezone),
    });
  }
  return { fragments, skipped };
}

function extractArchiveText(content: string): string {
  try {
    const parsed = JSON.parse(content) as { text?: unknown; attachments?: unknown };
    const text = typeof parsed.text === 'string' ? parsed.text.trim() : '';
    const attachmentText = formatAttachmentMarkers(parsed.attachments);
    return [text, attachmentText].filter(Boolean).join('\n');
  } catch {
    return content;
  }
}

function formatAttachmentMarkers(attachments: unknown): string {
  if (!Array.isArray(attachments) || attachments.length === 0) return '';
  return attachments
    .map((att) => {
      if (!att || typeof att !== 'object') return '';
      const record = att as Record<string, unknown>;
      const type = typeof record.type === 'string' ? record.type : 'file';
      const name =
        typeof record.localPath === 'string'
          ? `/workspace/${record.localPath}`
          : typeof record.name === 'string'
            ? record.name
            : typeof record.filename === 'string'
              ? record.filename
              : 'attachment';
      const dimensions =
        typeof record.width === 'number' && typeof record.height === 'number'
          ? ` ${record.width}x${record.height}`
          : '';
      return `[${type}: ${name}${dimensions}]`;
    })
    .filter(Boolean)
    .join('\n');
}

function localDate(utcIso: string, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: resolveTimezone(timezone),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(utcIso));
  const byType = Object.fromEntries(parts.filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
}
