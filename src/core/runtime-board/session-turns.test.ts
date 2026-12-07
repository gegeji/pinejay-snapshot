import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, getDb } from '../../shared/db/connection.js';
import { ensureSchema } from '../../shared/db/session-db.js';
import { createAgentGroup } from '../../shared/db/agent-groups.js';
import { createSession } from '../../shared/db/sessions.js';
import { InvalidQueryError } from './http-errors.js';
import { matchRuntimeBoardRoute } from './routes.js';
import {
  CURSOR_MAX_CHARS,
  querySessionTurns,
  turnUsageFromLedger,
  type SessionTurn,
  type SessionTurnsOptions,
} from './session-turns.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

interface SyntheticLongSessionInput {
  inboundPath: string;
  outboundPath: string;
  sessionDir: string;
  sessionId: string;
  agentGroupId: string;
  turns: number;
  callsPerTurn: number;
  startAt?: string;
  writeUsage?: boolean;
}

const MINUTE = 60_000;

function line(timestamp: string, type: string, payload: Record<string, unknown>): string {
  return JSON.stringify({ timestamp, type, payload });
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function developerRules(index: number): string {
  const extra = Array.from({ length: Math.floor(index / 5) }, (_, n) => `Synthetic rule ${n + 1}: cite the fragment.`);
  return ['Read the source fragment before editing a statement.', ...extra].join('\n');
}

function syntheticMessageId(index: number): string {
  return `synthetic-msg-${String(index).padStart(3, '0')}`;
}

function writeSyntheticLongSession(input: SyntheticLongSessionInput): void {
  const start = Date.parse(input.startAt ?? '2026-10-01T08:00:00.000Z');
  ensureSchema(input.inboundPath, 'inbound');
  ensureSchema(input.outboundPath, 'outbound');
  const rollout: string[] = [
    line(iso(start - MINUTE), 'session_meta', { id: `synthetic-${input.sessionId}`, cwd: '/workspace/agent' }),
  ];
  const inDb = new Database(input.inboundPath);
  const outDb = new Database(input.outboundPath);
  try {
    const insertIn = inDb.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, trigger, content, turn_id)
       VALUES (?, ?, 'chat', ?, 'completed', 0, 1, ?, ?)`,
    );
    const insertOut = outDb.prepare(
      `INSERT INTO messages_out (id, seq, in_reply_to, timestamp, kind, content) VALUES (?, ?, ?, ?, 'chat', ?)`,
    );
    for (let index = 0; index < input.turns; index += 1) {
      const messageId = syntheticMessageId(index);
      const providerTurn = `synthetic-provider-turn-${index}`;
      const at = start + index * 10 * MINUTE;
      insertIn.run(
        messageId,
        index + 1,
        iso(at),
        JSON.stringify({ text: `Synthetic question ${index + 1}`, sender: { display_name: 'Reader' } }),
        `synthetic-host-turn-${index}`,
      );
      insertOut.run(
        `synthetic-reply-${index}`,
        index + 1,
        messageId,
        iso(at + 4 * MINUTE),
        JSON.stringify({ text: `Synthetic answer ${index + 1}` }),
      );
      let t = at + 5_000;
      const next = () => iso((t += 1_000));
      rollout.push(
        line(next(), 'event_msg', {
          type: 'task_started',
          turn_id: providerTurn,
          model_context_window: 272_000,
          collaboration_mode_kind: 'default',
        }),
        line(next(), 'response_item', {
          type: 'message',
          role: 'developer',
          content: [
            {
              type: 'input_text',
              text: '<permissions instructions>Workspace write, network off.</permissions instructions>',
            },
            { type: 'input_text', text: `You are a NanoClaw agent.\n${developerRules(index)}` },
          ],
        }),
        line(next(), 'turn_context', {
          turn_id: providerTurn,
          cwd: '/workspace/agent',
          current_date: '2026-10-01',
          timezone: 'Etc/UTC',
          approval_policy: 'never',
          sandbox_policy: { type: 'workspace-write', network_access: false },
          model: 'synthetic-codex-model',
          collaboration_mode: { mode: 'default', settings: { reasoning_effort: index % 4 === 3 ? 'high' : 'medium' } },
          summary: 'auto',
        }),
        line(next(), 'response_item', {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: `<message id="${messageId}" from="synthetic:web" sender="Reader" time="Oct 1, 2026">Synthetic question ${index + 1}</message>`,
            },
          ],
        }),
      );
      for (let call = 0; call < input.callsPerTurn; call += 1) {
        const callId = `synthetic-call-${index}-${call}`;
        rollout.push(
          line(next(), 'response_item', {
            type: 'function_call',
            name: 'exec_command',
            arguments: JSON.stringify({ cmd: `echo synthetic step ${call + 1}` }),
            call_id: callId,
          }),
          line(next(), 'response_item', {
            type: 'function_call_output',
            call_id: callId,
            output: `exit 0\nsynthetic step ${call + 1}`,
          }),
        );
      }
      rollout.push(
        line(next(), 'event_msg', {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 40_000 + index * 100,
              cached_input_tokens: 32_000,
              output_tokens: 1_200,
              reasoning_output_tokens: 400,
              total_tokens: 41_200 + index * 100,
            },
            total_token_usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            model_context_window: 272_000,
          },
          rate_limits: {
            primary: { used_percent: 38, window_minutes: 300, resets_at: Math.floor((at + 3 * 60 * MINUTE) / 1000) },
            secondary: {
              used_percent: 19,
              window_minutes: 10_080,
              resets_at: Math.floor((at + 3 * 1440 * MINUTE) / 1000),
            },
          },
        }),
        line(next(), 'event_msg', { type: 'agent_message', message: `Synthetic answer ${index + 1}` }),
        line(next(), 'event_msg', {
          type: 'task_complete',
          turn_id: providerTurn,
          last_agent_message: `Synthetic answer ${index + 1}`,
          duration_ms: 134_000,
        }),
      );
      if (input.writeUsage) {
        getDb()
          .prepare(
            `INSERT INTO usage_turns (usage_uuid, created_at, agent_group_id, session_id, turn_id, kind, channel,
               provider, model_id, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cost_usd,
               cost_estimated, usage_json)
             VALUES (?, ?, ?, ?, ?, 'chat', 'web', 'codex', 'synthetic-codex-model', ?, 1200, 32000, NULL, 0.062, 1, ?)`,
          )
          .run(
            `synthetic-usage-${input.sessionId}-${index}`,
            iso(at + 4 * MINUTE),
            input.agentGroupId,
            input.sessionId,
            `synthetic-host-turn-${index}`,
            40_000 + index * 100,
            JSON.stringify({
              provider: 'codex',
              breakdown: [
                { key: 'input_tokens', label: 'Input', value: 40_000 + index * 100 },
                { key: 'cached_input_tokens', label: 'Cached input', value: 32_000 },
                { key: 'output_tokens', label: 'Output', value: 1_200 },
                { key: 'reasoning_output_tokens', label: 'Reasoning', value: 400 },
              ],
            }),
          );
      }
    }
  } finally {
    inDb.close();
    outDb.close();
  }
  const dir = join(input.sessionDir, 'codex', 'sessions', '2026', '10', '01');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'rollout-2026-10-01T07-59-00-synthetic.jsonl'), rollout.join('\n') + '\n');
}

let tmp: string;
let options: SessionTurnsOptions;

function seed(turns: number, callsPerTurn: number): void {
  writeSyntheticLongSession({
    inboundPath: join(tmp, 'inbound.db'),
    outboundPath: join(tmp, 'outbound.db'),
    sessionDir: tmp,
    sessionId: 'sess-turns',
    agentGroupId: 'ag-turns',
    turns,
    callsPerTurn,
    writeUsage: true,
  });
}

function rolloutPath(): string {
  const dir = join(tmp, 'codex', 'sessions', '2026', '10', '01');
  return join(dir, readdirSync(dir)[0]);
}

function readAll(limit = 10): { pages: number; turns: SessionTurn[] } {
  const turns: SessionTurn[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const params: Record<string, string> = { limit: String(limit) };
    if (cursor) params.cursor = cursor;
    const page = querySessionTurns('sess-turns', new URLSearchParams(params), options);
    turns.unshift(...page.turns);
    cursor = page.nextCursor;
    pages += 1;
  } while (cursor && pages < 50);
  return { pages, turns };
}

beforeEach(() => {
  initMigratedTestDb();
  tmp = mkdtempSync(join(tmpdir(), 'session-turns-'));
  createAgentGroup({
    id: 'ag-turns',
    name: 'turns group',
    folder: 'groups/turns',
    created_at: '2026-10-01T00:00:00.000Z',
  });
  createSession({
    id: 'sess-turns',
    agent_group_id: 'ag-turns',
    messaging_group_id: null,
    thread_id: null,
    status: 'active',
    container_status: 'idle',
    last_active: null,
    created_at: '2026-10-01T00:00:00.000Z',
  });
  options = {
    inboundPathFor: () => join(tmp, 'inbound.db'),
    outboundPathFor: () => join(tmp, 'outbound.db'),
    sessionDirFor: () => tmp,
    claudeHomeFor: () => join(tmp, 'claude-home'),
  };
});

afterEach(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

describe('querySessionTurns', () => {
  it('gives every turn of a long session its own trace across pages, without gaps or repeats', () => {
    seed(36, 40);
    const first = querySessionTurns('sess-turns', new URLSearchParams(), options);
    expect(first.totalTurns).toBe(36);
    expect(first.turns.map((turn) => turn.number)).toEqual([27, 28, 29, 30, 31, 32, 33, 34, 35, 36]);
    expect(first.hasMore).toBe(true);

    const { pages, turns } = readAll();
    expect(pages).toBe(4);
    expect(turns.map((turn) => turn.number)).toEqual(Array.from({ length: 36 }, (_, index) => index + 1));
    for (const [index, turn] of turns.entries()) {
      expect(turn.inbound.id).toBe(syntheticMessageId(index));
      const calls = turn.trace.items.filter((item) => item.kind === 'tool_call');
      expect(calls).toHaveLength(40);
      expect(calls.every((item) => item.providerTurnId === `synthetic-provider-turn-${index}`)).toBe(true);
      expect(turn.trace.items.some((item) => item.semantic?.type === 'turn_context')).toBe(true);
      expect(turn.trace.items.some((item) => item.semantic?.type === 'prompt_context')).toBe(true);
      expect(turn.trace.omittedItems).toBe(0);
      expect(turn.trace.partial).toBe(false);
      expect(turn.outbound.map((row) => row.id)).toEqual([`synthetic-reply-${index}`]);
      expect(turn.usage).toHaveLength(1);
    }
    const ids = turns.flatMap((turn) => turn.trace.items.map((item) => item.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('attaches usage split into new input and cache for each turn', () => {
    seed(3, 2);
    const page = querySessionTurns('sess-turns', new URLSearchParams(), options);
    expect(page.turns[0].usage[0]).toMatchObject({
      provider: 'codex',
      tokensIn: 40_000,
      cacheReadTokens: 32_000,
      newInputTokens: 8_000,
      reasoningTokens: 400,
      costEstimated: true,
    });
  });

  it('passes only this page of Host turn ids to evidence readers', () => {
    seed(12, 1);
    const read = vi.fn(() => []);
    options.sessionEvidenceReaders = [{ name: 'chronicle', read }];
    querySessionTurns('sess-turns', new URLSearchParams({ limit: '2' }), options);
    expect(read).toHaveBeenCalledWith('sess-turns', ['synthetic-host-turn-10', 'synthetic-host-turn-11']);
  });

  it('keeps a batch on one page and marks earlier batch members as merged', () => {
    seed(4, 1);
    appendFileSync(
      rolloutPath(),
      [
        JSON.stringify({
          timestamp: '2026-10-01T08:41:00.000Z',
          type: 'event_msg',
          payload: { type: 'task_started', turn_id: 'synthetic-batch' },
        }),
        JSON.stringify({
          timestamp: '2026-10-01T08:41:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: `<message id="${syntheticMessageId(2)}" sender="Reader">a</message>\n<message id="late-1" sender="Reader">b</message>`,
              },
            ],
          },
        }),
      ].join('\n') + '\n',
    );
    const db = new Database(join(tmp, 'inbound.db'));
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, trigger, content) VALUES ('late-1', 99, 'chat', '2026-10-01T08:40:30.000Z', 'completed', 0, 1, '{"text":"b"}')`,
    ).run();
    db.close();
    const page = querySessionTurns('sess-turns', new URLSearchParams({ limit: '1' }), options);
    expect(page.turns.map((turn) => turn.inbound.id)).toEqual([syntheticMessageId(2), syntheticMessageId(3), 'late-1']);
    expect(page.turns[1].trace.items.some((item) => item.kind === 'tool_call')).toBe(true);
    expect(page.turns[0].mergedInto).toBe('late-1');
    expect(page.turns[2].trace.items.some((item) => item.providerTurnId === 'synthetic-batch')).toBe(true);
    const older = querySessionTurns(
      'sess-turns',
      new URLSearchParams({ limit: '5', cursor: page.nextCursor! }),
      options,
    );
    expect(older.turns.map((turn) => turn.inbound.id)).toEqual([syntheticMessageId(0), syntheticMessageId(1)]);
  });

  it('keeps every turn reachable when a batch spans more turns than a page holds', () => {
    seed(30, 1);
    appendFileSync(
      rolloutPath(),
      [
        JSON.stringify({
          timestamp: '2026-10-01T12:56:00.000Z',
          type: 'event_msg',
          payload: { type: 'task_started', turn_id: 'synthetic-batch' },
        }),
        JSON.stringify({
          timestamp: '2026-10-01T12:56:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: `<message id="${syntheticMessageId(2)}" sender="Reader">a</message>\n<message id="late-1" sender="Reader">b</message>`,
              },
            ],
          },
        }),
      ].join('\n') + '\n',
    );
    const db = new Database(join(tmp, 'inbound.db'));
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, trigger, content) VALUES ('late-1', 99, 'chat', '2026-10-01T12:55:00.000Z', 'completed', 0, 1, '{"text":"b"}')`,
    ).run();
    db.close();
    const { turns } = readAll(1);
    expect(turns.map((turn) => turn.inbound.id)).toEqual([
      ...Array.from({ length: 30 }, (_, index) => syntheticMessageId(index)),
      'late-1',
    ]);
  });

  it('cuts an oversized turn to its budget and says how many records were left out', () => {
    seed(1, 1);
    const big = 'z'.repeat(200_000);
    appendFileSync(
      rolloutPath(),
      Array.from({ length: 10 }, (_, call) =>
        [
          JSON.stringify({
            timestamp: '2026-10-01T08:02:00.000Z',
            type: 'response_item',
            payload: { type: 'function_call', name: 'exec_command', arguments: '{}', call_id: `big-${call}` },
          }),
          JSON.stringify({
            timestamp: '2026-10-01T08:02:01.000Z',
            type: 'response_item',
            payload: { type: 'function_call_output', call_id: `big-${call}`, output: big },
          }),
        ].join('\n'),
      ).join('\n') + '\n',
    );
    const [turn] = querySessionTurns('sess-turns', new URLSearchParams(), options).turns;
    const shortened = turn.trace.items.filter((item) => item.truncated);
    expect(shortened.length).toBeGreaterThan(0);
    expect(shortened.every((item) => (item.tool?.output?.length ?? 0) <= 64 * 1024)).toBe(true);
    expect(turn.trace.omittedItems).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(turn.trace.items))).toBeLessThanOrEqual(512 * 1024);
  });

  describe('rollout records longer than the read window', () => {
    function enlargeOutput(index: number, bytes: number): void {
      const path = rolloutPath();
      const lines = readFileSync(path, 'utf8').split('\n');
      const at = lines.findIndex(
        (line) => line.includes(`"call_id":"synthetic-call-${index}-0"`) && line.includes('function_call_output'),
      );
      expect(at).toBeGreaterThan(-1);
      const record = JSON.parse(lines[at]) as { payload: { output: string } };
      record.payload.output = 'y'.repeat(bytes);
      lines[at] = JSON.stringify(record);
      writeFileSync(path, lines.join('\n'));
    }

    function callsPerTurn(turns: SessionTurn[]): number[] {
      return turns.map((turn) => turn.trace.items.filter((item) => item.kind === 'tool_call').length);
    }

    function expectContiguous(turns: SessionTurn[], total: number): void {
      expect(turns.map((turn) => turn.number)).toEqual(Array.from({ length: total }, (_, index) => index + 1));
    }

    it.each([
      ['over the 1 MiB window', 1_500_000],
      ['over the window and the per-turn budget, near the page budget', 15_000_000],
    ])('keeps every turn trace when one record is %s', (_label, bytes) => {
      seed(6, 2);
      enlargeOutput(3, bytes);
      const { turns } = readAll(2);
      expectContiguous(turns, 6);
      expect(callsPerTurn(turns)).toEqual([2, 2, 2, 2, 2, 2]);
      const big = turns[3].trace.items.find((item) => item.tool?.callId === 'synthetic-call-3-0')!;
      expect(big.truncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(turns[3].trace.items))).toBeLessThanOrEqual(512 * 1024);
      expect(turns.every((turn) => !turn.trace.partial)).toBe(true);
    });

    it('moves on when one record is larger than the whole page budget', () => {
      seed(6, 2);
      enlargeOutput(3, 3_000_000);
      const { pages, turns } = readAll(2);
      expect(pages).toBeLessThan(50);
      expectContiguous(turns, 6);
      const pageBudget = { ...options, traceScanBudgetBytes: 2 * 1024 * 1024 };
      const all: SessionTurn[] = [];
      let cursor: string | null = null;
      let count = 0;
      do {
        const params: Record<string, string> = { limit: '2' };
        if (cursor) params.cursor = cursor;
        const page = querySessionTurns('sess-turns', new URLSearchParams(params), pageBudget);
        all.unshift(...page.turns);
        cursor = page.nextCursor;
        count += 1;
      } while (cursor && count < 50);
      expect(count).toBeLessThan(50);
      expectContiguous(all, 6);
      expect(callsPerTurn(all.slice(0, 3))).toEqual([2, 2, 2]);
      expect(callsPerTurn(all.slice(4))).toEqual([2, 2]);
    });

    it('skips a record beyond the record limit and keeps the rest of its turn', () => {
      seed(6, 2);
      enlargeOutput(3, 2_000_000);
      const page = querySessionTurns('sess-turns', new URLSearchParams({ limit: '6' }), {
        ...options,
        traceMaxRecordBytes: 1_000_000,
      });
      expectContiguous(page.turns, 6);
      expect(callsPerTurn(page.turns)).toEqual([2, 2, 2, 2, 2, 2]);
      expect(page.trace.readErrors.some((error) => error.message.includes('skipped'))).toBe(true);
    });
  });

  it('marks the oldest turns partial when the scan budget runs out', () => {
    seed(6, 30);
    const page = querySessionTurns('sess-turns', new URLSearchParams(), { ...options, traceScanBudgetBytes: 20_000 });
    expect(page.turns.at(-1)!.trace.items.length).toBeGreaterThan(0);
    expect(page.turns[0].trace.partial).toBe(true);
  });

  it('rejects a malformed cursor', () => {
    seed(1, 1);
    expect(() => querySessionTurns('sess-turns', new URLSearchParams({ cursor: 'nope' }), options)).toThrow(
      InvalidQueryError,
    );
  });

  it('places standalone agent messages on the page whose turns surround them', () => {
    seed(4, 1);
    const db = new Database(join(tmp, 'outbound.db'));
    db.prepare(
      `INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES ('standalone-1', 100, '2026-10-01T08:15:00.000Z', 'chat', '{"text":"note"}')`,
    ).run();
    db.close();
    const newest = querySessionTurns('sess-turns', new URLSearchParams({ limit: '2' }), options);
    expect(newest.standalone).toEqual([]);
    const older = querySessionTurns(
      'sess-turns',
      new URLSearchParams({ limit: '2', cursor: newest.nextCursor! }),
      options,
    );
    expect(older.standalone.map((row) => row.id)).toEqual(['standalone-1']);
  });

  it('returns an empty page for an unknown session', () => {
    expect(querySessionTurns('missing', new URLSearchParams(), options)).toMatchObject({ session: null, turns: [] });
  });
});

describe('querySessionTurns with scheduled tasks', () => {
  function insertTask(row: {
    id: string;
    seq: number;
    writtenAt: string;
    dueAt: string;
    status: string;
    channelType?: string | null;
    suppress?: boolean;
  }): void {
    const db = new Database(join(tmp, 'inbound.db'));
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, process_after, recurrence, series_id, tries, trigger, channel_type, content)
       VALUES (?, ?, 'task', ?, ?, ?, '0 */2 * * *', 'synthetic-series', 0, 1, ?, ?)`,
    ).run(
      row.id,
      row.seq,
      row.writtenAt,
      row.status,
      row.dueAt,
      row.channelType ?? null,
      JSON.stringify({ prompt: 'Check the synthetic queue.', suppress_result_text: row.suppress ?? false }),
    );
    db.close();
  }

  function ackCompleted(taskId: string, status = 'completed'): void {
    const db = new Database(join(tmp, 'outbound.db'));
    db.prepare(
      `INSERT INTO processing_ack (message_id, status, status_changed) VALUES (?, ?, '2026-10-01T08:06:00.000Z')`,
    ).run(taskId, status);
    db.close();
  }

  function insertOutcome(taskId: string, detail: Record<string, unknown>): void {
    getDb()
      .prepare(
        `INSERT INTO runtime_events (id, kind, severity, occurred_at, session_id, task_id, summary, detail_json, created_at)
         VALUES (?, 'task.outcome', 'info', ?, 'sess-turns', ?, 'outcome', ?, ?)`,
      )
      .run(`evt-${taskId}`, '2026-10-01T08:06:00.000Z', taskId, JSON.stringify(detail), '2026-10-01T08:06:00.000Z');
  }

  it('numbers a silent run without a channel among the chat turns, at the time it came due, and skips runs that never happened', () => {
    seed(2, 1);
    insertTask({
      id: 'task-run',
      seq: 50,
      writtenAt: '2026-10-01T06:00:00.000Z',
      dueAt: '2026-10-01T08:05:00.000Z',
      status: 'completed',
      suppress: true,
    });
    insertTask({
      id: 'task-next',
      seq: 52,
      writtenAt: '2026-10-01T08:06:00.000Z',
      dueAt: '2999-01-01T00:00:00.000Z',
      status: 'pending',
    });
    ackCompleted('task-run');
    insertTask({
      id: 'task-cancelled',
      seq: 56,
      writtenAt: '2026-10-01T07:30:00.000Z',
      dueAt: '2026-10-01T08:07:00.000Z',
      status: 'completed',
    });
    insertTask({
      id: 'task-paused',
      seq: 54,
      writtenAt: '2026-10-01T07:00:00.000Z',
      dueAt: '2026-10-01T08:02:00.000Z',
      status: 'paused',
    });
    insertOutcome('task-run', {
      kind: 'task.outcome',
      seriesId: 'synthetic-series',
      outcomeStatus: 'completed',
      artifacts: [
        { type: 'mcp_tool_call', target: 'synthetic_query', detail: '' },
        { type: 'file_changed', target: 'notes.md', detail: '' },
      ],
      empty: false,
      durationMs: 41_000,
    });

    const page = querySessionTurns('sess-turns', new URLSearchParams(), options);
    expect(page.totalTurns).toBe(3);
    expect(page.turns.map((turn) => [turn.number, turn.inbound.id])).toEqual([
      [1, syntheticMessageId(0)],
      [2, 'task-run'],
      [3, syntheticMessageId(1)],
    ]);
    const run = page.turns[1];
    expect(run.inbound).toMatchObject({
      kind: 'task',
      timestamp: '2026-10-01T08:05:00.000Z',
      series_id: 'synthetic-series',
      recurrence: '0 */2 * * *',
      channel_type: null,
      taskOutcome: { status: 'completed', empty: false, durationMs: 41_000, filesChanged: 1, messagesSent: 0 },
    });
    expect(run.outbound).toEqual([]);
    expect(page.turns[0].inbound.taskOutcome).toBeUndefined();
  });

  it('gives a task run the records of the turn its prompt opened', () => {
    seed(2, 1);
    insertTask({
      id: 'task-run',
      seq: 50,
      writtenAt: '2026-10-01T06:00:00.000Z',
      dueAt: '2026-10-01T08:05:00.000Z',
      status: 'completed',
      suppress: true,
    });
    ackCompleted('task-run');
    appendFileSync(
      rolloutPath(),
      [
        line('2026-10-01T08:05:01.000Z', 'event_msg', { type: 'task_started', turn_id: 'synthetic-task-turn' }),
        line('2026-10-01T08:05:02.000Z', 'response_item', {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: '<context timezone="Asia/Shanghai" />\n[SCHEDULED TASK]\nLocal due time: synthetic\n\nInstructions:\nCheck the synthetic queue.',
            },
          ],
        }),
        line('2026-10-01T08:05:02.000Z', 'event_msg', {
          type: 'user_message',
          message:
            '<context timezone="Asia/Shanghai" />\n[SCHEDULED TASK]\nLocal due time: synthetic\n\nInstructions:\nCheck the synthetic queue.',
        }),
        line('2026-10-01T08:05:30.000Z', 'response_item', {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Synthetic queue was empty; run record written.' }],
        }),
        line('2026-10-01T08:05:31.000Z', 'event_msg', { type: 'task_complete', turn_id: 'synthetic-task-turn' }),
      ].join('\n') + '\n',
    );

    const page = querySessionTurns('sess-turns', new URLSearchParams(), options);
    const run = page.turns.find((turn) => turn.inbound.id === 'task-run')!;
    expect(
      run.trace.items.some((entry) => entry.kind === 'agent_message' && entry.text?.includes('run record written')),
    ).toBe(true);
    for (const turn of page.turns.filter((turn) => turn.inbound.kind === 'chat'))
      expect(turn.trace.items.some((entry) => entry.text?.includes('run record written'))).toBe(false);
  });

  it('keeps a run the container failed, by its acknowledgement or, after a restart cleared it, by its outcome event or failure notice', () => {
    seed(1, 1);
    insertTask({
      id: 'task-failed-ack',
      seq: 80,
      writtenAt: '2026-10-01T07:00:00.000Z',
      dueAt: '2026-10-01T08:20:00.000Z',
      status: 'completed',
    });
    ackCompleted('task-failed-ack', 'failed');
    insertTask({
      id: 'task-ack-cleared',
      seq: 82,
      writtenAt: '2026-10-01T07:00:00.000Z',
      dueAt: '2026-10-01T08:25:00.000Z',
      status: 'completed',
    });
    insertOutcome('task-ack-cleared', {
      kind: 'task.outcome',
      seriesId: 'synthetic-series',
      outcomeStatus: 'failed',
      artifacts: [],
      empty: true,
      durationMs: 1_000,
    });

    insertTask({
      id: 'task-notice-only',
      seq: 84,
      writtenAt: '2026-10-01T07:00:00.000Z',
      dueAt: '2026-10-01T08:28:00.000Z',
      status: 'completed',
    });
    const out = new Database(join(tmp, 'outbound.db'));
    out
      .prepare(
        `INSERT INTO messages_out (id, seq, in_reply_to, timestamp, kind, content) VALUES ('notice-1', 90, 'task-notice-only', '2026-10-01T08:28:05.000Z', 'chat', '{"text":"Ingest failed."}')`,
      )
      .run();
    out.close();

    const page = querySessionTurns('sess-turns', new URLSearchParams(), options);
    expect(page.turns.map((turn) => turn.inbound.id)).toEqual([
      syntheticMessageId(0),
      'task-failed-ack',
      'task-ack-cleared',
      'task-notice-only',
    ]);
    expect(page.turns[2].inbound.taskOutcome).toMatchObject({ status: 'failed' });
  });

  it('keeps the reply of a routed run on its turn and reports a run without an outcome as unknown', () => {
    seed(1, 1);
    insertTask({
      id: 'task-routed',
      seq: 60,
      writtenAt: '2026-10-01T07:00:00.000Z',
      dueAt: '2026-10-01T08:30:00.000Z',
      status: 'completed',
      channelType: 'telegram',
    });
    ackCompleted('task-routed');
    const out = new Database(join(tmp, 'outbound.db'));
    out
      .prepare(
        `INSERT INTO messages_out (id, seq, in_reply_to, timestamp, kind, content) VALUES ('task-reply', 70, 'task-routed', '2026-10-01T08:31:00.000Z', 'chat', '{"text":"Daily note"}')`,
      )
      .run();
    out.close();

    const page = querySessionTurns('sess-turns', new URLSearchParams(), options);
    const routed = page.turns.find((turn) => turn.inbound.id === 'task-routed')!;
    expect(routed.number).toBe(2);
    expect(routed.outbound.map((row) => row.id)).toEqual(['task-reply']);
    expect(routed.inbound.taskOutcome).toBeNull();
  });
});

