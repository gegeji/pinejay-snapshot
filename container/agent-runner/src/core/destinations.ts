import { withInboundDbSnapshot } from './db/connection.js';
import { getSessionRouting } from './db/session-routing.js';

export interface DestinationEntry {
  name: string;
  displayName: string;
  type: 'channel' | 'agent';
  channelType?: string;
  platformId?: string;
  agentGroupId?: string;
}

interface DestRow {
  name: string;
  display_name: string | null;
  type: 'channel' | 'agent';
  channel_type: string | null;
  platform_id: string | null;
  agent_group_id: string | null;
}

function rowToEntry(row: DestRow): DestinationEntry {
  return {
    name: row.name,
    displayName: row.display_name ?? row.name,
    type: row.type,
    channelType: row.channel_type ?? undefined,
    platformId: row.platform_id ?? undefined,
    agentGroupId: row.agent_group_id ?? undefined,
  };
}

export function getAllDestinations(): DestinationEntry[] {
  return withInboundDbSnapshot((db) => {
    const rows = db.prepare('SELECT * FROM destinations ORDER BY name').all() as DestRow[];
    return rows.map(rowToEntry);
  });
}

export function findByName(name: string): DestinationEntry | undefined {
  return withInboundDbSnapshot((db) => {
    const row = db.prepare('SELECT * FROM destinations WHERE name = ?').get(name) as DestRow | undefined;
    return row ? rowToEntry(row) : undefined;
  });
}

export function findByRouting(
  channelType: string | null | undefined,
  platformId: string | null | undefined,
): DestinationEntry | undefined {
  if (!channelType || !platformId) return undefined;
  return withInboundDbSnapshot((db) => {
    const row =
      channelType === 'agent'
        ? (db.prepare("SELECT * FROM destinations WHERE type = 'agent' AND agent_group_id = ?").get(platformId) as
            DestRow | undefined)
        : (db
            .prepare("SELECT * FROM destinations WHERE type = 'channel' AND channel_type = ? AND platform_id = ?")
            .get(channelType, platformId) as DestRow | undefined);
    return row ? rowToEntry(row) : undefined;
  });
}

export function buildSystemPromptAddendum(assistantName?: string): string {
  const sections: string[] = [];

  if (assistantName) {
    sections.push(
      [
        '# You are ' + assistantName,
        '',
        `Your name is **${assistantName}**. Use it when the channel asks who you are, when introducing yourself, and when signing any message that explicitly calls for a signature.`,
      ].join('\n'),
    );
  }

  sections.push(buildDestinationsSection());

  return sections.join('\n\n');
}

function buildDestinationsSection(): string {
  const all = getAllDestinations();

  if (all.length === 0) {
    const session = getSessionRouting();
    if (session.channel_type && session.platform_id) {
      return [
        '## Sending messages',
        '',
        'Your replies are delivered to the conversation this session is bound to. Just write your response directly — no special wrapping needed.',
        '',
        'To mark something as scratchpad (logged but not sent), wrap it in `<internal>...</internal>`.',
        '',
        'To send a message mid-response (e.g., an acknowledgment before a long task), call the `send_message` MCP tool.',
      ].join('\n');
    }
    return [
      '## Sending messages',
      '',
      'You currently have no configured destinations. You cannot send messages until an admin wires one up.',
    ].join('\n');
  }

  if (all.length === 1) {
    const d = all[0];
    const label = d.displayName && d.displayName !== d.name ? ` (${d.displayName})` : '';
    return [
      '## Sending messages',
      '',
      `Your messages are delivered to \`${d.name}\`${label}. Just write your response directly — no special wrapping needed.`,
      '',
      'To mark something as scratchpad (logged but not sent), wrap it in `<internal>...</internal>`.',
      '',
      'To send a message mid-response (e.g., an acknowledgment before a long task), call the `send_message` MCP tool.',
    ].join('\n');
  }

  const lines = ['## Sending messages', '', 'You can send messages to the following destinations:', ''];
  for (const d of all) {
    const label = d.displayName && d.displayName !== d.name ? ` (${d.displayName})` : '';
    lines.push(`- \`${d.name}\`${label}`);
  }
  lines.push('');
  lines.push(
    'Wrap each delivered message in a `<message to="name">…</message>` block; include several blocks in one response to address several destinations. `<internal>…</internal>` marks thinking you don\'t want sent.',
  );
  lines.push('');
  lines.push(
    'When replying to an incoming message, default to addressing the destination it came `from` (every inbound `<message>` tag carries a `from="name"` attribute). Pick a different destination when the request asks for it (e.g., "tell Laura that…").',
  );
  lines.push('');
  lines.push(
    'The `send_message` MCP tool is the same delivery, available mid-turn — handy for a quick acknowledgment ("on it") before a slow tool call. Each `send_message` call and each final-response `<message>` block lands as its own message in the conversation, so they read as a sequence rather than as one combined reply.',
  );
  return lines.join('\n');
}
