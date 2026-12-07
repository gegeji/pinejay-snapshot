import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { webI18n } from '../../i18n';

import { ConversationView } from './ConversationView';
import type { DrawerInboundMsg } from '../../hooks/useSessionDetail';

async function openRecords(root: ParentNode): Promise<void> {
  const records = root.querySelector('[data-process-records]');
  if (records) await userEvent.click(records);
}

afterEach(async () => {
  await webI18n.changeLanguage('zh-CN');
});

const inbound = [
  {
    id: 'i1',
    turn_id: 'host-turn-1',
    seq: 7,
    kind: 'chat-sdk',
    timestamp: '2026-07-03T01:00:00Z',
    status: '',
    content: JSON.stringify({ text: 'hello from user', sender: { display_name: 'Wen' } }),
  },
];
const outboundChat = {
  id: 'o1',
  in_reply_to: 'i1',
  kind: 'chat',
  timestamp: '2026-07-03T01:00:05Z',
  content: JSON.stringify({ text: 'hi from agent' }),
};
const outboundOp = {
  id: 'o2',
  in_reply_to: null,
  kind: 'chronicle_command',
  timestamp: '2026-07-03T01:00:06Z',
  content: JSON.stringify({ op: 'record-usage', argv: ['{"tokens_in":10}'], actor: 'agent-runner' }),
};

const outboundWidget = {
  id: 'o3',
  in_reply_to: null,
  kind: 'widget_attachment',
  timestamp: '2026-07-03T01:00:06Z',
  content: JSON.stringify({ widget_id: 'widget_route_7', title: '济州偶来 7 号线' }),
};

const transcript = {
  session: { id: 'session-1', agentGroupId: 'admin_agent' },
  items: [
    {
      id: 'trace-user',
      kind: 'user_message' as const,
      timestamp: '2026-07-03T01:00:00Z',
      text: 'hello from user',
      semantic: {
        type: 'message_envelope' as const,
        role: 'user',
        messageId: '7',
        source: 'telegram:dm',
        sender: 'Wen',
        messageTime: '2026-07-03T01:00:00Z',
        timezone: 'Asia/Shanghai',
      },
    },
    {
      id: 'trace-tool',
      kind: 'tool_call' as const,
      timestamp: '2026-07-03T01:00:02Z',
      tool: {
        name: 'exec_command',
        callId: 'call-1',
        arguments: '{"cmd":"ls"}',
        argumentsValue: { cmd: 'ls' },
        output: 'file.ts',
        outputValue: { output: 'file.ts', exit_code: 0 },
      },
    },
    {
      id: 'trace-agent',
      kind: 'agent_message' as const,
      timestamp: '2026-07-03T01:00:05Z',
      text: 'hi from agent',
    },
  ],
  skipped: { encryptedReasoning: 0 },
  files: ['rollout.jsonl'],
  hasMore: false,
  nextCursor: null,
  readErrors: [],
};

describe('ConversationView scheduled task turns', () => {
  const promptLines = Array.from({ length: 8 }, (_, index) => `Synthetic step ${index + 1}.`);
  const taskRow = (overrides: Partial<DrawerInboundMsg> = {}): DrawerInboundMsg => ({
    id: 'task-1',
    seq: 20,
    kind: 'task',
    timestamp: '2026-07-03T02:00:00Z',
    status: 'completed',
    content: JSON.stringify({ prompt: promptLines.join('\n'), suppress_result_text: true }),
    channel_type: null,
    series_id: 'synthetic-compiler-2h',
    recurrence: '0 */2 * * *',
    taskOutcome: { status: 'completed', empty: false, durationMs: 41_000, filesChanged: 2, messagesSent: 0 },
    ...overrides,
  });
  const taskTrace = {
    ...transcript,
    items: [
      {
        id: 'task-envelope',
        kind: 'user_message' as const,
        timestamp: '2026-07-03T02:00:01Z',
        text: promptLines.join('\n'),
        semantic: {
          type: 'message_envelope' as const,
          role: 'user',
          messageId: 'task-1',
          source: 'task',
          sender: null,
          messageTime: '2026-07-03T02:00:00Z',
          timezone: 'Asia/Shanghai',
        },
      },
      {
        id: 'task-agent',
        kind: 'agent_message' as const,
        timestamp: '2026-07-03T02:00:40Z',
        text: 'Synthetic queue was empty; run record written.',
      },
    ],
  };

  it('shows the trigger, the schedule and the unsent summary of a silent run', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <ConversationView
        sessionId="sess-test"
        inbound={[taskRow()]}
        outbound={[]}
        processing={[]}
        transcript={taskTrace}
      />,
    );
    const trigger = container.querySelector('[data-message-role="task"]')!;
    expect(trigger).toHaveTextContent('定时任务，每 2 小时运行一次，结果不外发');
    expect(trigger).toHaveTextContent('synthetic-compiler-2h');
    expect(container.querySelector('[data-message-role="user"]')).toBeNull();
    expect(container.querySelector('[data-task-prompt]')).toBeNull();

    await user.click(within(trigger as HTMLElement).getByRole('button', { name: '查看提示词' }));
    const prompt = container.querySelector('[data-task-prompt]')!;
    expect(prompt).toHaveTextContent('提示词');
    expect(prompt).toHaveTextContent('Synthetic step 6.');
    expect(prompt).not.toHaveTextContent('Synthetic step 7.');
    await user.click(within(prompt as HTMLElement).getByRole('button', { name: '显示全部 8 行' }));
    expect(prompt).toHaveTextContent('Synthetic step 8.');

    const agent = container.querySelector('[data-message-role="agent"]')!;
    expect(agent).toHaveTextContent('Synthetic queue was empty; run record written.');
    expect(agent).toHaveTextContent('已完成');
    expect(agent.querySelector('[data-panel-only]')).toBeNull();
    expect(agent.querySelector('[data-technical-chip="task-outcome"]')).toHaveTextContent('改动文件 2 个');
    expect(agent).not.toHaveTextContent('这一轮尚无最终回复。');
  });

  it('marks failed, empty and unrecorded runs', () => {
    const rows = [
      taskRow({
        id: 'failed',
        timestamp: '2026-07-03T02:00:00Z',
        taskOutcome: { status: 'failed', empty: true, durationMs: 1, filesChanged: 0, messagesSent: 0 },
      }),
      taskRow({
        id: 'empty',
        timestamp: '2026-07-03T04:00:00Z',
        taskOutcome: { status: 'completed', empty: true, durationMs: 1, filesChanged: 0, messagesSent: 0 },
      }),
      taskRow({ id: 'unrecorded', timestamp: '2026-07-03T06:00:00Z', taskOutcome: null }),
    ];
    const { container } = render(
      <ConversationView sessionId="sess-test" inbound={rows} outbound={[]} processing={[]} />,
    );
    const chips = [...container.querySelectorAll('[data-message-role="agent"]')].map((agent) => agent.textContent);
    expect(chips[0]).toContain('失败');
    expect(chips[1]).toContain('没有产出');
    expect(chips[2]).toContain('结果未记录');
  });

  it('shows the delivered reply of a routed run without the panel-only mark', () => {
    const reply = {
      id: 'task-reply',
      in_reply_to: 'task-1',
      kind: 'chat',
      timestamp: '2026-07-03T02:00:50Z',
      content: JSON.stringify({ text: 'Morning note sent.' }),
    };
    const { container } = render(
      <ConversationView
        sessionId="sess-test"
        inbound={[taskRow({ channel_type: 'telegram', recurrence: '30 7 * * *' })]}
        outbound={[reply]}
        processing={[]}
        transcript={taskTrace}
      />,
    );
    expect(container.querySelector('[data-message-role="task"]')).toHaveTextContent('定时任务，每天 07:30 运行');
    const agent = container.querySelector('[data-message-role="agent"]')!;
    expect(agent).toHaveTextContent('Morning note sent.');
    expect(agent).not.toHaveTextContent('Synthetic queue was empty');
    expect(agent.querySelector('[data-panel-only]')).toBeNull();
  });
});

