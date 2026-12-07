import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ensureSchema } from '../../shared/db/session-db.js';
import {
  attributeClaudeFiles,
  claudeTranscriptClaims,
  listClaudeTranscriptFiles,
  parseClaudeJsonl,
  parseClaudeJsonlWithOffsets,
  unattributedClaudeFiles,
} from './claude-transcript.js';

const base = { sessionId: 'synthetic', cwd: '/workspace/agent', version: '2.1.292', userType: 'external' };

function record(fields: Record<string, unknown>): string {
  return JSON.stringify({ ...base, ...fields });
}

function prompt(uuid: string, promptId: string, at: string, text: string, parentUuid: string | null = null): string {
  return record({ type: 'user', uuid, parentUuid, promptId, timestamp: at, message: { role: 'user', content: text } });
}

function assistant(uuid: string, parentUuid: string, at: string, block: Record<string, unknown>, requestId = 'req-1') {
  return record({
    type: 'assistant',
    uuid,
    parentUuid,
    timestamp: at,
    requestId,
    message: {
      id: `msg-${requestId}`,
      role: 'assistant',
      model: 'synthetic-claude-model',
      content: [block],
      usage: { input_tokens: 12, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 300, output_tokens: 80 },
    },
  });
}

function toolResult(
  uuid: string,
  parentUuid: string,
  promptId: string,
  at: string,
  toolUseId: string,
  content: unknown,
  isError?: boolean,
): string {
  return record({
    type: 'user',
    uuid,
    parentUuid,
    promptId,
    timestamp: at,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content, ...(isError ? { is_error: true } : {}) }],
    },
    toolUseResult: { originalFile: 'x'.repeat(5_000), structuredPatch: [] },
    sourceToolAssistantUUID: parentUuid,
  });
}

