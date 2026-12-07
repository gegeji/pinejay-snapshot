import { describe, expect, it } from 'vitest';

import type { SessionTranscriptData, TranscriptItemView } from './useSessionDetail';
import {
  mergeSessionConversationPages,
  mergeSessionTranscriptPages,
  sessionConversationUrl,
  sessionTranscriptUrl,
  transcriptItemIdentity,
} from './useSessionDetail';

function transcript(items: TranscriptItemView[], nextCursor: string | null): SessionTranscriptData {
  return {
    session: { id: 'sess-1', agentGroupId: 'admin_agent' },
    items,
    skipped: { encryptedReasoning: 0 },
    files: ['rollout.jsonl'],
    hasMore: nextCursor !== null,
    nextCursor,
    readErrors: [],
  };
}

describe('session transcript pagination', () => {
  it('keeps completed call evidence on overlap and does not merge reused IDs from other turns or files', () => {
    const tool = { name: 'read', callId: 'same', arguments: '{}', output: null };
    const completed: TranscriptItemView = {
      kind: 'tool_call',
      timestamp: null,
      source: 'a',
      providerTurnId: 'turn-a',
      tool: { ...tool, output: 'result', status: 'success' },
    };
    const older = transcript(
      [
        { ...completed, tool },
        { ...completed, providerTurnId: 'turn-b', tool },
        { ...completed, source: 'b', tool },
      ],
      null,
    );
    const merged = mergeSessionTranscriptPages(transcript([completed], 'cursor'), older);
    expect(merged.items).toHaveLength(3);
    expect(merged.items.at(-1)?.tool?.output).toBe('result');
    expect(new Set(merged.items.map(transcriptItemIdentity)).size).toBe(3);
  });
  it('adds the cursor query without changing the base URL', () => {
    expect(sessionTranscriptUrl('sess/1')).toBe('/api/runtime-board/sessions/sess%2F1/transcript');
    expect(sessionTranscriptUrl('sess/1', 'file:42')).toBe(
      '/api/runtime-board/sessions/sess%2F1/transcript?cursor=file%3A42',
    );
  });

  it('prepends earlier items, removes overlapping records, and preserves already loaded items', () => {
    const existing = transcript(
      [
        {
          id: 'event-2',
          kind: 'tool_call',
          timestamp: '2026-08-21T10:02:00Z',
          tool: { name: 'new', callId: 'c2', arguments: '{}', output: 'ok' },
        },
        { id: 'event-3', kind: 'agent_message', timestamp: '2026-08-21T10:03:00Z', text: 'done' },
      ],
      'cursor-2',
    );
    const earlier = transcript(
      [
        { id: 'event-1', kind: 'user_message', timestamp: '2026-08-21T10:01:00Z', text: 'start' },
        {
          id: 'event-2',
          kind: 'tool_call',
          timestamp: '2026-08-21T10:02:00Z',
          tool: { name: 'new', callId: 'c2', arguments: '{}', output: 'ok' },
        },
      ],
      null,
    );

    const merged = mergeSessionTranscriptPages(existing, earlier);

    expect(merged.items.map((item) => item.id)).toEqual(['event-1', 'event-2', 'event-3']);
    expect(merged.nextCursor).toBeNull();
    expect(merged.hasMore).toBe(false);
  });

  it('derives a stable identity when legacy pages do not expose an item id', () => {
    const item: TranscriptItemView = {
      kind: 'tool_call',
      timestamp: '2026-08-21T10:02:00Z',
      tool: { name: 'exec_command', callId: 'call-1', arguments: '{"cmd":"ls"}', output: 'ok' },
    };
    expect(transcriptItemIdentity(item)).toBe(transcriptItemIdentity({ ...item }));
  });
});

describe('session conversation pagination', () => {
  it('uses a cursor namespace and endpoint separate from transcript evidence', () => {
    expect(sessionConversationUrl('sess/1', 'conversation:42')).toBe(
      '/api/runtime-board/sessions/sess%2F1/conversation?cursor=conversation%3A42',
    );
    expect(sessionConversationUrl('sess/1', 'conversation:42')).not.toContain('/transcript');
  });

  it('merges older visible turns without duplicating bound replies or processing states', () => {
    const current = {
      session: { id: 'sess-1', agentGroupId: 'admin_agent' },
      inbound: [{ id: 'in-2', seq: 2, kind: 'chat', timestamp: '2026-08-23T02:00:00Z', status: 'done', content: '{}' }],
      outbound: [{ id: 'out-2', in_reply_to: 'in-2', timestamp: '2026-08-23T02:00:01Z', kind: 'chat', content: '{}' }],
      processing: [{ message_id: 'in-2', status: 'completed', status_changed: '2026-08-23T02:00:01Z' }],
      outboundTruncated: false,
      hasMore: true,
      nextCursor: 'older',
      readErrors: [],
    };
    const older = {
      ...current,
      inbound: [
        { id: 'in-1', seq: 1, kind: 'chat', timestamp: '2026-08-23T01:00:00Z', status: 'done', content: '{}' },
        current.inbound[0],
      ],
      outbound: [
        { id: 'out-1', in_reply_to: 'in-1', timestamp: '2026-08-23T01:00:01Z', kind: 'chat', content: '{}' },
        current.outbound[0],
      ],
      processing: [
        { message_id: 'in-1', status: 'completed', status_changed: '2026-08-23T01:00:01Z' },
        current.processing[0],
      ],
      outboundTruncated: true,
      hasMore: false,
      nextCursor: null,
    };

    const merged = mergeSessionConversationPages(current, older);
    expect(merged.inbound.map((row) => row.id)).toEqual(['in-2', 'in-1']);
    expect(merged.outbound.map((row) => row.id)).toEqual(['out-2', 'out-1']);
    expect(merged.processing.map((row) => row.message_id)).toEqual(['in-2', 'in-1']);
    expect(merged.outboundTruncated).toBe(true);
    expect(merged.nextCursor).toBeNull();
  });
});
