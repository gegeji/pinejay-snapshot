import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { parseRolloutJsonl, readSessionTranscript } from './transcript.js';

function line(o: unknown): string {
  return JSON.stringify(o);
}

describe('modern Codex records', () => {
  const completed = (item: Record<string, unknown>, turnId = 'provider-turn') =>
    line({
      type: 'event_msg',
      timestamp: '2026-10-13T14:00:00Z',
      payload: { type: 'item_completed', turn_id: turnId, item },
    });

  it('reads public reasoning from both shapes and counts only unreadable encrypted content', () => {
    const parsed = parseRolloutJsonl(
      [
        line({ type: 'turn_context', payload: { id: 'provider-turn' } }),
        line({
          type: 'response_item',
          payload: {
            type: 'reasoning',
            summary: [{ type: 'summary_text', text: 'Check the query.' }],
            encrypted_content: 'secret',
          },
        }),
        completed({ type: 'Reasoning', id: 'r', summary_text: ['Check the query.'], raw_content: [] }),
        completed({ type: 'Reasoning', id: 'r2', summary_text: [], raw_content: ['Public reasoning'] }),
        line({ type: 'response_item', payload: { type: 'reasoning', summary: [], encrypted_content: 'secret' } }),
        completed({ type: 'Reasoning', summary_text: [], raw_content: [] }),
      ].join('\n'),
    );
    expect(
      parsed.items.filter((item) => item.semantic?.type === 'reasoning_summary').map((item) => item.semantic),
    ).toEqual([
      { type: 'reasoning_summary', text: 'Check the query.' },
      { type: 'reasoning_summary', text: 'Public reasoning' },
    ]);
    expect(parsed.skipped.encryptedReasoning).toBe(1);
  });

  it.each([false, true])(
    'deduplicates modern tools and legacy copies without losing completion results (modern first: %s)',
    (modernFirst) => {
      const modern = completed({
        type: 'McpToolCall',
        id: 'call',
        server: 'mem',
        tool: 'search',
        arguments: { q: 'x' },
        status: 'completed',
        result: { content: [{ type: 'text', text: 'authoritative' }] },
        duration: { secs: 1, nanos: 0 },
      });
      const legacy = [
        line({
          type: 'response_item',
          payload: { type: 'function_call', call_id: 'call', name: 'search', arguments: '{}' },
        }),
        line({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'call', output: 'legacy' } }),
      ];
      const parsed = parseRolloutJsonl(
        [
          line({ type: 'turn_context', payload: { id: 'provider-turn' } }),
          ...(modernFirst ? [modern, ...legacy] : [...legacy, modern]),
          modern,
        ].join('\n'),
      );
      const calls = parsed.items.filter((item) => item.tool);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        providerTurnId: 'provider-turn',
        tool: {
          status: 'success',
          durationMs: 1000,
          outputValue: { content: [{ type: 'text', text: 'authoritative' }] },
        },
      });
    },
  );

  it('projects completed messages, command failures, patches and request usage while retaining turn totals separately', () => {
    const parsed = parseRolloutJsonl(
      [
        completed({
          type: 'UserMessage',
          id: 'u',
          content: [{ type: 'text', text: '<message id="7" sender="Wen">question</message>' }],
        }),
        completed({
          type: 'CommandExecution',
          id: 'c',
          command: ['false'],
          exit_code: 1,
          status: 'completed',
          aggregated_output: 'bad',
        }),
        completed({
          type: 'FileChange',
          id: 'f',
          changes: { 'a.ts': { type: 'add' } },
          status: 'completed',
          stdout: 'done',
        }),
        completed({ type: 'AgentMessage', id: 'a', content: [{ type: 'text', text: 'answer' }] }),
        line({
          type: 'token_usage_record',
          payload: {
            turn_id: 'provider-turn',
            response_id: 'response-2',
            usage: { input_tokens: 100, output_tokens: 5 },
            turn_token_usage: { input_tokens: 1000 },
            thread_token_usage: { input_tokens: 10000 },
          },
        }),
      ].join('\n'),
    );
    expect(parsed.items.map((item) => item.kind)).toEqual([
      'user_message',
      'tool_call',
      'tool_call',
      'agent_message',
      'other',
    ]);
    expect(parsed.items[0].semantic).toMatchObject({ type: 'message_envelope', messageId: '7' });
    expect(parsed.items[1].tool).toMatchObject({ status: 'failure' });
    expect(parsed.items[4].semantic).toMatchObject({
      type: 'token_usage',
      requestId: 'response-2',
      lastUsage: { input_tokens: 100 },
      turnUsage: { input_tokens: 1000 },
      totalUsage: { input_tokens: 10000 },
    });
  });

  it('scopes repeated call IDs to source and provider turn, including old turn_context IDs', () => {
    const content = [
      line({ type: 'turn_context', payload: { id: 'a' } }),
      completed({ type: 'McpToolCall', id: 'same', tool: 'read', status: 'completed' }, 'a'),
      completed({ type: 'McpToolCall', id: 'same', tool: 'write', status: 'completed' }, 'b'),
    ].join('\n');
    const calls = parseRolloutJsonl(content, 'first').items.filter((item) => item.tool);
    expect(calls).toHaveLength(2);
    expect(new Set(calls.map((item) => item.id)).size).toBe(2);
    expect(calls[0].id).not.toBe(parseRolloutJsonl(content, 'second').items.find((item) => item.tool)?.id);
  });
});