describe('turnUsageFromLedger', () => {
  const base = {
    usage_uuid: 'u',
    created_at: '2026-10-01T08:00:00.000Z',
    model_id: 'synthetic',
    tokens_out: 900,
    cost_usd: 0.1,
    cost_estimated: 0,
  };

  it('subtracts cache read and cache write from a Claude total input', () => {
    const usage = turnUsageFromLedger({
      ...base,
      provider: 'claude',
      tokens_in: 55_000,
      cache_read_tokens: 50_000,
      cache_write_tokens: 4_000,
      usage_json: JSON.stringify({
        provider: 'claude',
        breakdown: [
          { key: 'input_tokens', label: 'Input (uncached)', value: 1_000 },
          { key: 'cache_read_input_tokens', label: 'Cache read', value: 50_000 },
          { key: 'cache_creation_input_tokens', label: 'Cache write', value: 4_000 },
          { key: 'output_tokens', label: 'Output', value: 900 },
        ],
      }),
    });
    expect(usage).toMatchObject({ newInputTokens: 1_000, reasoningTokens: null, costEstimated: false });
  });

  it('subtracts cached input from a Codex total input and reads reasoning from usage_json', () => {
    const usage = turnUsageFromLedger({
      ...base,
      provider: 'codex',
      tokens_in: 87_019,
      cache_read_tokens: 85_760,
      cache_write_tokens: null,
      cost_estimated: 1,
      usage_json: JSON.stringify({
        provider: 'codex',
        breakdown: [
          { key: 'input_tokens', label: 'Input', value: 87_019 },
          { key: 'cached_input_tokens', label: 'Cached input', value: 85_760 },
          { key: 'reasoning_output_tokens', label: 'Reasoning', value: 255 },
        ],
      }),
    });
    expect(usage).toMatchObject({ newInputTokens: 1_259, reasoningTokens: 255, costEstimated: true });
  });

  it('keeps new input unknown when no cache split was recorded', () => {
    const usage = turnUsageFromLedger({
      ...base,
      provider: 'claude',
      tokens_in: 55_000,
      cache_read_tokens: null,
      cache_write_tokens: null,
      usage_json: null,
    });
    expect(usage.newInputTokens).toBeNull();
  });

  it('keeps new input unknown when total input is unknown', () => {
    const usage = turnUsageFromLedger({
      ...base,
      provider: null,
      tokens_in: null,
      cache_read_tokens: 10,
      cache_write_tokens: null,
      usage_json: null,
    });
    expect(usage.newInputTokens).toBeNull();
  });
});