describe('ConversationView', () => {
  it('sums unique Host ledger rows, preserves mixed models, and uses only the last request for context', () => {
    const first = {
      usageUuid: 'u1',
      turnId: 'host-turn-1',
      createdAt: '',
      kind: 'chat',
      provider: 'codex',
      modelId: 'gpt-6',
      tokensIn: 100000,
      tokensOut: 1000,
      cacheReadTokens: 80000,
      cacheWriteTokens: 0,
      costUsd: 1,
      costEstimated: true,
      breakdown: [],
    };
    const second = {
      ...first,
      usageUuid: 'u2',
      modelId: 'gpt-5.5',
      tokensIn: 20000,
      tokensOut: 100,
      cacheReadTokens: 15000,
      costUsd: 0.5,
    };
    const { container } = render(
      <ConversationView
        sessionId="sess-test"
        inbound={inbound}
        outbound={[]}
        processing={[]}
        usage={{
          turns: [first, second, first],
          hasMore: false,
          nextCursor: null,
          total: { tokensIn: 120000, tokensOut: 1100, costUsd: 1.5, costEstimated: true, turnCount: 2 },
          readError: null,
        }}
        transcript={{
          ...transcript,
          items: [
            transcript.items[0],
            {
              kind: 'other',
              timestamp: null,
              semantic: {
                type: 'token_usage',
                lastUsage: { input_tokens: 10000 },
                totalUsage: null,
                modelContextWindow: 200000,
                rateLimits: null,
                data: {},
              },
            },
            {
              kind: 'other',
              timestamp: null,
              semantic: {
                type: 'token_usage',
                requestId: 'last',
                lastUsage: { input_tokens: 20000, output_tokens: 50 },
                turnUsage: { input_tokens: 999999 },
                totalUsage: null,
                modelContextWindow: null,
                rateLimits: null,
                data: {},
              },
            },
          ],
        }}
      />,
    );
    const tokens = container.querySelector('[data-technical-chip="tokens"]');
    expect(tokens).toHaveTextContent('新输入 25k');
    expect(tokens).toHaveTextContent('缓存读取 95k');
    expect(tokens).toHaveTextContent('输出 1.1k');
    expect(tokens).not.toHaveTextContent('120k');
    expect(tokens).not.toHaveTextContent('缓存写入');
    expect(tokens?.textContent).not.toMatch(/[↑↓·]/);
    expect(container.querySelector('[data-technical-chip="model"]')).toHaveTextContent('gpt-6 + gpt-5.5');
    expect(container.querySelector('[data-technical-chip="context-or-duration"]')).toBeNull();
    expect(container.querySelector('[data-technical-chip="cost"]')).toHaveTextContent('约 $1.50');
  });

  it('reads Claude Host tools and ledger totals independently of old Codex pagination', async () => {
    const tools = Array.from({ length: 6 }, (_, index) => ({
      id: `host-call-${index}`,
      name: index < 4 ? 'chronicle_query' : 'chronicle_write',
      startedAt: '2026-10-13T14:26:28Z',
      input: { op: 'lookup' },
      output: null,
      status: 'unknown' as const,
    }));
    const usage = {
      turns: [
        {
          usageUuid: 'u1',
          turnId: 'host-turn-1',
          createdAt: '',
          kind: 'chat',
          provider: 'claude',
          modelId: 'claude-opus-5-5',
          tokensIn: 2142670,
          tokensOut: 6949,
          cacheReadTokens: 2_000_000,
          cacheWriteTokens: 100_000,
          costUsd: 2.9300458,
          costEstimated: true,
          breakdown: [],
        },
      ],
      hasMore: false,
      nextCursor: null,
      total: { tokensIn: 2142670, tokensOut: 6949, costUsd: 2.9300458, costEstimated: true, turnCount: 1 },
      readError: null,
    };
    const { container } = render(
      <ConversationView
        sessionId="sess-test"
        inbound={[{ ...inbound[0], turnEvidence: { turnId: 'host-turn-1', messageId: 'i1', modelId: null, tools } }]}
        outbound={[outboundChat, outboundOp]}
        processing={[]}
        usage={usage}
        transcript={{
          ...transcript,
          hasMore: true,
          nextCursor: 'old-codex',
          skipped: { encryptedReasoning: 120 },
          items: transcript.items.map((item) => ({
            ...item,
            source: 'old',
            providerTurnId: 'unmatched',
            semantic: item.semantic ? { ...item.semantic, messageId: 'not-loaded' } : undefined,
          })),
        }}
      />,
    );
    const summary = container.querySelector('[data-turn-technical-summary]')!;
    expect(summary).toHaveTextContent('claude-opus-5-5');
    expect(summary).toHaveTextContent('新输入 42.7k');
    expect(summary).toHaveTextContent('缓存读取 2M');
    expect(summary).toHaveTextContent('缓存写入 100k');
    expect(summary).toHaveTextContent('输出 6.9k');
    expect(summary).not.toHaveTextContent('2.1M');
    expect(summary).toHaveTextContent('约 $2.93');
    expect(summary).toHaveTextContent('工具 6 次，6 次结果未知');
    await userEvent.click(summary.querySelector('[data-process-toggle]')!);
    const drawer = document.querySelector('[data-turn-drawer]')!;
    expect(drawer.querySelectorAll('[data-trace-row="step"]')).toHaveLength(6);
    const processLine = drawer.querySelector('[data-process-summary]');
    expect(processLine).toHaveTextContent('工具 6 次，6 次结果未知');
    expect(processLine).toHaveTextContent('费用约 $2.93');
    expect(processLine).not.toHaveTextContent('费用 $');
    for (const row of drawer.querySelectorAll('[data-trace-row="step"]')) {
      expect(row).not.toHaveTextContent('等待结果');
    }
    expect(container).not.toHaveTextContent('120 段加密');
    expect(summary).not.toHaveTextContent('进行中');
  });

  it('does not equate provider turn IDs with Host accounting IDs or invent zero tools', () => {
    const { container } = render(
      <ConversationView
        sessionId="sess-test"
        inbound={[{ ...inbound[0], turn_id: null }]}
        outbound={[]}
        processing={[]}
        transcript={{ ...transcript, items: [] }}
        usage={{
          turns: [
            {
              usageUuid: 'u',
              turnId: 'provider-turn',
              createdAt: '',
              kind: 'chat',
              provider: 'codex',
              modelId: 'wrong-model',
              tokensIn: 999,
              tokensOut: 999,
              costUsd: 99,
              costEstimated: true,
              breakdown: [],
            },
          ],
          hasMore: false,
          nextCursor: null,
          total: { tokensIn: 999, tokensOut: 999, costUsd: 99, costEstimated: true, turnCount: 1 },
          readError: null,
        }}
      />,
    );
    expect(container.querySelector('[data-technical-chip="tokens"]')).toHaveTextContent('Token 未知');
    expect(container.querySelector('[data-technical-chip="tools"]')).toHaveTextContent('工具记录未知');
    expect(container).not.toHaveTextContent('wrong-model');
  });

  it('distinguishes explicitly recorded zero calls from unavailable records', () => {
    const { container } = render(
      <ConversationView
        sessionId="sess-test"
        inbound={[
          {
            ...inbound[0],
            turn_id: 'empty-host',
            turnEvidence: {
              turnId: 'empty-host',
              messageId: inbound[0].id,
              modelId: null,
              tools: [],
              toolCount: 0,
              toolsTruncated: false,
            },
          },
        ]}
        outbound={[]}
        processing={[]}
      />,
    );
    expect(container.querySelector('[data-technical-chip="tools"]')).toHaveTextContent('工具 0 次');
    expect(container.querySelector('[data-technical-chip="tools"]')).not.toHaveTextContent('未知');
  });

  it('shows the recorded trace duration when no provider rollout reports one', () => {
    const { container } = render(
      <ConversationView
        sessionId="sess-test"
        inbound={[
          {
            ...inbound[0],
            turnEvidence: {
              turnId: 'host-turn-1',
              messageId: inbound[0].id,
              modelId: 'claude-synthetic-1',
              latencyMs: 42_000,
              tools: [],
              toolCount: 0,
              toolsTruncated: false,
            },
          },
        ]}
        outbound={[]}
        processing={[]}
      />,
    );
    expect(container.querySelector('[data-technical-chip="model"]')).toHaveTextContent('claude-synthetic-1');
    expect(container.querySelector('[data-technical-chip="duration"]')).toHaveTextContent('用时 42 秒');
  });

  it('shows all ledger models belonging to a single usage UUID', () => {
    const { container } = render(
      <ConversationView
        sessionId="sess-test"
        inbound={inbound}
        outbound={[]}
        processing={[]}
        usage={{
          turns: [
            {
              usageUuid: 'multi-model-uuid',
              turnId: 'host-turn-1',
              createdAt: '',
              kind: 'chat',
              provider: 'claude',
              modelId: 'claude-opus-5-5',
              modelIds: ['claude-haiku-secondary', 'claude-opus-5-5'],
              tokensIn: 110,
              tokensOut: 11,
              costUsd: 1,
              costEstimated: false,
              breakdown: [],
            },
          ],
          hasMore: false,
          nextCursor: null,
          total: { tokensIn: 110, tokensOut: 11, costUsd: 1, costEstimated: false, turnCount: 1 },
          readError: null,
        }}
      />,
    );
    expect(container.querySelector('[data-technical-chip="model"]')).toHaveTextContent(
      'claude-haiku-secondary + claude-opus-5-5',
    );
    expect(container.querySelector('[data-technical-chip="cost"]')).toHaveTextContent('$1.00');
  });

  it('changes loaded reader copy without closing the trace, altering messages or loading another page', async () => {
    const loadEarlier = vi.fn();
    const { container } = render(
      <ConversationView
        sessionId="sess-test"
        inbound={inbound}
        outbound={[
          outboundChat,
          { ...outboundChat, id: 'voice-1', kind: 'voice', content: JSON.stringify({ title: '原始语音标题' }) },
        ]}
        processing={[]}
        transcript={transcript}
        history={{ totalTurns: 3, hasEarlier: true, loadingEarlier: false, error: null, onLoadEarlier: loadEarlier }}
      />,
    );
    const toggle = container.querySelector('[data-process-toggle]')!;
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('原始语音标题')).toBeInTheDocument();
    const replyOccurrences = screen.getAllByText('hi from agent').length;
    await act(() => webI18n.changeLanguage('en'));
    expect(toggle).toHaveTextContent('Turn details');
    expect(document.querySelector('[data-turn-drawer]')).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('原始语音标题')).toBeInTheDocument();
    expect(screen.getByText('hello from user')).toBeInTheDocument();
    expect(screen.getAllByText('hi from agent')).toHaveLength(replyOccurrences);
    expect(container.querySelector('[data-turn-id="i1"]')).toBeInTheDocument();
    expect(loadEarlier).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Load earlier turns' }));
    expect(loadEarlier).toHaveBeenCalledTimes(1);
  });

  it('counts a tool inside a Codex script once in both the reply and its process summary', async () => {
    const { container } = render(
      <ConversationView
        sessionId="sess-test"
        inbound={inbound}
        outbound={[outboundChat]}
        processing={[]}
        transcript={{
          ...transcript,
          items: [
            transcript.items[0],
            {
              kind: 'tool_call',
              timestamp: '2026-07-03T01:00:01Z',
              tool: {
                name: 'exec',
                callId: 'script',
                arguments: JSON.stringify({ code: 'await tools.exec_command({ cmd: "ls" })' }),
                output: 'Script completed',
              },
            },
            transcript.items[1],
            transcript.items[2],
          ],
        }}
      />,
    );
    expect(container.querySelector('[data-technical-chip="tools"]')).toHaveTextContent('工具 1 次');
    await userEvent.click(container.querySelector('[data-process-toggle]')!);
    const drawer = document.querySelector('[data-turn-drawer]')!;
    expect(drawer.querySelector('[data-process-summary]')).toHaveTextContent('1 步，调用工具 1 次');
    expect(drawer.querySelector('[data-trace-call-id="call-1"]')).toBeInTheDocument();
  });

  it('keeps the user envelope out of the turn trace and gives rows the same status as the summary', async () => {
    const { container } = render(
      <ConversationView
        sessionId="sess-test"
        inbound={inbound}
        outbound={[outboundChat]}
        processing={[]}
        transcript={{
          ...transcript,
          items: [
            transcript.items[0],
            transcript.items[1],
            {
              id: 'trace-busy',
              kind: 'tool_call' as const,
              timestamp: '2026-07-03T01:00:03Z',
              tool: {
                name: 'write_feed_score',
                callId: 'call-2',
                arguments: '{}',
                output: 'Error: SQLITE_BUSY: database is locked',
              },
            },
          ],
        }}
      />,
    );
    const toggle = container.querySelector('[data-process-toggle]')!;
    expect(container.querySelector('[data-technical-chip="tools"]')).toHaveTextContent('工具 2 次，1 次结果未知');
    await userEvent.click(toggle);
    const busyRow = document.querySelector('[data-turn-drawer] [data-trace-call-id="call-2"]');
    expect(busyRow).toHaveTextContent('write_feed_score');
    expect(busyRow).not.toHaveTextContent('外层进程执行失败');
    expect(document.querySelector('[data-process-summary]')).toHaveTextContent('调用工具 2 次');
    expect(document.querySelector('[data-turn-process]')).not.toHaveTextContent('用户消息');
  });

  it('orders explicit-zone inbound and legacy SQLite UTC outbound by the same instant scale', () => {
    const lateLegacyOutbound = {
      ...outboundChat,
      timestamp: '2026-07-16 14:55:07',
      content: JSON.stringify({ text: 'later reply' }),
    };
    const earlyInbound = {
      ...inbound[0],
      timestamp: '2026-07-16T12:02:35.000Z',
      content: JSON.stringify({ text: 'channel root', sender: { display_name: 'Wen' } }),
    };
    const { container } = render(
      <ConversationView
        sessionId="sess-test"
        inbound={[earlyInbound]}
        outbound={[lateLegacyOutbound]}
        processing={[]}
      />,
    );
    const turn = container.querySelector('[data-turn-id="i1"]');
    expect(turn).toHaveTextContent('channel root');
    expect(turn).toHaveTextContent('later reply');
    expect(turn!.textContent!.indexOf('channel root')).toBeLessThan(turn!.textContent!.indexOf('later reply'));
  });

  it('uses the Conversation DB as the visible ledger and does not repeat transcript messages', () => {
    const { container } = render(
      <ConversationView
        sessionId="sess-test"
        inbound={inbound}
        outbound={[outboundChat]}
        processing={[]}
        transcript={transcript}
      />,
    );
    expect(screen.getAllByText('hello from user')).toHaveLength(1);
    expect(screen.getAllByText('hi from agent')).toHaveLength(1);
    expect(screen.queryByText('Agent 轨迹')).toBeNull();
    expect(screen.queryByText('对话台账')).toBeNull();
    expect(container.querySelector('[data-message-role="user"] [data-bubble-text]')?.parentElement).toHaveClass(
      'rounded-md',
      'bg-hover',
    );
    expect(container.querySelector('[data-message-role="agent"] [data-bubble-text]')?.parentElement).toHaveClass(
      'rounded-md',
      'border',
    );
  });

  it('keeps internal bus rows out of the visible conversation and keeps user-visible attachments', () => {
    render(
      <ConversationView
        sessionId="sess-test"
        inbound={inbound}
        outbound={[outboundChat, outboundOp, outboundWidget]}
        processing={[]}
        transcript={transcript}
      />,
    );
    expect(screen.getByRole('link', { name: /济州偶来 7 号线/ })).toHaveAttribute('href', '/widgets/widget_route_7');
    expect(screen.queryByText(/用量记账/)).toBeNull();
    expect(screen.queryByText(/"op":"record-usage"/)).toBeNull();
  });

  it('renders files carried by a real chat reply without dropping the reply or inventing delivery state', () => {
    const replyWithFile = {
      ...outboundChat,
      content: JSON.stringify({ text: 'report attached', files: ['report.pdf'] }),
      delivery_status: 'delivered',
      delivered_at: '2026-07-03T01:00:06Z',
    };
    render(
      <ConversationView
        sessionId="sess-test"
        inbound={inbound}
        outbound={[replyWithFile]}
        processing={[]}
        transcript={transcript}
      />,
    );
    expect(screen.getByText('report attached')).toBeVisible();
    expect(screen.getByText('report.pdf')).toBeVisible();
    expect(screen.getByText('已投递')).toBeVisible();
    expect(screen.queryByText('投递状态未知')).toBeNull();
  });

  it('does not list usage ledger rows as records, bound or not', () => {
    const usageRow = (id: string, inReplyTo: string | null) => ({
      id,
      in_reply_to: inReplyTo,
      kind: 'usage_record',
      timestamp: '2026-07-03T01:00:09Z',
      content: '{"turn_id":"t-1","model_id":"synthetic-model","tokens_in":12}',
    });
    const { container } = render(
      <ConversationView
        sessionId="sess-test"
        inbound={inbound}
        outbound={[outboundChat, usageRow('u1', inbound[0].id), usageRow('u2', null)]}
        processing={[]}
        transcript={transcript}
      />,
    );
    expect(screen.queryByText(/没归到某一轮的记录/)).toBeNull();
    expect(container).not.toHaveTextContent('synthetic-model');
  });

  it('lists unknown outbound structures as unbound records instead of the main ledger', async () => {
    const unknownObject = {
      id: 'o3',
      in_reply_to: null,
      kind: 'chat',
      timestamp: '2026-07-03T01:00:07Z',
      content: '{"status":"queued","payload":{"count":2}}',
    };
    const unknownArray = {
      ...unknownObject,
      id: 'o4',
      timestamp: '2026-07-03T01:00:08Z',
      content: '[{"name":"first"},{"name":"second"}]',
    };
    const { container } = render(
      <ConversationView sessionId="sess-test" inbound={[]} outbound={[unknownObject, unknownArray]} processing={[]} />,
    );
    expect(screen.getByText('没归到某一轮的记录 2 条')).toBeInTheDocument();
    expect(screen.getAllByText('结构化消息')).toHaveLength(2);
    expect(screen.getByText('queued')).toBeVisible();
    expect(screen.getByText('payload')).toBeVisible();
    expect(screen.getByText('数量')).toBeVisible();
    expect(screen.getByText('second')).toBeVisible();
    expect(container).not.toHaveTextContent('{"status":"queued"');
    expect(container).not.toHaveTextContent('[{"name"');
  });

  it('renders the approved per-turn chip contract and one deduplicated chronological trace', async () => {
    const richTranscript = {
      ...transcript,
      items: [
        {
          id: 'turn-started',
          kind: 'other' as const,
          timestamp: '2026-07-03T00:59:59Z',
          semantic: {
            type: 'turn_started' as const,
            turnId: 'turn-1',
            startedAt: '2026-07-03T00:59:59Z',
            modelContextWindow: 200_000,
            collaborationMode: 'default',
            data: {},
          },
        },
        {
          id: 'turn-context',
          kind: 'other' as const,
          timestamp: '2026-07-03T00:59:59Z',
          semantic: {
            type: 'turn_context' as const,
            turnId: 'turn-1',
            cwd: '/workspace',
            workspaceRoots: ['/workspace'],
            currentDate: '2026-07-03',
            timezone: 'Asia/Shanghai',
            approvalPolicy: 'never',
            sandboxPolicy: null,
            permissionProfile: null,
            model: 'gpt-5.5',
            reasoningEffort: 'high',
            collaborationMode: 'default',
            realtimeActive: false,
            summaryMode: null,
            data: {},
          },
        },
        transcript.items[0],
        transcript.items[1],
        {
          id: 'mcp-duplicate',
          kind: 'other' as const,
          timestamp: '2026-07-03T01:00:03Z',
          semantic: {
            type: 'mcp_tool_completed' as const,
            callId: 'call-1',
            server: 'shell',
            tool: 'exec_command',
            arguments: { cmd: 'ls' },
            durationMs: 850,
            status: 'success' as const,
            result: { output: 'file.ts' },
            data: {},
          },
        },
        {
          id: 'usage',
          kind: 'other' as const,
          timestamp: '2026-07-03T01:00:04Z',
          semantic: {
            type: 'token_usage' as const,
            lastUsage: { input_tokens: 8912, output_tokens: 943 },
            totalUsage: null,
            modelContextWindow: 200_000,
            rateLimits: null,
            data: {},
          },
        },
        {
          id: 'turn-completed',
          kind: 'other' as const,
          timestamp: '2026-07-03T01:00:05Z',
          semantic: {
            type: 'turn_completed' as const,
            turnId: 'turn-1',
            completedAt: '2026-07-03T01:00:05Z',
            durationMs: 18_200,
            timeToFirstTokenMs: 900,
            lastAgentMessage: 'hi from agent',
            data: {},
          },
        },
        transcript.items[2],
      ],
    };
    const usage = {
      turns: [
        {
          usageUuid: 'usage-1',
          turnId: 'host-turn-1',
          createdAt: '2026-07-03T01:00:05Z',
          kind: 'chat',
          provider: 'codex',
          modelId: 'gpt-5.5',
          tokensIn: 8912,
          tokensOut: 943,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          costUsd: 0.09,
          costEstimated: true,
          breakdown: [],
        },
      ],
      hasMore: false,
      nextCursor: null,
      total: { tokensIn: 8912, tokensOut: 943, costUsd: 0.09, costEstimated: true, turnCount: 1 },
      readError: null,
    };
    const { container } = render(
      <ConversationView
        sessionId="sess-test"
        inbound={inbound}
        outbound={[outboundChat]}
        processing={[]}
        transcript={richTranscript}
        usage={usage}
      />,
    );
    const summary = container.querySelector('[data-turn-technical-summary]');
    expect(summary).toBeInTheDocument();
    for (const field of ['model', 'tokens', 'cost', 'duration', 'tools']) {
      expect(summary?.querySelector(`[data-technical-chip="${field}"]`)).toBeInTheDocument();
    }
    expect(summary).toHaveTextContent('gpt-5.5');
    expect(summary).toHaveTextContent('新输入 未知');
    expect(summary).not.toHaveTextContent('8.9k');
    expect(summary).toHaveTextContent('18 秒');
    expect(summary).toHaveTextContent('工具 1 次全部成功');
    expect(summary).toHaveTextContent('约 $0.09');
    expect(summary!.textContent).not.toMatch(/[≈×↑↓→←·]/);
    const toggle = summary!.querySelector('[data-process-toggle]')!;
    expect(toggle).toHaveTextContent('本轮详情');
    await userEvent.click(toggle);
    const drawer = document.querySelector<HTMLElement>('[data-turn-drawer]')!;
    expect(drawer).toBeVisible();
    const callRow = drawer.querySelector<HTMLElement>('[data-trace-call-id="call-1"]')!;
    expect(callRow).toHaveTextContent('ls');
    await userEvent.click(callRow);
    const card = drawer.querySelector('[data-trace-detail]')!;
    expect(card).toHaveTextContent('返回');
    expect(card).toHaveTextContent('file.ts');
    expect(card).not.toHaveTextContent('exit_code');
    expect(screen.queryByText('运行概览')).toBeNull();
    expect(screen.queryByText('执行步骤')).toBeNull();
    expect(screen.queryByText('原始证据')).toBeNull();
    expect(container.querySelector('[data-conversation-ledger]')?.className).toContain('min-w-0');
    expect(container.querySelector('[data-conversation-ledger]')?.className).toContain('overflow-hidden');
  });

  it('binds provider context before a user envelope to the new turn instead of the previous one', async () => {
    const secondInbound = {
      ...inbound[0],
      id: 'i2',
      seq: 8,
      timestamp: '2026-07-03T01:01:00Z',
      content: JSON.stringify({ text: 'second question', sender: { display_name: 'Wen' } }),
    };
    const secondReply = {
      ...outboundChat,
      id: 'o2',
      in_reply_to: 'i2',
      timestamp: '2026-07-03T01:01:05Z',
      content: JSON.stringify({ text: 'second answer' }),
    };
    const twoTurnTranscript = {
      ...transcript,
      items: [
        ...transcript.items,
        {
          kind: 'other' as const,
          timestamp: '2026-07-03T01:00:59Z',
          semantic: {
            type: 'turn_started' as const,
            turnId: 'turn-2',
            startedAt: '2026-07-03T01:00:59Z',
            modelContextWindow: 258400,
            collaborationMode: 'default',
            data: {},
          },
        },
        {
          kind: 'other' as const,
          timestamp: '2026-07-03T01:00:59Z',
          semantic: { type: 'unknown' as const, recordType: 'synthetic-note', data: { marker: 'second-turn-context' } },
        },
        {
          kind: 'user_message' as const,
          timestamp: '2026-07-03T01:01:00Z',
          text: 'second question',
          semantic: {
            type: 'message_envelope' as const,
            role: 'user',
            messageId: '8',
            source: 'telegram:dm',
            sender: 'Wen',
            messageTime: '2026-07-03T01:01:00Z',
            timezone: 'Asia/Shanghai',
          },
        },
      ],
    };

    const { container } = render(
      <ConversationView
        sessionId="sess-test"
        inbound={[...inbound, secondInbound]}
        outbound={[outboundChat, secondReply]}
        processing={[]}
        transcript={twoTurnTranscript}
      />,
    );

    const firstTurn = container.querySelector('[data-turn-id="i1"]')!;
    const secondTurn = container.querySelector('[data-turn-id="i2"]')!;
    await userEvent.click(secondTurn.querySelector('[data-process-toggle]')!);
    await openRecords(document);
    const drawer = document.querySelector('[data-turn-drawer]')!;
    expect(drawer).toHaveAttribute('data-turn-drawer-turn', 'i2');
    expect(firstTurn).not.toHaveTextContent('second-turn-context');
    expect(drawer).toHaveTextContent('synthetic-note');
    expect(drawer).toHaveTextContent('second-turn-context');
  });

  it('states that a turn delivered by the turn page has no trace instead of offering a second loader', async () => {
    render(
      <ConversationView
        sessionId="sess-test"
        inbound={inbound}
        outbound={[outboundChat]}
        processing={[]}
        transcript={{ ...transcript, items: [] }}
        turnMeta={
          new Map([
            ['i1', { number: 4, mergedInto: null, trace: { items: [], omittedItems: 0, partial: false }, usage: [] }],
          ])
        }
        history={{
          totalTurns: 4,
          hasEarlier: true,
          loadingEarlier: false,
          error: null,
          onLoadEarlier: () => undefined,
        }}
      />,
    );
    expect(screen.getByText('第 4 轮')).toBeInTheDocument();
    await userEvent.click(document.querySelector('[data-process-toggle]')!);
    expect(screen.getByText('这一轮没有执行过程记录')).toBeInTheDocument();
    expect(screen.queryByText('执行过程尚未加载')).not.toBeInTheDocument();
    expect(screen.getByText('共 4 轮，已显示第 4 至 4 轮')).toBeInTheDocument();
    expect(document.querySelectorAll('[data-load-earlier-turns]')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /加载这一轮|加载更早执行过程|加载更早对话/ })).not.toBeInTheDocument();
  });

  it('joins outbound rows to their processing_ack status via in_reply_to, not the outbound id', () => {
    const hit = render(
      <ConversationView
        sessionId="sess-test"
        inbound={inbound}
        outbound={[outboundChat]}
        processing={[{ message_id: 'i1', status: 'failed', status_changed: '2026-07-03T01:00:05Z' }]}
      />,
    );
    expect(hit.container.textContent).toContain('处理失败');
    expect(hit.container.querySelector('[data-status-dot="danger"]')).not.toBeNull();
    hit.unmount();

    const miss = render(
      <ConversationView
        sessionId="sess-test"
        inbound={inbound}
        outbound={[outboundChat]}
        processing={[{ message_id: 'o1', status: 'failed', status_changed: '2026-07-03T01:00:05Z' }]}
      />,
    );
    expect(miss.container.textContent).not.toContain('处理失败');
  });

  it('shows the real in-flight tool and processing age only for the processing turn', () => {
    const { container } = render(
      <ConversationView
        sessionId="sess-test"
        inbound={inbound}
        outbound={[]}
        processing={[{ message_id: 'i1', status: 'processing', status_changed: new Date().toISOString() }]}
        currentTool={{ tool: 'calendar.create_event', startedAt: new Date().toISOString(), declaredTimeoutMs: 30_000 }}
      />,
    );
    expect(container.querySelector('[data-processing-detail]')).toHaveTextContent(
      '正在处理：调用 calendar.create_event',
    );
    expect(container.querySelector('[data-processing-detail]')).toHaveTextContent('已用');
    expect(screen.getByLabelText('Pinejay 正在处理')).toBeInTheDocument();
  });

  it('keeps malformed non-JSON content as readable chat text', () => {
    const malformed = {
      id: 'o5',
      in_reply_to: null,
      kind: 'chat',
      timestamp: '2026-07-03T01:00:09Z',
      content: '{not-json',
    };
    render(<ConversationView sessionId="sess-test" inbound={[]} outbound={[malformed]} processing={[]} />);
    expect(screen.getByText('{not-json')).toBeTruthy();
  });

  it('renders a proactive outbound chat as a real Agent message without inventing a user turn', () => {
    const proactive = {
      ...outboundChat,
      id: 'proactive-1',
      in_reply_to: null,
      content: JSON.stringify({ text: '主动提醒：课程资料已更新' }),
      delivery_status: 'delivered',
    };
    const { container } = render(
      <ConversationView sessionId="sess-test" inbound={[]} outbound={[proactive]} processing={[]} />,
    );
    expect(screen.getByText('主动提醒：课程资料已更新')).toBeVisible();
    expect(container.querySelector('[data-standalone-outbound-id="proactive-1"]')).toBeInTheDocument();
    expect(container.querySelector('[data-message-role="user"]')).toBeNull();
    expect(container.querySelector('[data-turn-technical-summary]')).toBeInTheDocument();
  });

  it('states the outbound read boundary and never parses truncated JSON as a real reply', () => {
    const truncated = {
      ...outboundChat,
      content: '',
      content_truncated: 1,
    };
    render(
      <ConversationView
        sessionId="sess-test"
        inbound={inbound}
        outbound={[truncated]}
        processing={[]}
        conversationOutboundTruncated
      />,
    );
    expect(screen.getByText('消息内容超过面板读取上限，未载入。')).toBeVisible();
    expect(screen.getByText(/部分关联出站记录或超大消息达到面板读取上限/)).toBeVisible();
  });

  describe('process records', () => {
    const at = (second: number) => `2026-07-03T01:00:${String(second).padStart(2, '0')}Z`;
    const processTranscript = {
      ...transcript,
      items: [
        transcript.items[0],
        {
          id: 'shape',
          kind: 'other' as const,
          source: 'claude',
          timestamp: at(1),
          semantic: {
            type: 'model_request_shape' as const,
            shapeHash: 'shape-1',
            systemText: 'Line one.\nLine two.\nLine three.\nLine four.',
            systemBytes: 2048,
            toolNames: Array.from({ length: 10 }, (_, index) => `tool_${index}`),
            data: {},
          },
        },
        {
          id: 'request-1',
          kind: 'other' as const,
          source: 'claude',
          timestamp: at(1),
          semantic: {
            type: 'model_request' as const,
            requestId: 'req-1',
            model: 'synthetic-model',
            shapeHash: 'shape-1',
            messageHashes: [],
            messageCount: 3,
            keep: 1,
            data: {},
          },
        },
        {
          id: 'retry-1',
          kind: 'other' as const,
          source: 'claude',
          timestamp: at(2),
          semantic: {
            type: 'model_retry' as const,
            status: 429,
            message: null,
            attempt: 1,
            maxRetries: 10,
            retryInMs: 600,
            data: {},
          },
        },
        {
          id: 'request-2',
          kind: 'other' as const,
          source: 'claude',
          timestamp: at(3),
          semantic: {
            type: 'model_request' as const,
            requestId: 'req-2',
            model: 'synthetic-model',
            shapeHash: 'shape-1',
            messageHashes: [],
            messageCount: 5,
            keep: 3,
            data: {},
          },
        },
        {
          id: 'mcp-call',
          kind: 'tool_call' as const,
          timestamp: at(4),
          tool: {
            name: 'mcp__synthetic__case_get',
            callId: 'call-mcp',
            arguments: '{"case_id":68}',
            argumentsValue: { case_id: 68 },
            output:
              '{"title":"Case 68","claims":[{"id":1,"text":"first"},{"id":2,"text":"second"}],"tool_use_id":"toolu_01ABCDEFGH"}',
            status: 'success' as const,
          },
        },
        {
          id: 'odd',
          kind: 'other' as const,
          source: 'claude',
          timestamp: at(5),
          semantic: {
            type: 'unknown' as const,
            recordType: 'tool-use-summary',
            data: { summary: 'Read the case', source: { model: 'synthetic-small' } },
          },
        },
      ],
    };

    it('lists retries, unknown records and tool details as steps and folds the model requests into one block', async () => {
      const { container } = render(
        <ConversationView
          sessionId="sess-test"
          inbound={inbound}
          outbound={[outboundChat]}
          processing={[]}
          transcript={processTranscript}
          turnMeta={
            new Map([
              [
                'i1',
                {
                  number: 1,
                  mergedInto: null,
                  trace: { items: processTranscript.items, omittedItems: 0, partial: false },
                  usage: [],
                },
              ],
            ])
          }
        />,
      );
      const toggle = container.querySelector('[data-process-toggle]')!;
      expect(container.querySelector('[data-technical-chip="tools"]')).toHaveTextContent(
        '工具 1 次全部成功，限流重试 1 次',
      );
      await userEvent.click(toggle);
      const drawer = document.querySelector<HTMLElement>('[data-turn-drawer]')!;
      expect(drawer.querySelector('[data-process-summary]')).toHaveTextContent(
        '用时 4.0 秒，2 步，调用工具 1 次，限流重试 1 次',
      );
      await openRecords(drawer);
      const steps = drawer.querySelector('[data-process-steps]')!;
      expect(steps.querySelectorAll('[data-process-step]')).toHaveLength(2);
      const retry = steps.querySelector('[data-process-step="model_retry"]')!;
      expect(retry).toHaveTextContent('模型重试');
      expect(retry).toHaveTextContent('模型接口限流（429），0.6 秒后第 1 次重试，最多 10 次');
      expect(retry).toHaveTextContent('重试后成功');
      const call = drawer.querySelector<HTMLElement>('[data-trace-call-id="call-mcp"]')!;
      await userEvent.click(call);
      const card = drawer.querySelector('[data-trace-detail]')!;
      expect(card).toHaveTextContent('"case_id":68');
      expect(card).toHaveTextContent('claims');
      expect(card).toHaveTextContent('first');
      expect(card).toHaveTextContent('second');
      const other = steps.querySelector('[data-process-step="unknown"]')!;
      expect(other).toHaveTextContent('其他记录');
      expect(other).toHaveTextContent('Claude Code 记录');
      expect(other).toHaveTextContent('tool-use-summary');
      expect(other).toHaveTextContent('Read the case');
      await userEvent.click(within(other as HTMLElement).getByRole('button', { name: '原文' }));
      expect(other).toHaveTextContent('"recordType"');

      await userEvent.click(screen.getByRole('tab', { name: '发给模型的内容' }));
      const content = document.querySelector('[data-record-group="model-content"]')!;
      expect(content).toHaveTextContent('发给模型的内容');
      expect(content).toHaveTextContent('Claude Code 记下的请求，按本轮合并显示');
      expect(content).toHaveTextContent('2.0 KB');
      expect(content).toHaveTextContent('2 次请求都相同');
      expect(content).toHaveTextContent('10 个');
      expect(content).toHaveTextContent('其余 2 个');
      expect(content).toHaveTextContent('带 3 条消息，新增 2 条');
      expect(content).toHaveTextContent('带 5 条消息，新增 2 条，限流后重试成功');
      await userEvent.click(within(content as HTMLElement).getByRole('button', { name: '显示全文 4 行' }));
      expect(content).toHaveTextContent('Line four.');
    });

    it('drops the last agent message when it is the reply bubble and keeps the raw link in the row header', async () => {
      const { container } = render(
        <ConversationView
          sessionId="sess-test"
          inbound={inbound}
          outbound={[outboundChat]}
          processing={[]}
          transcript={{
            ...transcript,
            items: [
              transcript.items[0],
              { id: 'early', kind: 'agent_message' as const, timestamp: '2026-07-03T01:00:01Z', text: 'working on it' },
              ...transcript.items.slice(1),
            ],
          }}
        />,
      );
      await userEvent.click(container.querySelector('[data-process-toggle]')!);
      const drawer = document.querySelector<HTMLElement>('[data-turn-drawer]')!;
      await openRecords(drawer);
      const steps = drawer.querySelector('[data-process-steps]')!;
      expect(steps).toHaveTextContent('working on it');
      expect(steps).not.toHaveTextContent('hi from agent');
      expect(drawer.querySelector('[data-trace-call-id="call-1"]')).toHaveTextContent('ls');
    });

    it('keeps in-range events visible when the turn has no steps and shows nested short arguments in the row', async () => {
      const event = {
        id: 'ev-quiet',
        kind: 'runtime.boot',
        severity: 'info' as const,
        occurredAt: '2026-07-03T01:00:03Z',
        agentGroupId: null,
        sessionId: 'session-1',
        taskId: null,
        causationId: null,
        summary: 'quiet-turn-event',
        detail: {},
      };
      const { container, unmount } = render(
        <ConversationView
          sessionId="sess-test"
          inbound={inbound}
          outbound={[outboundChat]}
          processing={[]}
          transcript={{ ...transcript, items: [transcript.items[0], transcript.items[2]] }}
          events={[event]}
        />,
      );
      await userEvent.click(container.querySelector('[data-process-toggle]')!);
      expect(document.querySelector('[data-turn-drawer]')).toHaveTextContent('quiet-turn-event');
      unmount();

      const mcp = (id: string, args: unknown) => ({
        id,
        kind: 'tool_call' as const,
        timestamp: '2026-07-03T01:00:02Z',
        tool: {
          name: 'mcp__synthetic__search',
          callId: id,
          arguments: JSON.stringify(args),
          argumentsValue: args,
          output: 'ok',
          status: 'success' as const,
        },
      });
      const nested = render(
        <ConversationView
          sessionId="sess-test"
          inbound={inbound}
          outbound={[outboundChat]}
          processing={[]}
          transcript={{
            ...transcript,
            items: [transcript.items[0], mcp('call-a', { query: { text: 'hello' } }), mcp('call-b', { ids: ['demo'] })],
          }}
        />,
      );
      await userEvent.click(nested.container.querySelector('[data-process-toggle]')!);
      expect(document.querySelector('[data-trace-call-id="call-a"]')).toHaveTextContent('search');
      expect(document.querySelector('[data-trace-call-id="call-b"]')).toHaveTextContent('search');
    });

    it('puts runtime events between turns and inside a process by time, and hides them with the switch', async () => {
      const event = (id: string, occurredAt: string, summary: string) => ({
        id,
        kind: 'runtime.boot',
        severity: 'info' as const,
        occurredAt,
        agentGroupId: null,
        sessionId: 'session-1',
        taskId: null,
        causationId: null,
        summary,
        detail: {},
      });
      const events = [
        event('ev-inside', at(3), 'inside-event'),
        event('ev-after', '2026-07-03T01:05:00Z', 'after-event'),
      ];
      const { container, rerender } = render(
        <ConversationView
          sessionId="sess-test"
          inbound={inbound}
          outbound={[outboundChat]}
          processing={[]}
          transcript={processTranscript}
          events={events}
        />,
      );
      expect(container.querySelector('[data-ledger-events]')).toHaveTextContent('after-event');
      expect(screen.queryByText(/inside-event/)).toBeNull();
      await userEvent.click(container.querySelector('[data-process-toggle]')!);
      const inside = document.querySelector('[data-turn-drawer] [data-trace-row="event"]')!;
      expect(inside).toHaveTextContent('inside-event');
      rerender(
        <ConversationView
          sessionId="sess-test"
          inbound={inbound}
          outbound={[outboundChat]}
          processing={[]}
          transcript={processTranscript}
          events={events}
          showEvents={false}
        />,
      );
      expect(container.querySelector('[data-runtime-event]')).toBeNull();
      expect(document.querySelector('[data-trace-row="event"]')).toBeNull();
    });
  });
});
