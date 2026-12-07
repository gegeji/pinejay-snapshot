import type { Database } from 'better-sqlite3';

export const REINGEST_ACTOR = 'host-reingest';
const FRAGMENT_OP = 'add-fragment-if-new';

export interface ReingestCommand {
  op: typeof FRAGMENT_OP;
  argv: [rawText: string, sourceMessageIds: string, conversationDate: string, sourceFlags: 'self'];
  actor: string;
}

export type ReingestStatus = 'missing' | 'present' | 'not-found' | 'not-archived';

export interface ReingestItem {
  messageId: string;
  status: ReingestStatus;
  kind: string | null;
  timestamp: string | null;
  existingFragmentId: number | null;
  command: ReingestCommand | null;
  matchesQueuedCommand: boolean | null;
}

interface InboundRow {
  id: string;
  kind: string;
  timestamp: string;
  content: string;
}

export function archiveTextOf(content: string): string {
  try {
    const parsed = JSON.parse(content) as { text?: unknown; attachments?: unknown };
    const text = typeof parsed.text === 'string' ? parsed.text.trim() : '';
    const attachmentText = attachmentMarkers(parsed.attachments);
    return [text, attachmentText].filter(Boolean).join('\n');
  } catch {
    return content;
  }
}

function attachmentMarkers(attachments: unknown): string {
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

export function localConversationDate(utcIso: string, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(utcIso));
  const byType = Object.fromEntries(parts.filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
}

export function fragmentCommandFor(row: InboundRow, timezone: string, actor: string): ReingestCommand | null {
  if (row.kind !== 'chat' && row.kind !== 'chat-sdk') return null;
  const text = archiveTextOf(row.content).trim();
  if (!text || text.startsWith('/')) return null;
  return {
    op: FRAGMENT_OP,
    argv: [text, JSON.stringify([row.id]), localConversationDate(row.timestamp, timezone), 'self'],
    actor,
  };
}

export interface PlanReingestInput {
  inbound: Database;
  chronicle: Database;
  outbound?: Database | null;
  messageIds: readonly string[];
  timezone: string;
  actor?: string;
}

export function planReingest(input: PlanReingestInput): ReingestItem[] {
  const actor = input.actor ?? REINGEST_ACTOR;
  const readInbound = input.inbound.prepare('SELECT id, kind, timestamp, content FROM messages_in WHERE id = ?');
  const readFragment = input.chronicle.prepare('SELECT id FROM fragments WHERE source_message_ids = ? LIMIT 1');
  const readQueued = input.outbound
    ? input.outbound.prepare(
        `SELECT content FROM messages_out
          WHERE kind = 'chronicle_command'
            AND json_extract(content, '$.op') = ?
            AND json_extract(content, '$.argv[1]') = ?
          ORDER BY seq ASC LIMIT 1`,
      )
    : null;

  return input.messageIds.map((messageId): ReingestItem => {
    const row = readInbound.get(messageId) as InboundRow | undefined;
    if (!row) {
      return {
        messageId,
        status: 'not-found',
        kind: null,
        timestamp: null,
        existingFragmentId: null,
        command: null,
        matchesQueuedCommand: null,
      };
    }
    const command = fragmentCommandFor(row, input.timezone, actor);
    const base = { messageId, kind: row.kind, timestamp: row.timestamp };
    if (!command) {
      return { ...base, status: 'not-archived', existingFragmentId: null, command: null, matchesQueuedCommand: null };
    }
    const sourceIds = command.argv[1];
    const existing = readFragment.get(sourceIds) as { id: number } | undefined;
    const queued = readQueued?.get(FRAGMENT_OP, sourceIds) as { content: string } | undefined;
    let matchesQueuedCommand: boolean | null = null;
    if (queued) {
      try {
        const argv = (JSON.parse(queued.content) as { argv?: unknown }).argv;
        matchesQueuedCommand =
          Array.isArray(argv) && argv[0] === command.argv[0] && argv[2] === command.argv[2] && argv[3] === 'self';
      } catch {
        matchesQueuedCommand = false;
      }
    }
    return {
      ...base,
      status: existing ? 'present' : 'missing',
      existingFragmentId: existing?.id ?? null,
      command,
      matchesQueuedCommand,
    };
  });
}

export type ApplyFragmentCommand = (
  command: ReingestCommand,
) => Promise<{ ok: true; stdout: string } | { ok: false; error: string; code?: string }>;

export interface ReingestOutcome {
  messageId: string;
  result: 'inserted' | 'already-present' | 'failed';
  detail: string;
}

export async function applyReingest(
  items: readonly ReingestItem[],
  apply: ApplyFragmentCommand,
): Promise<ReingestOutcome[]> {
  const outcomes: ReingestOutcome[] = [];
  for (const item of items) {
    if (item.status !== 'missing' || !item.command) continue;
    const result = await apply(item.command);
    if (!result.ok) {
      outcomes.push({
        messageId: item.messageId,
        result: 'failed',
        detail: `${result.code ?? 'error'}: ${result.error}`,
      });
      continue;
    }
    const deduplicated = /dedup hit/i.test(result.stdout);
    outcomes.push({
      messageId: item.messageId,
      result: deduplicated ? 'already-present' : 'inserted',
      detail: result.stdout,
    });
  }
  return outcomes;
}