const USER_MSG = line({
  timestamp: '2026-06-02T13:22:41.000Z',
  type: 'event_msg',
  payload: { type: 'user_message', message: '帮我看看 feed 抓取为什么停了' },
});
const AGENT_MSG = line({
  timestamp: '2026-06-02T13:23:05.000Z',
  type: 'event_msg',
  payload: { type: 'agent_message', message: '查到了：fetcher 在 06:00 后没有新批次。' },
});
const FN_CALL = line({
  timestamp: '2026-06-02T13:22:50.000Z',
  type: 'response_item',
  payload: {
    type: 'function_call',
    name: 'exec_command',
    arguments: '{"cmd":"rg --files /workspace"}',
    call_id: 'call_1',
  },
});
const FN_OUT = line({
  timestamp: '2026-06-02T13:22:51.000Z',
  type: 'response_item',
  payload: { type: 'function_call_output', call_id: 'call_1', output: 'exit 0\n/workspace/a.ts' },
});
const CUSTOM_CALL = line({
  timestamp: '2026-06-02T13:22:55.000Z',
  type: 'response_item',
  payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch', call_id: 'call_2' },
});
const CUSTOM_OUT = line({
  timestamp: '2026-06-02T13:22:56.000Z',
  type: 'response_item',
  payload: { type: 'custom_tool_call_output', call_id: 'call_2', output: '{"output":"Success"}' },
});
const DANGLING_CALL = line({
  timestamp: '2026-06-02T13:22:58.000Z',
  type: 'response_item',
  payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"sleep 99"}', call_id: 'call_3' },
});
const ENCRYPTED_REASONING = line({
  timestamp: '2026-06-02T13:22:45.000Z',
  type: 'response_item',
  payload: { type: 'reasoning', summary: [], content: null, encrypted_content: 'gAAAA...' },
});
const PROMPT_TEMPLATE_MSG = line({
  timestamp: '2026-06-02T13:22:40.000Z',
  type: 'response_item',
  payload: {
    type: 'message',
    role: 'developer',
    content: [{ type: 'input_text', text: '<permissions instructions>...' }],
  },
});
const UNKNOWN_LINE = line({
  timestamp: '2026-06-02T13:22:59.000Z',
  type: 'event_msg',
  payload: { type: 'totally_new_thing', data: 42 },
});