function sampleTurn(): string {
  return [
    record({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-10-02T09:00:00.000Z', content: 'dup' }),
    prompt(
      'u1',
      'prompt-1',
      '2026-10-02T09:00:01.000Z',
      '<context timezone="Etc/UTC" />\n<message id="7" from="synthetic:web" sender="Reader" time="Oct 2">First</message>\n<message id="8" from="synthetic:web" sender="Reader" time="Oct 2">Second</message>',
    ),
    record({
      type: 'attachment',
      uuid: 'att1',
      parentUuid: 'u1',
      timestamp: '2026-10-02T09:00:01.500Z',
      attachment: { type: 'skill_listing', content: 'big' },
    }),
    assistant('a1', 'att1', '2026-10-02T09:00:02.000Z', { type: 'thinking', thinking: '', signature: 'sig' }),
    assistant('a2', 'a1', '2026-10-02T09:00:02.100Z', {
      type: 'thinking',
      thinking: 'Check the file first.',
      signature: 'sig',
    }),
    assistant('a3', 'a2', '2026-10-02T09:00:02.200Z', {
      type: 'tool_use',
      id: 'toolu_ok',
      name: 'Read',
      input: { file_path: '/workspace/agent/notes.md' },
    }),
    assistant('a4', 'a3', '2026-10-02T09:00:02.300Z', {
      type: 'tool_use',
      id: 'toolu_bad',
      name: 'Bash',
      input: { command: 'false' },
    }),
    toolResult('u2', 'a3', 'prompt-1', '2026-10-02T09:00:03.200Z', 'toolu_ok', 'synthetic notes'),
    toolResult(
      'u3',
      'a4',
      'prompt-1',
      '2026-10-02T09:00:04.300Z',
      'toolu_bad',
      [{ type: 'text', text: 'exit 1' }],
      true,
    ),
    assistant(
      'a5',
      'u3',
      '2026-10-02T09:00:05.000Z',
      { type: 'tool_use', id: 'toolu_open', name: 'Grep', input: {} },
      'req-2',
    ),
    assistant('a6', 'a5', '2026-10-02T09:00:06.000Z', { type: 'text', text: 'Done.' }, 'req-2'),
    record({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 's1',
      parentUuid: null,
      logicalParentUuid: 'a6',
      timestamp: '2026-10-02T09:00:07.000Z',
      compactMetadata: { trigger: 'auto', preTokens: 150_000 },
    }),
    record({
      type: 'user',
      uuid: 'u4',
      parentUuid: 's1',
      promptId: 'prompt-1',
      timestamp: '2026-10-02T09:00:07.100Z',
      isCompactSummary: true,
      message: { role: 'user', content: 'Summary of earlier work.' },
    }),
    record({
      type: 'system',
      subtype: 'api_error',
      uuid: 's2',
      parentUuid: 'u4',
      timestamp: '2026-10-02T09:00:08.000Z',
      error: {},
      retryInMs: 500,
    }),
    record({ type: 'last-prompt', lastPrompt: 'x' }),
    record({ type: 'ai-title', aiTitle: 'x' }),
    record({ type: 'future-record', uuid: 'f1', timestamp: '2026-10-02T09:00:09.000Z', detail: 1 }),
    '{not json',
  ].join('\n');
}

describe('parseClaudeJsonl', () => {
  it('maps prompts, calls with their results, reasoning, usage and compaction', () => {
    const parsed = parseClaudeJsonl(sampleTurn(), 'claude:-workspace-agent/s.jsonl');
    const kinds = parsed.items.map((item) => item.semantic?.type ?? item.kind);
    expect(kinds).toEqual([
      'message_envelope',
      'message_envelope',
      'token_usage',
      'reasoning_summary',
      'tool_call',
      'tool_call',
      'tool_call',
      'token_usage',
      'agent_message',
      'context_compacted',
      'compaction_snapshot',
      'unknown',
      'unknown',
    ]);
    const envelopes = parsed.items.filter((item) => item.semantic?.type === 'message_envelope');
    expect(
      envelopes.map((item) => [item.text, item.semantic?.type === 'message_envelope' && item.semantic.messageId]),
    ).toEqual([
      ['First', '7'],
      ['Second', '8'],
    ]);
    const calls = parsed.items.filter((item) => item.kind === 'tool_call');
    expect(
      calls.map((item) => [item.tool?.callId, item.tool?.status, item.tool?.output, item.tool?.durationMs]),
    ).toEqual([
      ['toolu_ok', 'success', 'synthetic notes', 1000],
      ['toolu_bad', 'failure', 'exit 1', 2000],
      ['toolu_open', undefined, null, undefined],
    ]);
    expect(calls[0].tool?.argumentsValue).toEqual({ file_path: '/workspace/agent/notes.md' });
    expect(parsed.items.slice(0, 9).every((item) => item.providerTurnId === 'prompt-1')).toBe(true);
    expect(parsed.skipped.encryptedReasoning).toBe(1);
    expect(parsed.readErrors).toHaveLength(1);
    expect(parsed.readErrors[0].failure?.code).toBe('session_claude_trace_unreadable');
    const usage = parsed.items.find((item) => item.semantic?.type === 'token_usage');
    expect(usage?.semantic).toMatchObject({
      requestId: 'req-1',
      lastUsage: { input_tokens: 9_312, cached_input_tokens: 9_000, output_tokens: 80, total_tokens: 9_392 },
    });
    expect(
      parsed.items
        .filter((item) => item.semantic?.type === 'unknown')
        .map((item) => item.semantic?.type === 'unknown' && item.semantic.recordType),
    ).toEqual(['system.api_error', 'future-record']);
  });

  it('drops toolUseResult everywhere, the raw line included', () => {
    const parsed = parseClaudeJsonl(
      [
        toolResult('u9', 'missing-parent', 'prompt-9', '2026-10-02T09:00:00.000Z', 'toolu_elsewhere', 'orphan output'),
      ].join('\n'),
    );
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0].raw).not.toContain('toolUseResult');
    expect(parsed.items[0].raw).not.toContain('originalFile');
    expect(JSON.stringify(parsed.items)).not.toContain('originalFile');
    expect(parsed.items[0].providerTurnId).toBe('prompt-9');
  });

  it('keeps item ids unique and stable, and offsets on line starts', () => {
    const content = sampleTurn();
    const first = parseClaudeJsonlWithOffsets(content, 'claude:-workspace-agent/s.jsonl');
    const second = parseClaudeJsonlWithOffsets(content, 'claude:-workspace-agent/s.jsonl');
    const ids = first.items.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(second.items.map((item) => item.id)).toEqual(ids);
    expect(first.items.find((item) => item.tool?.callId === 'toolu_ok')?.id).toBe(
      'claude:-workspace-agent/s.jsonl:tool:toolu_ok',
    );
    const buffer = Buffer.from(content);
    for (const offset of first.offsets) expect(offset === 0 || buffer[offset - 1] === 0x0a).toBe(true);
  });

  it('treats a prompt without envelope as a user message and a meta prompt as evidence', () => {
    const parsed = parseClaudeJsonl(
      [
        prompt('p1', 'prompt-a', '2026-10-02T10:00:00.000Z', 'Scheduled synthetic check'),
        record({
          type: 'user',
          uuid: 'p2',
          parentUuid: 'p1',
          promptId: 'prompt-a',
          isMeta: true,
          timestamp: '2026-10-02T10:00:01.000Z',
          message: { role: 'user', content: [{ type: 'text', text: 'Skill body' }] },
        }),
      ].join('\n'),
    );
    expect(parsed.items.map((item) => [item.kind, item.semantic?.type ?? null])).toEqual([
      ['user_message', null],
      ['other', 'unknown'],
    ]);
  });
});

