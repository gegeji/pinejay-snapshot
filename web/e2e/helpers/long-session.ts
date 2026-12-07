import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import Database from 'better-sqlite3';

export const SYNTHETIC_START = '2026-10-01T08:00:00.000Z';

export interface SyntheticLongSessionInput {
  inboundPath: string;
  outboundPath: string;
  sessionDir: string;
  sessionId: string;
  turns: number;
  callsPerTurn: number;
  startAt?: string;
  toolMixTurns?: number[];
  claudeTurns?: number[];
}

export const SYNTHETIC_CLAUDE_SESSION = '00000000-0000-4000-8000-00000000e2e0';

function claudeTurnLines(index: number, calls: number, next: () => string, parent: { uuid: string | null }): string[] {
  const promptId = `synthetic-claude-prompt-${index}`;
  const lines: string[] = [];
  const add = (fields: Record<string, unknown>) => {
    const uuid = `synthetic-claude-${index}-${lines.length}`;
    lines.push(JSON.stringify({ parentUuid: parent.uuid, uuid, sessionId: SYNTHETIC_CLAUDE_SESSION, ...fields }));
    parent.uuid = uuid;
  };
  add({
    type: 'user',
    promptId,
    timestamp: next(),
    message: {
      role: 'user',
      content: `<message id="${index + 1}" from="synthetic:web" sender="Reader" time="Oct 1, 2026">Synthetic question ${index + 1}</message>`,
    },
  });
  for (let call = 0; call < calls; call += 1) {
    const id = `toolu_synthetic_${index}_${call}`;
    add({
      type: 'assistant',
      timestamp: next(),
      requestId: `req-synthetic-${index}-${call}`,
      message: {
        id: `msg-synthetic-${index}-${call}`,
        role: 'assistant',
        model: 'synthetic-claude-model',
        content: [{ type: 'tool_use', id, name: 'Bash', input: { command: `echo claude step ${call + 1}` } }],
        usage: {
          input_tokens: 10,
          cache_read_input_tokens: 30_000,
          cache_creation_input_tokens: 500,
          output_tokens: 40,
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
            content: `claude step ${call + 1}`,
            ...(call % 2 === 1 ? { is_error: true } : {}),
          },
        ],
      },
      toolUseResult: { stdout: `claude step ${call + 1}` },
    });
  }
  add({
    type: 'assistant',
    timestamp: next(),
    requestId: `req-synthetic-${index}-final`,
    message: {
      id: `msg-synthetic-${index}-final`,
      role: 'assistant',
      model: 'synthetic-claude-model',
      content: [{ type: 'text', text: `Synthetic answer ${index + 1}` }],
      usage: { input_tokens: 10, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 500, output_tokens: 90 },
    },
  });
  return lines;
}

export const TOOL_MIX_CALLS = 3;

const MIX_SCRIPT = `const results = await Promise.allSettled([
  tools.exec_command({ cmd: "git -C data status --short" }),
  tools.mcp__chronicle__statement_get({ id: 4821 }),
  tools.exec_command({ cmd: "ls data/places/synthetic" }),
]);
return results;`;

const MIX_PATCH = [
  '*** Begin Patch',
  '*** Update File: notes/synthetic.md',
  '@@',
  ' Time: afternoon',
  '-Place: north studio',
  '+Place: south studio',
  '+Source: synthetic fragment 14',
  '*** End Patch',
].join('\n');

function toolMixLines(index: number, next: () => string): string[] {
  const id = (name: string) => `synthetic-${name}-${index}`;
  return [
    line(next(), 'response_item', { type: 'custom_tool_call', name: 'exec', call_id: id('script'), input: MIX_SCRIPT }),
    line(next(), 'response_item', {
      type: 'custom_tool_call_output',
      call_id: id('script'),
      output: JSON.stringify([
        { type: 'input_text', text: 'Script completed\nWall time 0.8 seconds\nOutput:\n' },
        {
          type: 'input_text',
          text: JSON.stringify([
            { status: 'fulfilled', value: { chunk_id: 'c1', wall_time_seconds: 0.3, exit_code: 0, output: '' } },
            { status: 'fulfilled', value: { content: [{ type: 'text', text: 'Statement 4821: south studio' }] } },
            { status: 'rejected', reason: { message: 'ls: data/places/synthetic: No such file or directory' } },
          ]),
        },
      ]),
    }),
    line(next(), 'response_item', {
      type: 'custom_tool_call',
      name: 'apply_patch',
      call_id: id('patch'),
      input: MIX_PATCH,
    }),
    line(next(), 'response_item', {
      type: 'custom_tool_call_output',
      call_id: id('patch'),
      output: JSON.stringify({
        output: 'Success. Updated the following files:\nM notes/synthetic.md\n',
        metadata: { exit_code: 0, duration_seconds: 0.1 },
      }),
    }),
    line(next(), 'response_item', {
      type: 'function_call',
      name: 'mcp__chronicle__fragment_search',
      call_id: id('mcp'),
      arguments: JSON.stringify({ query: 'synthetic interview', limit: 3 }),
    }),
    line(next(), 'event_msg', {
      type: 'mcp_tool_call_end',
      call_id: id('mcp'),
      invocation: {
        server: 'chronicle',
        tool: 'fragment_search',
        arguments: { query: 'synthetic interview', limit: 3 },
      },
      duration: { secs: 0, nanos: 400_000_000 },
      result: { Ok: { content: [{ type: 'text', text: '3 synthetic fragments' }], isError: false } },
    }),
  ];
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

export function syntheticMessageId(index: number): string {
  return `synthetic-msg-${String(index).padStart(3, '0')}`;
}

export function writeSyntheticLongSession(input: SyntheticLongSessionInput): void {
  const start = Date.parse(input.startAt ?? SYNTHETIC_START);
  const rollout: string[] = [
    line(iso(start - MINUTE), 'session_meta', { id: `synthetic-${input.sessionId}`, cwd: '/workspace/agent' }),
  ];
  const claude: string[] = [];
  const claudeParent = { uuid: null as string | null };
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
      if (input.claudeTurns?.includes(index)) {
        claude.push(...claudeTurnLines(index, input.callsPerTurn, next, claudeParent));
        continue;
      }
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
            output: `Chunk ID: c${call}\nWall time: 0.1 seconds\nProcess exited with code 0\nOriginal token count: 4\nOutput:\nsynthetic step ${call + 1}\n`,
          }),
        );
      }
      if (input.toolMixTurns?.includes(index)) rollout.push(...toolMixLines(index, next));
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
    }
  } finally {
    inDb.close();
    outDb.close();
  }
  const dir = join(input.sessionDir, 'codex', 'sessions', '2026', '10', '01');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'rollout-2026-10-01T07-59-00-synthetic.jsonl'), rollout.join('\n') + '\n');
  if (claude.length > 0) {
    const projects = join(dirname(input.sessionDir), '.claude-shared', 'projects', '-workspace-agent');
    mkdirSync(projects, { recursive: true });
    writeFileSync(join(projects, `${SYNTHETIC_CLAUDE_SESSION}.jsonl`), claude.join('\n') + '\n');
  }
}