const COMMON_EVENTS = [
  {
    timestamp: '2026-07-16T09:18:29.158Z',
    type: 'event_msg',
    payload: {
      type: 'mcp_tool_call_end',
      call_id: 'exec-1',
      invocation: { server: 'nowledge-mem', tool: 'mem_fs', arguments: { command: 'cat /memories/example' } },
      duration: { secs: 0, nanos: 26_537_083 },
      result: { Ok: { content: [{ type: 'text', text: 'found' }] } },
    },
  },
  {
    timestamp: '2026-07-16T09:18:30.000Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: {
          input_tokens: 87_019,
          cached_input_tokens: 85_760,
          output_tokens: 490,
          reasoning_output_tokens: 255,
          total_tokens: 87_509,
        },
        total_token_usage: { input_tokens: 142_601, output_tokens: 777, total_tokens: 143_378 },
        model_context_window: 258_400,
      },
      rate_limits: { primary: { used_percent: 18, window_minutes: 10_080 } },
    },
  },
  {
    timestamp: '2026-07-16T09:19:00.000Z',
    type: 'event_msg',
    payload: {
      type: 'task_complete',
      turn_id: 'turn-1',
      last_agent_message: '完成',
      completed_at: 1_784_202_761,
      duration_ms: 101_595,
      time_to_first_token_ms: 98_765,
    },
  },
  {
    timestamp: '2026-07-16T09:19:01.000Z',
    type: 'event_msg',
    payload: {
      type: 'thread_settings_applied',
      thread_settings: {
        model: 'gpt-5.6-terra',
        model_provider_id: 'openai',
        approval_policy: 'never',
        approvals_reviewer: 'user',
        permission_profile: { type: 'disabled' },
        cwd: '/workspace/agent',
        reasoning_effort: 'xhigh',
        personality: 'friendly',
        collaboration_mode: { mode: 'default', settings: { reasoning_effort: 'xhigh' } },
      },
    },
  },
  {
    timestamp: '2026-07-16T09:19:02.000Z',
    type: 'event_msg',
    payload: { type: 'context_compacted' },
  },
  {
    timestamp: '2026-07-16T09:19:03.000Z',
    type: 'event_msg',
    payload: {
      type: 'patch_apply_end',
      call_id: 'patch-1',
      turn_id: 'turn-1',
      stdout: 'Success',
      stderr: '',
      success: true,
      status: 'completed',
      changes: { '/workspace/a.ts': { type: 'update', unified_diff: '@@' } },
    },
  },
  {
    timestamp: '2026-07-16T09:19:04.000Z',
    type: 'event_msg',
    payload: {
      type: 'web_search_end',
      call_id: 'ws-1',
      query: 'NanoClaw',
      action: { type: 'search', query: 'NanoClaw' },
    },
  },
].map(line);

const COMMON_TOP_LEVEL_RECORDS = [
  {
    timestamp: '2026-07-16T12:07:05.105Z',
    type: 'session_meta',
    payload: {
      session_id: 'session-1',
      id: 'session-1',
      timestamp: '2026-07-16T12:07:04.950Z',
      cwd: '/workspace/agent',
      originator: 'nanoclaw',
      cli_version: '0.144.1',
      source: 'vscode',
      model_provider: 'openai',
      base_instructions: { text: 'Agent rules' },
      history_mode: 'legacy',
      context_window: { window_id: 'window-1' },
    },
  },
  {
    timestamp: '2026-07-16T12:07:14.628Z',
    type: 'world_state',
    payload: {
      full: true,
      state: { apps_instructions: true, environments: { current_date: '2026-07-16' } },
    },
  },
  {
    timestamp: '2026-07-16T12:08:00.000Z',
    type: 'compacted',
    payload: {
      message: '',
      replacement_history: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Earlier request' }] },
        { type: 'compaction', encrypted_content: 'encrypted' },
      ],
      window_id: 1,
    },
  },
].map(line);

