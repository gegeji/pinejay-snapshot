import Database from 'better-sqlite3';

import { createAgentGroup } from '../../shared/db/agent-groups.js';
import { saveGroupConfig } from '../../shared/groups-host/group-config-save.js';
import { createSession } from '../../shared/db/sessions.js';
import { inboundDbPath, initSessionFolder } from '../../core/session/session-manager.js';
import type { AgentGroup } from '../../shared/types.js';

export function seedGroupAndSession(groupId: string, sessionId: string, group: Partial<AgentGroup> = {}): void {
  createAgentGroup({
    id: groupId,
    name: groupId,
    folder: groupId,
    created_at: '2026-09-01T00:00:00.000Z',
    ...group,
  } as AgentGroup);
  saveGroupConfig({
    agentGroupId: groupId,
    patch: {
      runtimeRoutes: { defaultRoute: 'primary', routes: { primary: { channel: 'codex-oauth', model: 'gpt-5.5' } } },
    },
    actor: 'test',
    source: 'test',
    reason: 'seed',
    operationId: `seed:${groupId}`,
    expectedRevisionId: null,
  });
  createSession({
    id: sessionId,
    agent_group_id: groupId,
    messaging_group_id: null,
    thread_id: null,
    status: 'active',
    container_status: 'idle',
    last_active: '2026-09-01T00:00:00.000Z',
    created_at: '2026-09-01T00:00:00.000Z',
  });
  initSessionFolder(groupId, sessionId);
}

export interface RowOptions {
  readonly kind?: string;
  readonly channel?: string | null;
  readonly raw?: boolean;
  readonly timestamp?: string;
  readonly status?: string;
}

export function content(text: string, options: RowOptions): string {
  return options.raw ? text : JSON.stringify({ text });
}

export function inbound(groupId: string, sessionId: string, seq: number, text: string, options: RowOptions = {}): void {
  const db = new Database(inboundDbPath(groupId, sessionId));
  try {
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, channel_type, content, trigger)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    ).run(
      `in-${seq}`,
      seq,
      options.kind ?? 'chat',
      options.timestamp ?? '2026-09-01T00:00:00.000Z',
      options.status ?? 'completed',
      options.channel === undefined ? 'telegram' : options.channel,
      content(text, options),
    );
  } finally {
    db.close();
  }
}

export function inboundRows(groupId: string, sessionId: string, kind: string): Array<{ id: string; content: string }> {
  const db = new Database(inboundDbPath(groupId, sessionId), { readonly: true });
  try {
    return db.prepare('SELECT id, content FROM messages_in WHERE kind = ? ORDER BY seq').all(kind) as Array<{
      id: string;
      content: string;
    }>;
  } finally {
    db.close();
  }
}