const CLAUDE_DIR = '-workspace-agent';

function claudeUuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function claudeMessageId(index: number): string {
  return `claude-msg-${String(index).padStart(3, '0')}`;
}

interface SyntheticClaudeInput {
  from: number;
  to: number;
  callsPerTurn: number;
  fileOf: (index: number) => number;
  startAt?: string;
  inboundPath?: string;
  outboundPath?: string;
  claudeHome?: string;
  sessionId?: string;
  agentGroupId?: string;
}

function writeSyntheticClaudeSession(input: SyntheticClaudeInput): void {
  const start = Date.parse(input.startAt ?? '2026-10-01T08:00:00.000Z');
  const inboundPath = input.inboundPath ?? join(tmp, 'inbound.db');
  const outboundPath = input.outboundPath ?? join(tmp, 'outbound.db');
  const projectDir = join(input.claudeHome ?? join(tmp, 'claude-home'), 'projects', CLAUDE_DIR);
  mkdirSync(projectDir, { recursive: true });
  ensureSchema(inboundPath, 'inbound');
  ensureSchema(outboundPath, 'outbound');
  const inDb = new Database(inboundPath);
  const outDb = new Database(outboundPath);
  const lastAt = new Map<number, number>();
  const lastUuid = new Map<number, string | null>();
  try {
    for (let index = input.from; index < input.to; index += 1) {
      const messageId = claudeMessageId(index);
      const seq = index + 1;
      const at = start + index * 10 * MINUTE;
      const file = input.fileOf(index);
      inDb
        .prepare(
          `INSERT INTO messages_in (id, seq, kind, timestamp, status, tries, trigger, content, turn_id)
           VALUES (?, ?, 'chat', ?, 'completed', 0, 1, ?, ?)`,
        )
        .run(messageId, seq, iso(at), JSON.stringify({ text: `Claude question ${seq}` }), `claude-host-turn-${index}`);
      outDb
        .prepare(
          `INSERT INTO messages_out (id, seq, in_reply_to, timestamp, kind, content) VALUES (?, ?, ?, ?, 'chat', ?)`,
        )
        .run(
          `claude-reply-${index}`,
          seq,
          messageId,
          iso(at + 4 * MINUTE),
          JSON.stringify({ text: `Claude answer ${seq}` }),
        );
      getDb()
        .prepare(
          `INSERT INTO usage_turns (usage_uuid, created_at, agent_group_id, session_id, turn_id, kind, channel,
             provider, model_id, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cost_usd,
             cost_estimated, usage_json)
           VALUES (?, ?, ?, ?, ?, 'chat', 'web', 'claude', 'synthetic-claude-model', 9300, 80, 9000, 288, 0.01, 0, NULL)`,
        )
        .run(
          `claude-usage-${index}`,
          iso(at + 4 * MINUTE),
          input.agentGroupId ?? 'ag-turns',
          input.sessionId ?? 'sess-turns',
          `claude-host-turn-${index}`,
        );
      const promptId = `claude-prompt-${index}`;
      let t = at + 5_000;
      const next = () => iso((t += 1_000));
      let parent = lastUuid.get(file) ?? null;
      const lines: string[] = [];
      const add = (fields: Record<string, unknown>) => {
        const uuid = `rec-${index}-${lines.length}`;
        lines.push(JSON.stringify({ parentUuid: parent, uuid, sessionId: claudeUuid(file), ...fields }));
        parent = uuid;
        return uuid;
      };
      add({
        type: 'user',
        promptId,
        timestamp: next(),
        message: {
          role: 'user',
          content: `<message id="${seq}" from="synthetic:web" sender="Reader" time="Oct 1">Claude question ${seq}</message>`,
        },
      });
      add({ type: 'attachment', timestamp: next(), attachment: { type: 'total_tokens_reminder' } });
      for (let call = 0; call < input.callsPerTurn; call += 1) {
        const id = `toolu_${index}_${call}`;
        add({
          type: 'assistant',
          timestamp: next(),
          requestId: `req-${index}-${call}`,
          message: {
            id: `msg-${index}-${call}`,
            role: 'assistant',
            model: 'synthetic-claude-model',
            content: [{ type: 'tool_use', id, name: 'Bash', input: { command: `echo step ${call + 1}` } }],
            usage: {
              input_tokens: 10,
              cache_read_input_tokens: 9000,
              cache_creation_input_tokens: 290,
              output_tokens: 20,
            },
          },
        });
        add({
          type: 'user',
          promptId,
          timestamp: next(),
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: id,
                content: `step ${call + 1} output`,
                ...(call === 1 ? { is_error: true } : {}),
              },
            ],
          },
          toolUseResult: { stdout: `step ${call + 1} output`, originalFile: 'z'.repeat(2_000) },
        });
      }
      add({
        type: 'assistant',
        timestamp: next(),
        requestId: `req-${index}-final`,
        message: {
          id: `msg-${index}-final`,
          role: 'assistant',
          model: 'synthetic-claude-model',
          content: [{ type: 'text', text: `Claude answer ${seq}` }],
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 9000,
            cache_creation_input_tokens: 290,
            output_tokens: 60,
          },
        },
      });
      lines.push(JSON.stringify({ type: 'last-prompt', sessionId: claudeUuid(file) }));
      lastUuid.set(file, parent);
      lastAt.set(file, t);
      appendFileSync(join(projectDir, `${claudeUuid(file)}.jsonl`), lines.join('\n') + '\n');
    }
  } finally {
    inDb.close();
    outDb.close();
  }
  for (const [file, ms] of lastAt) {
    utimesSync(join(projectDir, `${claudeUuid(file)}.jsonl`), ms / 1000, ms / 1000);
  }
}