describe('parseRolloutJsonl', () => {
  it('maps event_msg user/agent messages to message items', () => {
    const { items } = parseRolloutJsonl([USER_MSG, AGENT_MSG].join('\n'));
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: 'user_message',
      timestamp: '2026-06-02T13:22:41.000Z',
      text: '帮我看看 feed 抓取为什么停了',
    });
    expect(items[1]).toMatchObject({ kind: 'agent_message', text: '查到了：fetcher 在 06:00 后没有新批次。' });
  });

  it('pairs function_call with its output by call_id into one tool_call item', () => {
    const { items } = parseRolloutJsonl([FN_CALL, FN_OUT].join('\n'));
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe('tool_call');
    expect(items[0].tool).toEqual({
      name: 'exec_command',
      callId: 'call_1',
      arguments: '{"cmd":"rg --files /workspace"}',
      argumentsValue: { cmd: 'rg --files /workspace' },
      output: 'exit 0\n/workspace/a.ts',
    });
  });

  it('pairs custom_tool_call (input field) with custom_tool_call_output', () => {
    const { items } = parseRolloutJsonl([CUSTOM_CALL, CUSTOM_OUT].join('\n'));
    expect(items).toHaveLength(1);
    expect(items[0].tool).toMatchObject({ name: 'apply_patch', callId: 'call_2', arguments: '*** Begin Patch' });
    expect(items[0].tool?.output).toContain('Success');
  });

  it('keeps a dangling call (no output yet) with output null', () => {
    const { items } = parseRolloutJsonl(DANGLING_CALL);
    expect(items).toHaveLength(1);
    expect(items[0].tool).toMatchObject({ callId: 'call_3', output: null });
  });

  it('skips encrypted reasoning while keeping the omission visible as a count', () => {
    const { items, skipped } = parseRolloutJsonl([ENCRYPTED_REASONING, USER_MSG].join('\n'));
    expect(skipped.encryptedReasoning).toBe(1);
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe('user_message');
  });

  it('routes prompt-template response_item.message rows to other, not conversation', () => {
    const { items } = parseRolloutJsonl(PROMPT_TEMPLATE_MSG);
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe('other');
    expect(items[0].raw).toContain('permissions instructions');
    expect(items[0].semantic).toEqual({
      type: 'prompt_context',
      role: 'developer',
      sections: [
        expect.objectContaining({
          kind: 'permissions',
          title: '运行权限',
          titleMessage: { key: 'sessions.reader.prompt.permissions', params: {} },
        }),
      ],
    });
  });

  it('extracts every <message> envelope in a batched turn, not just the first', () => {
    const BATCHED_MSG = line({
      timestamp: '2026-07-16T09:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text:
              '<context timezone="Asia/Singapore" />\n' +
              '<message id="1" from="unknown:telegram:telegram:-1" sender="Alice" time="Jul 16, 2026, 5:00 PM">first</message>\n' +
              '<message id="2" from="unknown:telegram:telegram:-1" sender="Bob" time="Jul 16, 2026, 5:01 PM">second</message>\n' +
              '<message id="3" from="unknown:telegram:telegram:-1" sender="Alice" time="Jul 16, 2026, 5:02 PM">third</message>',
          },
        ],
      },
    });
    const { items } = parseRolloutJsonl(BATCHED_MSG);
    expect(items).toHaveLength(3);
    expect(items.map((item) => item.kind)).toEqual(['user_message', 'user_message', 'user_message']);
    expect(items.map((item) => item.text)).toEqual(['first', 'second', 'third']);
    expect(items.map((item) => (item.semantic?.type === 'message_envelope' ? item.semantic.messageId : null))).toEqual([
      '1',
      '2',
      '3',
    ]);
    expect(items.map((item) => (item.semantic?.type === 'message_envelope' ? item.semantic.sender : null))).toEqual([
      'Alice',
      'Bob',
      'Alice',
    ]);
  });

  it('does not double a user turn that Codex records on both response_item.message and event_msg.user_message', () => {
    const ENVELOPE_MSG = line({
      timestamp: '2026-07-16T09:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '<context timezone="Asia/Singapore" />\n<message id="64" from="unknown:telegram:telegram:-1" sender="Alice" time="Jul 16, 2026, 5:00 PM">不要發送 txt，分段發送。</message>',
          },
        ],
      },
    });
    const DUPLICATE_EVENT_MSG = line({
      timestamp: '2026-07-16T09:00:00.100Z',
      type: 'event_msg',
      payload: {
        type: 'user_message',
        message:
          '<context timezone="Asia/Singapore" />\n<message id="64" from="unknown:telegram:telegram:-1" sender="Alice" time="Jul 16, 2026, 5:00 PM">不要發送 txt，分段發送。</message>',
      },
    });

    const { items } = parseRolloutJsonl([ENVELOPE_MSG, DUPLICATE_EVENT_MSG].join('\n'));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'user_message', text: '不要發送 txt，分段發送。' });

    const { items: withUnrelated } = parseRolloutJsonl([ENVELOPE_MSG, DUPLICATE_EVENT_MSG, USER_MSG].join('\n'));
    expect(withUnrelated).toHaveLength(2);
    expect(withUnrelated[1]).toMatchObject({ kind: 'user_message', text: '帮我看看 feed 抓取为什么停了' });
  });

  it('recognizes assistant output_text and collapses the adjacent provider copies to one primary message', () => {
    const EVENT_COPY = line({
      timestamp: '2026-07-16T09:00:00.000Z',
      type: 'event_msg',
      payload: { type: 'agent_message', message: '路线已经整理好了。' },
    });
    const RESPONSE_COPY = line({
      timestamp: '2026-07-16T09:00:00.010Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: '路线已经整理好了。' }],
      },
    });
    const COMPLETE_COPY = line({
      timestamp: '2026-07-16T09:00:00.020Z',
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        turn_id: 'turn-route',
        last_agent_message: '路线已经整理好了。',
      },
    });

    const { items } = parseRolloutJsonl([EVENT_COPY, RESPONSE_COPY, COMPLETE_COPY].join('\n'));
    expect(items.filter((item) => item.kind === 'agent_message')).toEqual([
      expect.objectContaining({ text: '路线已经整理好了。' }),
    ]);
    expect(items).toHaveLength(2);
    expect(items[1].semantic).toMatchObject({
      type: 'turn_completed',
      lastAgentMessage: null,
      data: { last_agent_message: '路线已经整理好了。' },
    });
    expect(items[1].raw).toContain('last_agent_message');
  });

  it('never drops unknown line types: they become other items with raw JSON', () => {
    const { items } = parseRolloutJsonl(UNKNOWN_LINE);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'other', timestamp: '2026-06-02T13:22:59.000Z' });
    expect(items[0].raw).toContain('totally_new_thing');
    expect(items[0].semantic).toMatchObject({ type: 'unknown', recordType: 'event_msg.totally_new_thing' });
  });

  it('maps every stable operational event instead of routing common records to unknown', () => {
    const { items } = parseRolloutJsonl(COMMON_EVENTS.join('\n'));
    expect(items.map((item) => item.semantic?.type)).toEqual([
      'mcp_tool_completed',
      'token_usage',
      'turn_completed',
      'thread_settings',
      'context_compacted',
      'patch_applied',
      'web_search_completed',
    ]);
    expect(items[0].semantic).toMatchObject({
      type: 'mcp_tool_completed',
      callId: 'exec-1',
      server: 'nowledge-mem',
      tool: 'mem_fs',
      arguments: { command: 'cat /memories/example' },
      durationMs: 26.537083,
      status: 'success',
    });
    expect(items[1].semantic).toMatchObject({
      type: 'token_usage',
      modelContextWindow: 258_400,
      lastUsage: { input_tokens: 87_019, cached_input_tokens: 85_760, output_tokens: 490 },
    });
    expect(items[2].semantic).toMatchObject({
      type: 'turn_completed',
      turnId: 'turn-1',
      durationMs: 101_595,
      timeToFirstTokenMs: 98_765,
    });
    expect(items[3].semantic).toMatchObject({
      type: 'thread_settings',
      model: 'gpt-5.6-terra',
      modelProvider: 'openai',
      collaborationMode: 'default',
    });
    expect(items[5].semantic).toMatchObject({ type: 'patch_applied', success: true, status: 'completed' });
    expect(items[6].semantic).toMatchObject({ type: 'web_search_completed', query: 'NanoClaw' });
  });

  it('maps stable top-level rollout records instead of routing metadata and snapshots to unknown', () => {
    const { items } = parseRolloutJsonl(COMMON_TOP_LEVEL_RECORDS.join('\n'));
    expect(items.map((item) => item.semantic?.type)).toEqual([
      'session_metadata',
      'world_state',
      'compaction_snapshot',
    ]);
    expect(items[0].semantic).toMatchObject({
      type: 'session_metadata',
      sessionId: 'session-1',
      cliVersion: '0.144.1',
      modelProvider: 'openai',
      contextWindow: { window_id: 'window-1' },
    });
    expect(items[1].semantic).toMatchObject({ type: 'world_state', full: true });
    expect(items[2].semantic).toMatchObject({
      type: 'compaction_snapshot',
      windowId: 1,
      hasEncryptedContent: true,
    });
  });

  it('uses only structured MCP result envelopes to determine completion status', () => {
    const base = {
      timestamp: '2026-07-16T09:18:29.158Z',
      type: 'event_msg',
      payload: {
        type: 'mcp_tool_call_end',
        invocation: { server: 'nanoclaw', tool: 'chronicle_query', arguments: {} },
        duration: { secs: 0, nanos: 1 },
      },
    };
    const { items } = parseRolloutJsonl(
      [
        { ...base, payload: { ...base.payload, result: { Ok: { content: [{ text: 'Error text' }] } } } },
        { ...base, payload: { ...base.payload, result: { Ok: { isError: true, content: [{ text: 'failed' }] } } } },
        { ...base, payload: { ...base.payload, result: { Err: { message: 'transport failed' } } } },
        { ...base, payload: { ...base.payload, result: { FutureEnvelope: { message: 'unknown' } } } },
      ]
        .map(line)
        .join('\n'),
    );
    expect(items.map((item) => item.semantic && 'status' in item.semantic && item.semantic.status)).toEqual([
      'success',
      'failure',
      'failure',
      'unknown',
    ]);
  });

  it('records malformed JSON lines as readErrors without aborting the file', () => {
    const { items, readErrors } = parseRolloutJsonl(['{not json', USER_MSG].join('\n'));
    expect(readErrors).toHaveLength(1);
    expect(readErrors[0].failure).toEqual({
      code: 'session_trace_read_failed',
      message: { key: 'productError.sessionTraceReadFailed', params: {} },
    });
    expect(readErrors[0].message).toBeTruthy();
    expect(items).toHaveLength(1);
  });
});