describe('Claude record files', () => {
  let tmp: string;
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'claude-transcript-'));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function write(dir: string, name: string, firstAt = '2026-10-02T09:00:00.000Z', mtimeMs?: number): string {
    mkdirSync(join(tmp, 'projects', dir), { recursive: true });
    const path = join(tmp, 'projects', dir, name);
    writeFileSync(path, prompt('u', 'p', firstAt, 'x') + '\n');
    if (mtimeMs !== undefined) utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
    return path;
  }

  it('lists only record files one level below projects, never credentials or symlinks', () => {
    write('-workspace-agent', `${uuid(1)}.jsonl`);
    write('-workspace-agent', `${uuid(1)}.jsonl.rotated-1790000000000`);
    write('-workspace-agent', 'notes.jsonl');
    write('-workspace-agent', `${uuid(2)}.jsonl.rotated-abc`);
    write('.hidden', `${uuid(3)}.jsonl`);
    write('-tmp-nanoclaw-review-workspace', `${uuid(4)}.jsonl`);
    mkdirSync(join(tmp, 'projects', '-workspace-agent', uuid(5), 'subagents'), { recursive: true });
    writeFileSync(join(tmp, 'projects', '-workspace-agent', uuid(5), 'subagents', 'agent-1.jsonl'), '');
    writeFileSync(join(tmp, '.credentials.json'), '{}');
    symlinkSync(join(tmp, '.credentials.json'), join(tmp, 'projects', '-workspace-agent', `${uuid(6)}.jsonl`));
    const files = listClaudeTranscriptFiles(tmp);
    expect(files.map((file) => file.relativePath).sort()).toEqual([
      `-tmp-nanoclaw-review-workspace/${uuid(4)}.jsonl`,
      `-workspace-agent/${uuid(1)}.jsonl`,
      `-workspace-agent/${uuid(1)}.jsonl.rotated-1790000000000`,
    ]);
    expect(new Set(files.map((file) => file.canonicalPath)).size).toBe(2);
    expect(listClaudeTranscriptFiles(join(tmp, 'missing'))).toEqual([]);
  });

  it('reads claims from the current, saved and history rows of the outbound database', () => {
    const outbound = join(tmp, 'outbound.db');
    ensureSchema(outbound, 'outbound');
    const db = new Database(outbound);
    const insert = db.prepare('INSERT INTO session_state (key, value, updated_at) VALUES (?, ?, ?)');
    insert.run('continuation:claude', uuid(1), '2026-10-02T00:00:00.000Z');
    insert.run(`saved-continuation:claude:${uuid(2)}`, uuid(2), '2026-10-02T00:00:00.000Z');
    insert.run(`transcript-history:claude:${uuid(3)}`, uuid(3), '2026-10-02T00:00:00.000Z');
    insert.run(`transcript-history:codex:${uuid(4)}`, uuid(4), '2026-10-02T00:00:00.000Z');
    insert.run('transcript-history:claude:../../etc', '../../etc', '2026-10-02T00:00:00.000Z');
    db.close();
    expect([...claudeTranscriptClaims(outbound)].sort()).toEqual([uuid(1), uuid(2), uuid(3)]);
    expect(claudeTranscriptClaims(join(tmp, 'none.db')).size).toBe(0);
  });

  it('gives unclaimed agent files to the only session of a group, never in a shared group', () => {
    write('-workspace-agent', `${uuid(1)}.jsonl`);
    write('-workspace-agent', `${uuid(2)}.jsonl`);
    write('-tmp-nanoclaw-review-workspace', `${uuid(3)}.jsonl`);
    const files = listClaudeTranscriptFiles(tmp);
    const claims = new Set([uuid(1), uuid(9)]);
    const single = attributeClaudeFiles(files, claims, 1);
    expect(single.files.map((file) => file.uuid).sort()).toEqual([uuid(1), uuid(2)]);
    expect(single.missing).toBe(1);
    const shared = attributeClaudeFiles(files, claims, 2);
    expect(shared.files.map((file) => file.uuid)).toEqual([uuid(1)]);
    expect(shared.singleSession).toBe(false);
  });

  it('counts unclaimed agent files whose time overlaps, and only those', () => {
    const day = Date.parse('2026-10-02T00:00:00.000Z');
    write('-workspace-agent', `${uuid(1)}.jsonl`, '2026-10-02T09:00:00.000Z', day + 10 * 3_600_000);
    write('-workspace-agent', `${uuid(2)}.jsonl`, '2026-10-01T09:00:00.000Z', day - 3_600_000);
    write('-workspace-agent', `${uuid(3)}.jsonl`, '2026-10-03T09:00:00.000Z', day + 34 * 3_600_000);
    write('-workspace-agent', `${uuid(4)}.jsonl`, '2026-10-02T09:00:00.000Z', day + 10 * 3_600_000);
    const files = listClaudeTranscriptFiles(tmp);
    const found = unattributedClaudeFiles(files, new Set([uuid(4)]), day + 8 * 3_600_000, day + 12 * 3_600_000);
    expect(found.map((file) => file.uuid)).toEqual([uuid(1)]);
  });
});