function claim(outboundPath: string, key: string, value: string): void {
  ensureSchema(outboundPath, 'outbound');
  const db = new Database(outboundPath);
  db.prepare('INSERT OR REPLACE INTO session_state (key, value, updated_at) VALUES (?, ?, ?)').run(
    key,
    value,
    '2026-10-01T00:00:00.000Z',
  );
  db.close();
}

function claudeProjectFile(n: number): string {
  return join(tmp, 'claude-home', 'projects', CLAUDE_DIR, `${claudeUuid(n)}.jsonl`);
}

function pageAll(limit: number, opts: SessionTurnsOptions = options, sessionId = 'sess-turns') {
  const turns: SessionTurn[] = [];
  const pages: ReturnType<typeof querySessionTurns>[] = [];
  let cursor: string | null = null;
  do {
    const params: Record<string, string> = { limit: String(limit) };
    if (cursor) params.cursor = cursor;
    const page = querySessionTurns(sessionId, new URLSearchParams(params), opts);
    pages.push(page);
    turns.unshift(...page.turns);
    cursor = page.nextCursor;
  } while (cursor && pages.length < 200);
  return { pages, turns };
}

function claudeCalls(turn: SessionTurn) {
  return turn.trace.items.filter((item) => item.kind === 'tool_call' && item.source?.startsWith('claude:'));
}