describe('synthetic operator transcript fixture', () => {
  const fixture = readFileSync(new URL('./__fixtures__/transcript-synthetic-operator.jsonl', import.meta.url), 'utf8');
  const parsed = parseRolloutJsonl(fixture, 'transcript-synthetic-operator.jsonl');

  it('normalizes task, prompt, environment, and turn records without dropping forensic source', () => {
    expect(parsed.readErrors).toEqual([]);
    expect(parsed.items).toHaveLength(6);

    expect(parsed.items[0]).toMatchObject({
      kind: 'other',
      semantic: {
        type: 'turn_started',
        turnId: '00000000-0000-4000-8000-000000000001',
        startedAt: 1767225600,
        modelContextWindow: 258400,
        collaborationMode: 'default',
      },
    });

    expect(parsed.items[1].semantic).toMatchObject({
      type: 'prompt_context',
      role: 'developer',
      sections: [
        { kind: 'permissions', title: '运行权限' },
        { kind: 'agent_instructions', title: 'Agent 指令' },
        { kind: 'apps', title: 'Apps 规则' },
        { kind: 'skills', title: 'Skills 规则' },
      ],
    });
    expect(parsed.items[1].raw).toContain('Composed at spawn');

    expect(parsed.items[2].semantic).toMatchObject({
      type: 'environment_context',
      cwd: '/workspace/agent',
      shell: 'bash',
      timezone: 'Etc/UTC',
      workspaceRoots: ['/workspace/agent'],
      permissionProfile: 'disabled',
      fileSystem: 'unrestricted',
    });

    expect(parsed.items[3].semantic).toMatchObject({
      type: 'turn_context',
      model: 'example-model',
      reasoningEffort: 'xhigh',
      collaborationMode: 'default',
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'danger-full-access' },
      realtimeActive: false,
      summaryMode: 'auto',
    });
  });

  it('recovers the user envelope as a message with typed identity and local-time context', () => {
    expect(parsed.items[4]).toMatchObject({
      kind: 'user_message',
      text: '请只回复：示例确认',
      semantic: {
        type: 'message_envelope',
        role: 'user',
        messageId: 'example-message-1',
        source: 'unknown:cli:local',
        sender: 'Example User',
        messageTime: 'Jan 1, 2026, 8:00 AM',
        timezone: 'Asia/Shanghai',
      },
    });
  });

  it('retains code-like exec input and recursively parses its structured output', () => {
    const tool = parsed.items[5].tool;
    expect(tool).toMatchObject({ name: 'exec', callId: 'call_exec_1' });
    expect(tool?.arguments).toContain('Promise.all');
    expect(tool?.argumentsValue).toBeUndefined();
    expect(tool?.outputValue).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'input_text',
          text: expect.objectContaining({ firstResult: expect.any(Object) }),
        }),
      ]),
    );
    const output = tool?.outputValue as Array<Record<string, unknown>>;
    const result = output[1].text as Record<string, { isError: boolean }>;
    expect(Object.values(result)).toHaveLength(3);
    expect(Object.values(result).every((entry) => entry.isError)).toBe(true);
  });
});

describe('readSessionTranscript', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('merges rollout files by rollout start time and stable filename, independent of mtime', () => {
    dir = mkdtempSync(join(tmpdir(), 'nanoclaw-transcript-'));
    const sessions = join(dir, 'codex', 'sessions', '2026', '06', '02');
    mkdirSync(sessions, { recursive: true });
    const early = join(sessions, 'rollout-2026-06-02T10-00-00-a.jsonl');
    const late = join(sessions, 'rollout-2026-06-02T11-00-00-b.jsonl');
    writeFileSync(early, [USER_MSG, FN_CALL, FN_OUT].join('\n'));
    writeFileSync(late, [AGENT_MSG].join('\n'));
    utimesSync(early, new Date('2026-08-01T00:00:00Z'), new Date('2026-08-01T00:00:00Z'));
    utimesSync(late, new Date('2026-07-01T00:00:00Z'), new Date('2026-07-01T00:00:00Z'));

    const full = readSessionTranscript(dir, { limit: 10 });
    expect(full.items.map((i) => i.kind)).toEqual(['user_message', 'tool_call', 'agent_message']);
    expect(full.hasMore).toBe(false);

    const tail = readSessionTranscript(dir, { limit: 2 });
    expect(tail.items.map((i) => i.kind)).toEqual(['tool_call', 'agent_message']);
    expect(tail.hasMore).toBe(true);
    expect(tail.nextCursor).toEqual(expect.any(String));
  });

  it('includes rotated rollouts and pages backward without duplicates or omissions', () => {
    dir = mkdtempSync(join(tmpdir(), 'nanoclaw-transcript-'));
    const sessions = join(dir, 'codex', 'sessions', '2026', '06', '02');
    mkdirSync(sessions, { recursive: true });
    const messages = Array.from({ length: 7 }, (_, index) =>
      line({
        timestamp: `2026-06-02T10:00:0${index}.000Z`,
        type: 'event_msg',
        payload: { type: 'user_message', message: `message-${index}` },
      }),
    );
    writeFileSync(
      join(sessions, 'rollout-2026-06-02T10-00-00-a.jsonl.rotated-1780000000000'),
      messages.slice(0, 4).join('\n'),
    );
    writeFileSync(join(sessions, 'rollout-2026-06-02T11-00-00-b.jsonl'), messages.slice(4).join('\n'));

    const pages: string[][] = [];
    let cursor: string | undefined;
    do {
      const page = readSessionTranscript(dir, { limit: 2, cursor });
      pages.push(page.items.map((item) => item.text ?? ''));
      cursor = page.nextCursor ?? undefined;
      expect(page.hasMore).toBe(cursor !== undefined);
    } while (cursor);

    expect(pages).toEqual([
      ['message-5', 'message-6'],
      ['message-3', 'message-4'],
      ['message-1', 'message-2'],
      ['message-0'],
    ]);
    const recovered = [...pages].reverse().flat();
    expect(recovered).toEqual(Array.from({ length: 7 }, (_, index) => `message-${index}`));
    expect(new Set(recovered).size).toBe(7);
  });

  it('keeps an in-flight cursor valid when its active rollout is rotated', () => {
    dir = mkdtempSync(join(tmpdir(), 'nanoclaw-transcript-'));
    const sessions = join(dir, 'codex', 'sessions', '2026', '06', '02');
    mkdirSync(sessions, { recursive: true });
    const active = join(sessions, 'rollout-2026-06-02T10-00-00-a.jsonl');
    writeFileSync(
      active,
      [
        line({ timestamp: '2026-06-02T10:00:00Z', type: 'event_msg', payload: { type: 'user_message', message: 'a' } }),
        line({ timestamp: '2026-06-02T10:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: 'b' } }),
        line({ timestamp: '2026-06-02T10:00:02Z', type: 'event_msg', payload: { type: 'user_message', message: 'c' } }),
      ].join('\n'),
    );

    const newest = readSessionTranscript(dir, { limit: 2 });
    expect(newest.items.map((item) => item.text)).toEqual(['b', 'c']);
    renameSync(active, `${active}.rotated-1780000000000`);
    const older = readSessionTranscript(dir, { limit: 2, cursor: newest.nextCursor ?? undefined });
    expect(older.items.map((item) => item.text)).toEqual(['a']);
    expect(older.nextCursor).toBeNull();
  });

  it('reaches records at the early end of a rollout larger than one bounded read window', () => {
    dir = mkdtempSync(join(tmpdir(), 'nanoclaw-transcript-'));
    const sessions = join(dir, 'codex', 'sessions', '2026', '06', '02');
    mkdirSync(sessions, { recursive: true });
    const padding = 'x'.repeat(8 * 1024);
    const lines = [
      line({
        timestamp: '2026-06-02T10:00:00.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'early-message' },
      }),
      ...Array.from({ length: 530 }, (_, index) =>
        line({
          timestamp: `2026-06-02T10:01:${String(index % 60).padStart(2, '0')}.000Z`,
          type: 'future_padding',
          payload: { type: 'padding', index, padding },
        }),
      ),
      line({
        timestamp: '2026-06-02T11:00:00.000Z',
        type: 'event_msg',
        payload: { type: 'agent_message', message: 'latest-message' },
      }),
    ];
    writeFileSync(join(sessions, 'rollout-2026-06-02T10-00-00-large.jsonl.rotated-1'), lines.join('\n'));

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pageNo = 0; pageNo < 10; pageNo++) {
      const page = readSessionTranscript(dir, { limit: 1000, cursor });
      seen.push(...page.items.flatMap((item) => (item.text ? [item.text] : [])));
      cursor = page.nextCursor ?? undefined;
      if (!cursor) break;
    }
    expect(seen).toContain('latest-message');
    expect(seen).toContain('early-message');
  });

  it('returns empty for a session without codex rollout files (claude provider)', () => {
    dir = mkdtempSync(join(tmpdir(), 'nanoclaw-transcript-'));
    const res = readSessionTranscript(dir, { limit: 10 });
    expect(res.items).toEqual([]);
    expect(res.files).toEqual([]);
    expect(res.readErrors).toEqual([]);
  });
});