function expectOwnClaudeTrace(turns: SessionTurn[], indices: number[], callsPerTurn: number): void {
  for (const index of indices) {
    const turn = turns.find((candidate) => candidate.inbound.id === claudeMessageId(index));
    expect(turn, claudeMessageId(index)).toBeDefined();
    const calls = claudeCalls(turn!);
    expect(calls.map((item) => item.tool?.callId)).toEqual(
      Array.from({ length: callsPerTurn }, (_, call) => `toolu_${index}_${call}`),
    );
    expect(calls.map((item) => item.tool?.status)).toEqual(
      Array.from({ length: callsPerTurn }, (_, call) => (call === 1 ? 'failure' : 'success')),
    );
    expect(calls.every((item) => item.tool?.output === `step ${calls.indexOf(item) + 1} output`)).toBe(true);
    expect(turn!.trace.unavailable).toBeNull();
    expect(turn!.trace.partial).toBe(false);
  }
}

function expectNoRepeats(turns: SessionTurn[]): void {
  const ids = turns.flatMap((turn) => turn.trace.items.map((item) => item.id));
  expect(new Set(ids).size).toBe(ids.length);
  expect(new Set(turns.map((turn) => turn.inbound.id)).size).toBe(turns.length);
}

describe('querySessionTurns with Claude session records', () => {
  beforeEach(() => {
    options.claudeHomeFor = () => join(tmp, 'claude-home');
  });

  it.each([1, 3, 10])('gives every Claude turn its own calls and results across pages of %i', (limit) => {
    writeSyntheticClaudeSession({ from: 0, to: 24, callsPerTurn: 3, fileOf: (index) => Math.floor(index / 8) + 1 });
    renameSync(claudeProjectFile(1), `${claudeProjectFile(1)}.rotated-1790000000000`);
    claim(join(tmp, 'outbound.db'), 'continuation:claude', claudeUuid(3));
    claim(join(tmp, 'outbound.db'), `transcript-history:claude:${claudeUuid(2)}`, claudeUuid(2));
    const { turns, pages } = pageAll(limit);
    expect(turns.map((turn) => turn.number)).toEqual(Array.from({ length: 24 }, (_, index) => index + 1));
    expectOwnClaudeTrace(
      turns,
      Array.from({ length: 24 }, (_, index) => index),
      3,
    );
    expectNoRepeats(turns);
    expect(pages[0].trace.claude).toEqual({ files: 3, missing: 0, unattributed: 0 });
    expect(JSON.stringify(pages)).not.toContain('originalFile');
  });

  it.each([1, 3, 10])('shows Codex and Claude turns of one session with their own traces, limit %i', (limit) => {
    seed(8, 2);
    writeSyntheticClaudeSession({ from: 8, to: 16, callsPerTurn: 2, fileOf: () => 1 });
    claim(join(tmp, 'outbound.db'), 'continuation:claude', claudeUuid(1));
    const { turns } = pageAll(limit);
    expect(turns.map((turn) => turn.number)).toEqual(Array.from({ length: 16 }, (_, index) => index + 1));
    for (const turn of turns.slice(0, 8)) {
      const calls = turn.trace.items.filter((item) => item.kind === 'tool_call');
      expect(calls).toHaveLength(2);
      expect(calls.every((item) => !item.source?.startsWith('claude:'))).toBe(true);
    }
    expectOwnClaudeTrace(
      turns,
      Array.from({ length: 8 }, (_, index) => index + 8),
      2,
    );
    expectNoRepeats(turns);
  });

  it.each([1, 3])('pages through Claude files whose times overlap, limit %i', (limit) => {
    writeSyntheticClaudeSession({ from: 0, to: 12, callsPerTurn: 2, fileOf: (index) => (index % 2 === 0 ? 1 : 2) });
    const { turns } = pageAll(limit);
    expect(turns.map((turn) => turn.number)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
    expectOwnClaudeTrace(
      turns,
      Array.from({ length: 12 }, (_, index) => index),
      2,
    );
    expectNoRepeats(turns);
  });

  it('skips Claude files older than the page and reads them on a later page', () => {
    writeSyntheticClaudeSession({ from: 0, to: 12, callsPerTurn: 1, fileOf: (index) => (index < 6 ? 1 : 2) });
    const first = querySessionTurns('sess-turns', new URLSearchParams({ limit: '3' }), options);
    expect(first.trace.files).toEqual([`${CLAUDE_DIR}/${claudeUuid(2)}.jsonl`]);
    const { turns } = pageAll(3);
    expectOwnClaudeTrace(
      turns,
      Array.from({ length: 12 }, (_, index) => index),
      1,
    );
  });

  it('continues a page after its Claude file was rotated, and reports a deleted one', () => {
    writeSyntheticClaudeSession({ from: 0, to: 6, callsPerTurn: 1, fileOf: () => 1 });
    const first = querySessionTurns('sess-turns', new URLSearchParams({ limit: '2' }), options);
    renameSync(claudeProjectFile(1), `${claudeProjectFile(1)}.rotated-1790000000000`);
    const second = querySessionTurns(
      'sess-turns',
      new URLSearchParams({ limit: '2', cursor: first.nextCursor! }),
      options,
    );
    expectOwnClaudeTrace(second.turns, [2, 3], 1);
    rmSync(`${claudeProjectFile(1)}.rotated-1790000000000`);
    const third = querySessionTurns(
      'sess-turns',
      new URLSearchParams({ limit: '2', cursor: second.nextCursor! }),
      options,
    );
    expect(third.turns.map((turn) => turn.inbound.id)).toEqual([claudeMessageId(0), claudeMessageId(1)]);
    expect(third.trace.readErrors.some((error) => error.failure?.code === 'session_claude_trace_unreadable')).toBe(
      true,
    );
    expect(third.turns.every((turn) => turn.trace.unavailable === 'claude_unreadable')).toBe(true);
  });

  it('never reads a path a cursor names that is not listed for this session', () => {
    writeSyntheticClaudeSession({ from: 0, to: 4, callsPerTurn: 1, fileOf: () => 1 });
    const outside = join(tmp, 'outside.jsonl');
    writeFileSync(outside, readFileSync(claudeProjectFile(1)));
    const page = querySessionTurns('sess-turns', new URLSearchParams({ limit: '2' }), options);
    const decoded = JSON.parse(Buffer.from(page.nextCursor!, 'base64url').toString('utf8')) as Record<string, unknown>;
    for (const f of [`claude:${CLAUDE_DIR}/../../outside.jsonl`, `claude:${CLAUDE_DIR}/${claudeUuid(9)}.jsonl`]) {
      const forged = Buffer.from(JSON.stringify({ ...decoded, u: [], p: [], trace: [{ f, e: 10 }] })).toString(
        'base64url',
      );
      const older = querySessionTurns('sess-turns', new URLSearchParams({ limit: '2', cursor: forged }), options);
      expect(older.turns.every((turn) => claudeCalls(turn).length === 0)).toBe(true);
      expect(older.trace.files).toEqual([]);
      expect(older.trace.readErrors.some((error) => error.failure?.code === 'session_claude_trace_unreadable')).toBe(
        true,
      );
    }
    for (const bad of [
      { f: '../x', e: 1 },
      { f: 'claude:x', e: -1 },
    ]) {
      const forged = Buffer.from(JSON.stringify({ ...decoded, trace: [bad] })).toString('base64url');
      expect(() => querySessionTurns('sess-turns', new URLSearchParams({ cursor: forged }), options)).toThrow(
        InvalidQueryError,
      );
    }
  });

  it('accepts a v1 cursor: Codex continues, Claude turns behind it say their records are unreadable', () => {
    seed(4, 1);
    writeSyntheticClaudeSession({ from: 4, to: 8, callsPerTurn: 1, fileOf: () => 1 });
    const page = querySessionTurns('sess-turns', new URLSearchParams({ limit: '2' }), options);
    const oldest = page.turns[0].inbound;
    const v1 = (sortTime: number) =>
      Buffer.from(JSON.stringify({ v: 1, sortTime, id: oldest.id, trace: null })).toString('base64url');
    const decoded = JSON.parse(Buffer.from(page.nextCursor!, 'base64url').toString('utf8')) as { sortTime: number };
    const older = pageAll(10, options);
    expect(older.turns).toHaveLength(8);
    const fromV1 = querySessionTurns(
      'sess-turns',
      new URLSearchParams({ limit: '10', cursor: v1(decoded.sortTime) }),
      options,
    );
    expect(fromV1.turns.map((turn) => turn.inbound.id)).toEqual([
      ...Array.from({ length: 4 }, (_, index) => syntheticMessageId(index)),
      claudeMessageId(4),
      claudeMessageId(5),
    ]);
    expect(fromV1.turns.slice(0, 4).every((turn) => turn.trace.items.some((item) => item.kind === 'tool_call'))).toBe(
      true,
    );
    expect(fromV1.turns.slice(4).map((turn) => turn.trace.unavailable)).toEqual([
      'claude_unreadable',
      'claude_unreadable',
    ]);
  });

  describe('Claude files that change between page requests', () => {
    function appendResumedRecord(n: number): void {
      appendFileSync(
        claudeProjectFile(n),
        [
          JSON.stringify({
            type: 'assistant',
            timestamp: new Date().toISOString(),
            sessionId: claudeUuid(n),
            message: {
              id: 'msg-resumed',
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'toolu_resumed', name: 'Bash', input: { command: 'echo resumed' } }],
            },
          }),
          JSON.stringify({ type: 'last-prompt', sessionId: claudeUuid(n) }),
        ].join('\n') + '\n',
      );
    }

    function touch(path: string): void {
      const now = Date.now() / 1000;
      utimesSync(path, now, now);
    }

    function pageFrom(cursor: string, limit: number) {
      return querySessionTurns('sess-turns', new URLSearchParams({ limit: String(limit), cursor }), options);
    }

    function pageAround(limit: number, after: number, change: () => void) {
      const pages = [querySessionTurns('sess-turns', new URLSearchParams({ limit: String(limit) }), options)];
      while (pages.at(-1)!.nextCursor) {
        if (pages.length === after) change();
        pages.push(pageFrom(pages.at(-1)!.nextCursor!, limit));
      }
      return { pages, turns: pages.flatMap((page) => page.turns).sort((a, b) => a.number - b.number) };
    }

    it.each([
      ['appended to after the first page', 1, () => appendResumedRecord(1)],
      ['touched after the first page', 1, () => touch(claudeProjectFile(1))],
      ['appended to after the second page', 2, () => appendResumedRecord(1)],
      ['touched after the second page', 2, () => touch(claudeProjectFile(1))],
      [
        'rotated after the first page',
        1,
        () => renameSync(claudeProjectFile(1), `${claudeProjectFile(1)}.rotated-1790000000000`),
      ],
    ] as const)('reads a skipped older file %s', (_label, after, change) => {
      writeSyntheticClaudeSession({ from: 0, to: 12, callsPerTurn: 1, fileOf: (index) => (index < 6 ? 1 : 2) });
      const { pages, turns } = pageAround(3, after, change);
      expect(pages[0].trace.files).toEqual([`${CLAUDE_DIR}/${claudeUuid(2)}.jsonl`]);
      expect(turns.map((turn) => turn.number)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
      expectOwnClaudeTrace(
        turns,
        Array.from({ length: 12 }, (_, index) => index),
        1,
      );
      expectNoRepeats(turns);
      expect(JSON.stringify(pages.slice(after))).not.toContain('toolu_resumed');
    });

    it.each([
      ['appended to', () => appendResumedRecord(1)],
      ['touched', () => touch(claudeProjectFile(1))],
    ] as const)('continues a partly read file that was %s between pages', (_label, change) => {
      writeSyntheticClaudeSession({ from: 0, to: 12, callsPerTurn: 2, fileOf: () => 1 });
      const { pages, turns } = pageAround(3, 1, change);
      expectOwnClaudeTrace(
        turns,
        Array.from({ length: 12 }, (_, index) => index),
        2,
      );
      expectNoRepeats(turns);
      expect(JSON.stringify(pages.slice(1))).not.toContain('toolu_resumed');
    });

    it('leaves a file created after the first page to newer pages', () => {
      writeSyntheticClaudeSession({ from: 0, to: 12, callsPerTurn: 1, fileOf: (index) => (index < 6 ? 1 : 2) });
      const { pages, turns } = pageAround(3, 1, () => appendResumedRecord(3));
      expectOwnClaudeTrace(
        turns,
        Array.from({ length: 12 }, (_, index) => index),
        1,
      );
      expect(JSON.stringify(pages)).not.toContain('toolu_resumed');
    });

    it('reports a skipped file deleted before it was read without naming it', () => {
      writeSyntheticClaudeSession({ from: 0, to: 12, callsPerTurn: 1, fileOf: (index) => (index < 6 ? 1 : 2) });
      const { pages, turns } = pageAround(3, 1, () => rmSync(claudeProjectFile(1)));
      expectOwnClaudeTrace(turns, [6, 7, 8, 9, 10, 11], 1);
      expect(turns.slice(0, 6).every((turn) => turn.trace.unavailable === 'claude_unreadable')).toBe(true);
      const lost = pages.flatMap((page) => page.trace.readErrors);
      expect(lost.some((error) => error.failure?.code === 'session_claude_trace_unreadable')).toBe(true);
      expect(lost.every((error) => error.source === 'claude')).toBe(true);
    });

    it('reaches every file when more wait unread than a cursor lists', () => {
      options.cursorUnreadMax = 5;
      writeSyntheticClaudeSession({ from: 0, to: 40, callsPerTurn: 1, fileOf: (index) => index + 1 });
      const { pages, turns } = pageAround(4, 0, () => {});
      const cursors = pages
        .filter((page) => page.nextCursor)
        .map(
          (page) =>
            JSON.parse(Buffer.from(page.nextCursor!, 'base64url').toString('utf8')) as {
              u: string[];
              o?: { b: string[] };
            },
        );
      const grouped = (cursors[0].o?.b ?? []).reduce(
        (sum, entry) => sum + Number.parseInt(entry === '0' ? '0' : entry.slice(0, -12), 36),
        0,
      );
      expect(grouped).toBeGreaterThan(20);
      expect(cursors.every((cursor) => cursor.u.length <= 5)).toBe(true);
      expect(turns.map((turn) => turn.number)).toEqual(Array.from({ length: 40 }, (_, index) => index + 1));
      expectOwnClaudeTrace(
        turns,
        Array.from({ length: 40 }, (_, index) => index),
        1,
      );
      expectNoRepeats(turns);
      expect(pages.every((page) => page.trace.readErrors.length === 0)).toBe(true);
    });

    const allTurns = (count: number) => Array.from({ length: count }, (_, index) => index);

    it('reads a grouped file that was touched between pages', () => {
      options.cursorUnreadMax = 5;
      writeSyntheticClaudeSession({ from: 0, to: 40, callsPerTurn: 1, fileOf: (index) => index + 1 });
      const { pages, turns } = pageAround(4, 1, () => touch(claudeProjectFile(2)));
      expect(turns.map((turn) => turn.number)).toEqual(allTurns(40).map((index) => index + 1));
      expectOwnClaudeTrace(turns, allTurns(40), 1);
      expectNoRepeats(turns);
      expect(pages.every((page) => page.trace.readErrors.length === 0)).toBe(true);
    });

    it.each([
      ['appended to', () => appendResumedRecord(2)],
      ['deleted', () => rmSync(claudeProjectFile(2))],
    ] as const)('marks only the turn of a grouped file that was %s as unreadable', (_label, change) => {
      options.cursorUnreadMax = 5;
      writeSyntheticClaudeSession({ from: 0, to: 40, callsPerTurn: 1, fileOf: (index) => index + 1 });
      const { pages, turns } = pageAround(4, 1, change);
      expect(turns.map((turn) => turn.number)).toEqual(allTurns(40).map((index) => index + 1));
      expectNoRepeats(turns);
      expect(turns[1].trace.unavailable).toBe('claude_unreadable');
      expect(claudeCalls(turns[1])).toEqual([]);
      expectOwnClaudeTrace(
        turns,
        allTurns(40).filter((index) => index !== 1),
        1,
      );
      const lost = pages.flatMap((page) => page.trace.readErrors);
      expect(lost).toHaveLength(1);
      expect(lost[0]).toMatchObject({ source: 'claude', failure: { code: 'session_claude_trace_unreadable' } });
      expect(JSON.stringify(pages.slice(1))).not.toContain('toolu_resumed');
    });

    it('keeps the turns of unchanged grouped files when several grouped files change at once', () => {
      options.cursorUnreadMax = 5;
      writeSyntheticClaudeSession({ from: 0, to: 40, callsPerTurn: 1, fileOf: (index) => index + 1 });
      const changed = [2, 3, 5, 8, 13, 21];
      const { pages, turns } = pageAround(4, 1, () => changed.forEach((n) => appendResumedRecord(n)));
      expect(turns.map((turn) => turn.number)).toEqual(allTurns(40).map((index) => index + 1));
      expectNoRepeats(turns);
      for (const n of changed) expect(turns[n - 1].trace.unavailable, `file ${n}`).toBe('claude_unreadable');
      const unchanged = allTurns(40).filter((index) => !changed.includes(index + 1));
      for (const index of unchanged) {
        const calls = claudeCalls(turns[index]).map((item) => item.tool?.callId);
        if (turns[index].trace.unavailable === 'claude_unreadable') expect(calls).toEqual([]);
        else expect(calls).toEqual([`toolu_${index}_0`]);
      }
      const kept = unchanged.filter((index) => turns[index].trace.unavailable === null);
      expect(kept.length).toBeGreaterThanOrEqual(unchanged.length - 4);
      expectOwnClaudeTrace(turns, kept, 1);
      expect(JSON.stringify(pages.slice(1))).not.toContain('toolu_resumed');
    });

    it('keeps the cursor within the URL limit with hundreds of unread files and one that changes', () => {
      writeSyntheticClaudeSession({ from: 0, to: 260, callsPerTurn: 1, fileOf: (index) => index + 1 });
      const { pages, turns } = pageAround(10, 1, () => appendResumedRecord(2));
      const cursors = pages.flatMap((page) => (page.nextCursor ? [page.nextCursor] : []));
      const first = JSON.parse(Buffer.from(cursors[0], 'base64url').toString('utf8')) as {
        u: string[];
        o?: unknown;
      };
      expect(first.u.length).toBeLessThanOrEqual(200);
      expect(first.o).toBeDefined();
      expect(cursors.every((cursor) => cursor.length <= CURSOR_MAX_CHARS)).toBe(true);
      expect(turns.map((turn) => turn.number)).toEqual(allTurns(260).map((index) => index + 1));
      expectNoRepeats(turns);
      expect(turns[1].trace.unavailable).toBe('claude_unreadable');
      expectOwnClaudeTrace(
        turns,
        allTurns(260).filter((index) => index !== 1),
        1,
      );
      expect(pages.flatMap((page) => page.trace.readErrors)).toHaveLength(1);
    }, 120_000);

    it('keeps the cursor short while many older files wait unread', () => {
      writeSyntheticClaudeSession({ from: 0, to: 120, callsPerTurn: 1, fileOf: (index) => index + 1 });
      const first = querySessionTurns('sess-turns', new URLSearchParams({ limit: '20' }), options);
      const decoded = JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString('utf8')) as { u: string[] };
      expect(decoded.u.length).toBeGreaterThanOrEqual(95);
      expect(first.nextCursor!.length).toBeLessThan(decoded.u.length * 25);
      const { turns } = pageAll(20);
      expectOwnClaudeTrace(
        turns,
        Array.from({ length: 120 }, (_, index) => index),
        1,
      );
    });
  });

  describe('Claude files read part way', () => {
    const interleaved = (files: number) => (index: number) => (index % files) + 1;

    function decode(cursor: string) {
      return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
        trace: Array<{ f: string; e: number }>;
        p?: string[];
        u: string[];
      };
    }

    async function withTurnsServer<T>(run: (origin: string) => Promise<T>): Promise<T> {
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://board.invalid');
        const route = matchRuntimeBoardRoute(url.pathname);
        if (route?.kind !== 'session-turns') {
          res.writeHead(404).end();
          return;
        }
        try {
          const body = JSON.stringify(querySessionTurns(route.sessionId, url.searchParams, options));
          res.writeHead(200, { 'content-type': 'application/json' }).end(body);
        } catch (err) {
          res.writeHead(err instanceof InvalidQueryError ? 400 : 500).end(String(err));
        }
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        return await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }

    const browserHeaders = {
      accept: 'application/json',
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'user-agent': `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${'AppleWebKit/537.36 '.repeat(4)}`,
      cookie: `nanoclaw_session=${'s'.repeat(512)}; ${Array.from({ length: 8 }, (_, n) => `pref${n}=${'v'.repeat(100)}`).join('; ')}`,
    };

    async function pageOverHttp(origin: string) {
      const turns: SessionTurn[] = [];
      const pages: ReturnType<typeof querySessionTurns>[] = [];
      let cursor: string | null = null;
      do {
        const path: string = `/api/runtime-board/sessions/${encodeURIComponent('sess-turns')}/turns`;
        const response = await fetch(`${origin}${cursor ? `${path}?cursor=${encodeURIComponent(cursor)}` : path}`, {
          headers: browserHeaders,
        });
        expect(response.status, `page ${pages.length + 1}`).toBe(200);
        const page = (await response.json()) as ReturnType<typeof querySessionTurns>;
        pages.push(page);
        turns.unshift(...page.turns);
        cursor = page.nextCursor;
      } while (cursor && pages.length < 200);
      return { pages, turns };
    }

    it('pages over HTTP through hundreds of Claude files read part way', async () => {
      writeSyntheticClaudeSession({ from: 0, to: 800, callsPerTurn: 1, fileOf: interleaved(400) });
      const { pages, turns } = await withTurnsServer(pageOverHttp);
      expect(turns.map((turn) => turn.number)).toEqual(Array.from({ length: 800 }, (_, index) => index + 1));
      expectOwnClaudeTrace(
        turns,
        Array.from({ length: 800 }, (_, index) => index),
        1,
      );
      expectNoRepeats(turns);
      expect(pages.every((page) => page.trace.readErrors.length === 0)).toBe(true);
      const cursors = pages.flatMap((page) => (page.nextCursor ? [page.nextCursor] : []));
      expect(Math.max(...cursors.map((cursor) => decode(cursor).p?.length ?? 0))).toBeGreaterThanOrEqual(390);
      expect(cursors.every((cursor) => cursor.length <= CURSOR_MAX_CHARS)).toBe(true);
      expect(
        cursors.every((cursor) => decode(cursor).trace.every((position) => !position.f.startsWith('claude:'))),
      ).toBe(true);
    }, 120_000);

    it('a cursor longer than the limit would be refused by the listener', async () => {
      writeSyntheticClaudeSession({ from: 0, to: 4, callsPerTurn: 1, fileOf: () => 1 });
      await withTurnsServer(async (origin) => {
        const response = await fetch(
          `${origin}/api/runtime-board/sessions/sess-turns/turns?cursor=${'A'.repeat(CURSOR_MAX_CHARS + 6 * 1024)}`,
          { headers: browserHeaders },
        );
        expect(response.status).toBe(431);
      });
    });

    it('keeps every turn reachable once more files are read part way than the cursor holds', () => {
      options.cursorUnreadMax = 5;
      options.cursorMaxChars = 900;
      writeSyntheticClaudeSession({ from: 0, to: 160, callsPerTurn: 1, fileOf: interleaved(80) });
      const { pages, turns } = pageAll(10);
      const cursors = pages.flatMap((page) => (page.nextCursor ? [page.nextCursor] : []));
      expect(cursors.every((cursor) => cursor.length <= 900)).toBe(true);
      expect(turns.map((turn) => turn.number)).toEqual(Array.from({ length: 160 }, (_, index) => index + 1));
      expectNoRepeats(turns);
      expectOwnClaudeTrace(
        turns,
        Array.from({ length: 80 }, (_, index) => index + 80),
        1,
      );
      const older = turns.slice(0, 80);
      for (const [index, turn] of older.entries()) {
        const calls = claudeCalls(turn).map((item) => item.tool?.callId);
        if (turn.trace.unavailable === 'claude_unreadable') expect(calls).toEqual([]);
        else expect(calls).toEqual([`toolu_${index}_0`]);
      }
      expect(older.some((turn) => turn.trace.unavailable === 'claude_unreadable')).toBe(true);
      const errors = pages.flatMap((page) => page.trace.readErrors);
      expect(errors.some((error) => /do not fit the page cursor/.test(error.message))).toBe(true);
      expect(errors.every((error) => error.failure?.code === 'session_claude_trace_unreadable')).toBe(true);
    });

    it('continues from a cursor that still lists Claude positions by path', () => {
      writeSyntheticClaudeSession({ from: 0, to: 40, callsPerTurn: 1, fileOf: interleaved(20) });
      const first = querySessionTurns('sess-turns', new URLSearchParams({ limit: '5' }), options);
      const current = decode(first.nextCursor!);
      expect(current.p?.length).toBeGreaterThan(0);
      const byHash = new Map(
        readdirSync(join(tmp, 'claude-home', 'projects', CLAUDE_DIR)).map((name) => {
          const relativePath = `${CLAUDE_DIR}/${name}`;
          return [createHash('sha256').update(relativePath).digest('base64url').slice(0, 8), relativePath];
        }),
      );
      const { p, ...rest } = current;
      const legacy = Buffer.from(
        JSON.stringify({
          ...rest,
          trace: [
            ...rest.trace,
            ...(p ?? []).map((entry) => ({
              f: `claude:${byHash.get(entry.slice(0, 8))}`,
              e: Number.parseInt(entry.slice(8), 36),
            })),
          ],
        }),
        'utf8',
      ).toString('base64url');
      const fromLegacy = querySessionTurns('sess-turns', new URLSearchParams({ limit: '5', cursor: legacy }), options);
      const fromCurrent = querySessionTurns(
        'sess-turns',
        new URLSearchParams({ limit: '5', cursor: first.nextCursor! }),
        options,
      );
      expect(fromLegacy.turns).toEqual(fromCurrent.turns);
      expect(fromLegacy.nextCursor).toBe(fromCurrent.nextCursor);
      expectOwnClaudeTrace(fromLegacy.turns, [30, 31, 32, 33, 34], 1);
    });
  });

  it('opens neither a symlinked file nor an absolute cursor path, and does not echo either', () => {
    writeSyntheticClaudeSession({ from: 0, to: 4, callsPerTurn: 1, fileOf: () => 1 });
    const outside = join(tmp, 'outside.jsonl');
    writeFileSync(outside, readFileSync(claudeProjectFile(1)));
    symlinkSync(outside, join(tmp, 'claude-home', 'projects', CLAUDE_DIR, `${claudeUuid(7)}.jsonl`));
    const page = querySessionTurns('sess-turns', new URLSearchParams({ limit: '2' }), options);
    expect(page.trace.files).toEqual([`${CLAUDE_DIR}/${claudeUuid(1)}.jsonl`]);
    const decoded = JSON.parse(Buffer.from(page.nextCursor!, 'base64url').toString('utf8')) as Record<string, unknown>;
    for (const f of [
      `claude:${outside}`,
      `claude:${CLAUDE_DIR}/${claudeUuid(7)}.jsonl`,
      `codex:${outside}`,
      `codex:../../outside.jsonl`,
    ]) {
      const forged = Buffer.from(JSON.stringify({ ...decoded, u: [], p: [], trace: [{ f, e: 10 }] })).toString(
        'base64url',
      );
      let older;
      try {
        older = querySessionTurns('sess-turns', new URLSearchParams({ limit: '2', cursor: forged }), options);
      } catch (err) {
        expect(err).toBeInstanceOf(InvalidQueryError);
        continue;
      }
      expect(older.trace.files).toEqual([]);
      expect(JSON.stringify(older)).not.toContain('outside');
      expect(JSON.stringify(older)).not.toContain(claudeUuid(7));
    }
  });

  it('pages contiguously from Codex into Claude across files, limits 1 to 5', () => {
    seed(6, 1);
    writeSyntheticClaudeSession({ from: 6, to: 12, callsPerTurn: 1, fileOf: (index) => (index < 9 ? 1 : 2) });
    for (const limit of [1, 2, 4, 5]) {
      const { turns } = pageAll(limit);
      expect(turns.map((turn) => turn.number)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
      expectOwnClaudeTrace(turns, [6, 7, 8, 9, 10, 11], 1);
      for (const turn of turns.slice(0, 6))
        expect(turn.trace.items.some((item) => item.kind === 'tool_call')).toBe(true);
      expectNoRepeats(turns);
    }
  });

  describe('records that lost their session claim', () => {
    beforeEach(() => {
      createSession({
        id: 'sess-other',
        agent_group_id: 'ag-turns',
        messaging_group_id: null,
        thread_id: 'synthetic-thread',
        status: 'active',
        container_status: 'idle',
        last_active: null,
        created_at: '2026-10-01T00:00:00.000Z',
      });
      options.outboundPathFor = (_group, sessionId) =>
        sessionId === 'sess-turns' ? join(tmp, 'outbound.db') : join(tmp, `${sessionId}-outbound.db`);
    });

    it('does not guess in a group with several sessions and says unclaimed records exist', () => {
      writeSyntheticClaudeSession({ from: 0, to: 4, callsPerTurn: 1, fileOf: (index) => (index < 2 ? 1 : 2) });
      claim(join(tmp, 'outbound.db'), 'continuation:claude', claudeUuid(2));
      writeFileSync(claudeProjectFile(3), readFileSync(claudeProjectFile(1)));
      claim(join(tmp, 'sess-other-outbound.db'), 'continuation:claude', claudeUuid(3));
      const page = querySessionTurns('sess-turns', new URLSearchParams({ limit: '4' }), options);
      expectOwnClaudeTrace(page.turns, [2, 3], 1);
      expect(page.turns.slice(0, 2).map((turn) => turn.trace.unavailable)).toEqual([
        'claude_unattributed',
        'claude_unattributed',
      ]);
      expect(page.turns.slice(0, 2).every((turn) => turn.trace.items.length === 0)).toBe(true);
      expect(page.trace.claude).toEqual({ files: 1, missing: 0, unattributed: 1 });
    });

    it('says the records are unreadable when no unclaimed file overlaps', () => {
      writeSyntheticClaudeSession({ from: 0, to: 2, callsPerTurn: 1, fileOf: () => 1 });
      rmSync(claudeProjectFile(1));
      claim(join(tmp, 'outbound.db'), 'continuation:claude', claudeUuid(1));
      const page = querySessionTurns('sess-turns', new URLSearchParams(), options);
      expect(page.turns.map((turn) => turn.trace.unavailable)).toEqual(['claude_unreadable', 'claude_unreadable']);
      expect(page.trace.claude).toEqual({ files: 0, missing: 1, unattributed: 0 });
    });
  });
});
