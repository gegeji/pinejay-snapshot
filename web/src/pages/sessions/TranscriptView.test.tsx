import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { webI18n } from '../../i18n';

import type { SessionTranscriptData } from '../../hooks/useSessionDetail';
import { TranscriptView } from './TranscriptView';

afterEach(async () => {
  await webI18n.changeLanguage('zh-CN');
});

const KUZU =
  'tool call error: kuzu error: Buffer manager exception: Unable to allocate memory! The buffer pool is full and no memory could be freed!';

describe('TranscriptView semantic records', () => {
  it('updates counts and prompt titles in an open record while preserving prompt text and legacy titles', async () => {
    const data: SessionTranscriptData = {
      session: { id: 'session-1', agentGroupId: 'admin_agent' },
      files: [],
      hasMore: false,
      nextCursor: null,
      readErrors: [{ source: 'raw-rollout.jsonl', message: 'RAW 读取失败 <value>' }],
      skipped: { encryptedReasoning: 1 },
      items: [
        {
          kind: 'other',
          timestamp: '2026-06-28T04:44:16Z',
          semantic: {
            type: 'prompt_context',
            role: 'developer',
            sections: [
              {
                kind: 'permissions',
                title: '运行权限',
                titleMessage: { key: 'sessions.reader.prompt.permissions', params: {} },
                text: '原始提示词 <permissions instructions> 原文保持',
              },
              { kind: 'unknown', title: '历史标题保持', text: '历史提示词保持' },
            ],
          },
        },
      ],
    };
    const { container, rerender } = render(<TranscriptView data={data} />);
    await userEvent.click(screen.getByRole('button', { name: '展开其余 1 条' }));
    await userEvent.click(container.querySelector('summary')!);
    await userEvent.click(screen.getByText('运行权限'));
    const opened = [...container.querySelectorAll('details[open]')];
    await act(() => webI18n.changeLanguage('en'));
    expect(screen.getByText('Runtime permissions')).toBeInTheDocument();
    expect(screen.getByText('历史标题保持')).toBeInTheDocument();
    expect(screen.getByText('原始提示词 <permissions instructions> 原文保持')).toBeVisible();
    opened.forEach((details) => expect(details).toHaveAttribute('open'));
    expect(screen.getByText(/1 encrypted reasoning block cannot/)).toBeInTheDocument();
    expect(screen.getByText('Could not read 1 record file')).toBeInTheDocument();
    expect(screen.queryByText(/RAW 读取失败 <value>/)).toBeNull();
    expect(screen.getByText('Could not read the process. Please reload.')).toBeInTheDocument();
    rerender(<TranscriptView data={{ ...data, skipped: { encryptedReasoning: 2 } }} />);
    expect(screen.getByText(/2 encrypted reasoning blocks cannot/)).toBeInTheDocument();
  });

  it('turns runtime JSONL and nested exec failures into an operator explanation', () => {
    const data: SessionTranscriptData = {
      session: { id: 'session-1', agentGroupId: 'admin_agent' },
      items: [
        {
          kind: 'other',
          timestamp: '2026-06-28T04:44:16.050Z',
          semantic: {
            type: 'turn_started',
            turnId: 'turn-1',
            startedAt: 1782621856,
            modelContextWindow: 258400,
            collaborationMode: 'default',
            data: {
              type: 'task_started',
              turn_id: 'turn-1',
              started_at: 1782621856,
              model_context_window: 258400,
              collaboration_mode_kind: 'default',
              producer_version: 'v-next',
            },
          },
        },
        {
          kind: 'other',
          timestamp: '2026-06-28T04:44:19.751Z',
          semantic: {
            type: 'prompt_context',
            role: 'developer',
            sections: [
              {
                kind: 'permissions',
                title: '运行权限',
                text: 'Filesystem sandboxing. `sandbox_mode` is `danger-full-access`. Network access is enabled. Approval policy is currently never.',
              },
            ],
          },
        },
        {
          kind: 'other',
          timestamp: '2026-06-28T04:44:19.755Z',
          semantic: {
            type: 'turn_context',
            turnId: 'turn-1',
            cwd: '/workspace/agent',
            workspaceRoots: ['/workspace/agent'],
            currentDate: '2026-06-28',
            timezone: 'UTC',
            approvalPolicy: 'never',
            sandboxPolicy: { type: 'danger-full-access' },
            permissionProfile: { type: 'disabled' },
            model: 'gpt-5.5',
            reasoningEffort: 'xhigh',
            collaborationMode: 'default',
            realtimeActive: false,
            summaryMode: 'auto',
            data: {
              turn_id: 'turn-1',
              cwd: '/workspace/agent',
              workspace_roots: ['/workspace/agent'],
              current_date: '2026-06-28',
              timezone: 'UTC',
              approval_policy: 'never',
              sandbox_policy: { type: 'danger-full-access' },
              permission_profile: { type: 'disabled' },
              model: 'gpt-5.5',
              collaboration_mode: { mode: 'default', settings: { reasoning_effort: 'xhigh', extra_setting: 'kept' } },
              realtime_active: false,
              summary: 'auto',
              comp_hash: 'hash-kept',
            },
          },
        },
        {
          kind: 'user_message',
          timestamp: '2026-06-28T04:44:19.786Z',
          text: '请只回复：OK widget-font-fallback-gate',
          messageData: { text: '请只回复：OK widget-font-fallback-gate', attachment_count: 2 },
          semantic: {
            type: 'message_envelope',
            role: 'user',
            messageId: '122',
            source: 'unknown:cli:local',
            sender: 'Example User',
            messageTime: 'Jun 28, 2026, 12:44 PM',
            timezone: 'Asia/Shanghai',
          },
        },
        {
          kind: 'tool_call',
          timestamp: '2026-07-15T13:32:23Z',
          tool: {
            name: 'exec',
            callId: 'call-1',
            arguments:
              'const [oldThread,newThread,negatedThread]=await Promise.all([tools.thread_search({query:"old path"}),tools.thread_search({query:"new path"}),tools.thread_search({query:"negated path"})]);',
            output: 'Script completed\nWall time 0.4 seconds',
            outputValue: {
              oldThread: { isError: true, content: [{ type: 'text', text: KUZU }] },
              newThread: { isError: true, content: [{ type: 'text', text: KUZU }] },
              negatedThread: { isError: true, content: [{ type: 'text', text: KUZU }] },
            },
          },
        },
      ],
      skipped: { encryptedReasoning: 0 },
      files: ['sample.jsonl'],
      hasMore: false,
      nextCursor: null,
      readErrors: [],
    };

    const { container } = render(<TranscriptView data={data} />);
    act(() => screen.getByRole('button', { name: /^展开其余/ }).click());
    expect(screen.getAllByText('轮次开始').length).toBeGreaterThan(0);
    expect(screen.getAllByText('运行配置摘要').length).toBeGreaterThan(0);
    expect(screen.getAllByText('回合上下文').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Example User').length).toBeGreaterThan(0);
    expect(screen.getAllByText('3 个内部调用失败')).toHaveLength(2);
    expect(screen.getByText('外层脚本正常结束。')).toBeInTheDocument();
    expect(screen.getByText(/Kuzu 无法再分配查询内存/)).toBeInTheDocument();
    expect(screen.getAllByText('v-next').length).toBeGreaterThan(0);
    expect(screen.getAllByText('hash-kept').length).toBeGreaterThan(0);
    expect(screen.getAllByText('extra setting').length).toBeGreaterThan(0);
    expect(screen.getAllByText('attachment count').length).toBeGreaterThan(0);
    expect(container).not.toHaveTextContent('条内部记录');
    expect(container).not.toHaveTextContent('{"oldThread"');
  });

  it('renders every common operational event as a readable summary with expandable evidence', () => {
    const data: SessionTranscriptData = {
      session: { id: 'session-1', agentGroupId: 'talk_agent' },
      items: [
        {
          kind: 'other',
          timestamp: '2026-07-16T09:18:29.158Z',
          semantic: {
            type: 'mcp_tool_completed',
            callId: 'exec-1',
            server: 'nowledge-mem',
            tool: 'mem_fs',
            arguments: { command: 'cat /memories/example' },
            durationMs: 26.537083,
            status: 'success',
            result: { Ok: { content: [{ type: 'text', text: 'memory body' }] } },
            data: {
              type: 'mcp_tool_call_end',
              call_id: 'exec-1',
              invocation: {
                server: 'nowledge-mem',
                tool: 'mem_fs',
                arguments: { command: 'cat /memories/example' },
                producer_hint: 'kept',
              },
              duration: { secs: 0, nanos: 26_537_083 },
              result: { Ok: { content: [{ type: 'text', text: 'memory body' }] } },
            },
          },
        },
        {
          kind: 'other',
          timestamp: '2026-07-16T09:18:30.000Z',
          semantic: {
            type: 'token_usage',
            lastUsage: {
              input_tokens: 87_019,
              cached_input_tokens: 85_760,
              output_tokens: 490,
              total_tokens: 87_509,
            },
            totalUsage: { input_tokens: 142_601, output_tokens: 777, total_tokens: 143_378 },
            modelContextWindow: 258_400,
            rateLimits: { primary: { used_percent: 18, window_minutes: 10_080 } },
            data: {
              type: 'token_count',
              info: { model_context_window: 258_400, producer_counter: 7 },
              rate_limits: { primary: { used_percent: 18 } },
            },
          },
        },
        {
          kind: 'other',
          timestamp: '2026-07-16T09:19:00.000Z',
          semantic: {
            type: 'turn_completed',
            turnId: 'turn-1',
            completedAt: 1_784_202_761,
            durationMs: 101_595,
            timeToFirstTokenMs: 98_765,
            lastAgentMessage: '验证完成',
            data: {
              type: 'task_complete',
              turn_id: 'turn-1',
              completed_at: 1_784_202_761,
              duration_ms: 101_595,
              time_to_first_token_ms: 98_765,
              last_agent_message: '验证完成',
            },
          },
        },
        {
          kind: 'other',
          timestamp: '2026-07-16T09:19:01.000Z',
          semantic: {
            type: 'thread_settings',
            model: 'gpt-5.6-terra',
            modelProvider: 'openai',
            approvalPolicy: 'never',
            approvalsReviewer: 'user',
            permissionProfile: { type: 'disabled' },
            cwd: '/workspace/agent',
            reasoningEffort: 'xhigh',
            personality: 'friendly',
            collaborationMode: 'default',
            data: {
              type: 'thread_settings_applied',
              thread_settings: { model: 'gpt-5.6-terra', producer_setting: 'kept' },
            },
          },
        },
        {
          kind: 'other',
          timestamp: '2026-07-16T09:19:02.000Z',
          semantic: { type: 'context_compacted', data: { type: 'context_compacted' } },
        },
        {
          kind: 'other',
          timestamp: '2026-07-16T09:19:03.000Z',
          semantic: {
            type: 'patch_applied',
            callId: 'patch-1',
            turnId: 'turn-1',
            success: false,
            status: 'failed',
            stdout: '',
            stderr: 'patch rejected',
            changes: { '/workspace/a.ts': { type: 'update', unified_diff: '@@' } },
            data: {
              type: 'patch_apply_end',
              call_id: 'patch-1',
              turn_id: 'turn-1',
              success: false,
              status: 'failed',
              stdout: '',
              stderr: 'patch rejected',
              changes: { '/workspace/a.ts': { type: 'update', unified_diff: '@@' } },
            },
          },
        },
        {
          kind: 'other',
          timestamp: '2026-07-16T09:19:04.000Z',
          semantic: {
            type: 'web_search_completed',
            callId: 'ws-1',
            query: 'NanoClaw',
            action: { type: 'search', query: 'NanoClaw' },
            data: { type: 'web_search_end', call_id: 'ws-1', query: 'NanoClaw', action: { type: 'search' } },
          },
        },
        {
          kind: 'other',
          timestamp: '2026-07-16T09:19:05.000Z',
          semantic: {
            type: 'session_metadata',
            sessionId: 'session-1',
            cwd: '/workspace/agent',
            originator: 'nanoclaw',
            cliVersion: '0.144.1',
            source: 'vscode',
            modelProvider: 'openai',
            historyMode: 'legacy',
            contextWindow: { window_id: 'window-1' },
            baseInstructions: { text: 'Agent rules' },
            data: {
              session_id: 'session-1',
              id: 'session-1',
              cwd: '/workspace/agent',
              originator: 'nanoclaw',
              cli_version: '0.144.1',
              source: 'vscode',
              model_provider: 'openai',
              history_mode: 'legacy',
              context_window: { window_id: 'window-1' },
              base_instructions: { text: 'Agent rules' },
            },
          },
        },
        {
          kind: 'other',
          timestamp: '2026-07-16T09:19:06.000Z',
          semantic: {
            type: 'world_state',
            full: true,
            state: { apps_instructions: true, environments: { current_date: '2026-07-16' } },
            data: { full: true, state: { apps_instructions: true } },
          },
        },
        {
          kind: 'other',
          timestamp: '2026-07-16T09:19:07.000Z',
          semantic: {
            type: 'compaction_snapshot',
            message: '',
            replacementHistory: [{ type: 'compaction', encrypted_content: 'ciphertext' }],
            windowId: 1,
            hasEncryptedContent: true,
            data: {
              message: '',
              replacement_history: [{ type: 'compaction', encrypted_content: 'ciphertext' }],
              window_id: 1,
            },
          },
        },
      ],
      skipped: { encryptedReasoning: 0 },
      files: ['sample.jsonl'],
      hasMore: false,
      nextCursor: null,
      readErrors: [],
    };

    const { container } = render(<TranscriptView data={data} />);
    const mcpRow = container.querySelector('[data-tool-kind="mcp"]');
    expect(mcpRow?.querySelector('summary')).toHaveTextContent('mem_fs');
    expect(mcpRow?.querySelector('summary')).toHaveTextContent('nowledge-mem');
    expect(mcpRow).toHaveTextContent('memory body');
    expect(mcpRow).not.toHaveTextContent('Ok');
    expect(screen.getByText(/^另有 \d+ 条：Token 用量、/)).toBeInTheDocument();
    act(() => screen.getByRole('button', { name: /^展开其余/ }).click());
    for (const label of [
      'Token 用量',
      '轮次完成',
      '线程设置已应用',
      '上下文已压缩',
      '补丁应用完成',
      '网页检索完成',
      '会话元数据',
      '上下文压缩快照',
    ]) {
      expect(screen.getAllByText(label).length, label).toBeGreaterThan(0);
    }
    expect(screen.getAllByText('运行环境完整快照').length).toBeGreaterThan(0);
    expect(within(mcpRow as HTMLElement).getByText('参数')).toBeInTheDocument();
    expect(mcpRow).toHaveTextContent('"command": "cat /memories/example"');
    expect(screen.getByText('累计用量与额度限制')).toBeInTheDocument();
    expect(screen.getByText(/"producer_hint": "kept"/)).toBeInTheDocument();
    expect(screen.getAllByText('patch rejected').length).toBeGreaterThan(0);
    expect(container).not.toHaveTextContent('未映射记录 · event_msg');
    expect(container).not.toHaveTextContent('{"type":"mcp_tool_call_end"');
  });

  it('shows structured MCP business failures without inferring from result text', () => {
    const data: SessionTranscriptData = {
      session: { id: 'session-1', agentGroupId: 'talk_agent' },
      items: [
        {
          kind: 'other',
          timestamp: '2026-07-16T09:18:29.158Z',
          semantic: {
            type: 'mcp_tool_completed',
            callId: 'exec-1',
            server: 'nanoclaw',
            tool: 'chronicle_query',
            arguments: { op: 'query-sql' },
            durationMs: 3.29,
            status: 'failure',
            result: { Ok: { isError: true, content: [{ type: 'text', text: 'backend unreachable' }] } },
            data: {
              type: 'mcp_tool_call_end',
              call_id: 'exec-1',
              invocation: { server: 'nanoclaw', tool: 'chronicle_query', arguments: { op: 'query-sql' } },
              duration: { secs: 0, nanos: 3_290_000 },
              result: { Ok: { isError: true } },
            },
          },
        },
      ],
      skipped: { encryptedReasoning: 0 },
      files: ['sample.jsonl'],
      hasMore: false,
      nextCursor: null,
      readErrors: [],
    };
    render(<TranscriptView data={data} />);
    expect(screen.getByText('失败')).toHaveClass('text-danger-text');
    expect(screen.getAllByText('backend unreachable').length).toBeGreaterThan(0);
  });

  it('does not attribute a failure to the wrong query when only some sub-calls fail', () => {
    const data: SessionTranscriptData = {
      session: { id: 'session-1', agentGroupId: 'admin_agent' },
      items: [
        {
          kind: 'tool_call',
          timestamp: '2026-07-15T13:32:23Z',
          tool: {
            name: 'exec',
            callId: 'call-1',
            arguments:
              'const [oldThread,newThread,negatedThread]=await Promise.all([tools.thread_search({query:"old path"}),tools.thread_search({query:"new path"}),tools.thread_search({query:"negated path"})]);',
            output: 'Script completed\nWall time 0.4 seconds',
            outputValue: {
              oldThread: { isError: true, content: [{ type: 'text', text: KUZU }] },
              newThread: { isError: false, content: [{ type: 'text', text: 'ok' }] },
              negatedThread: { isError: true, content: [{ type: 'text', text: KUZU }] },
            },
          },
        },
      ],
      skipped: { encryptedReasoning: 0 },
      files: ['sample.jsonl'],
      hasMore: false,
      nextCursor: null,
      readErrors: [],
    };
    render(<TranscriptView data={data} />);
    expect(screen.getAllByText('2 个内部调用失败')).toHaveLength(2);
    expect(screen.queryByText(/查询：/)).toBeNull();
  });

  it('does not turn error text without isError into a successful business result', () => {
    const data: SessionTranscriptData = {
      session: { id: 'session-1', agentGroupId: 'admin_agent' },
      items: [
        {
          kind: 'tool_call',
          timestamp: '2026-07-15T13:32:23Z',
          tool: {
            name: 'exec',
            callId: 'call-ambiguous',
            arguments: 'run()',
            output: 'Script completed\nOutput follows',
            outputValue: { child: { content: [{ text: 'tool call error: failed without a structured marker' }] } },
          },
        },
      ],
      skipped: { encryptedReasoning: 0 },
      files: ['sample.jsonl'],
      hasMore: false,
      nextCursor: null,
      readErrors: [],
    };
    render(<TranscriptView data={data} />);
    expect(screen.getByText('外层脚本正常结束。')).toBeInTheDocument();
    expect(screen.getByText('结果需要核查')).toBeInTheDocument();
    expect(screen.getByText(/不能判定业务成功/)).toBeInTheDocument();
    expect(screen.queryByText('没有识别到内部失败。')).toBeNull();
  });

  it('does not read a nested success phrase as the outer execution envelope', () => {
    const data: SessionTranscriptData = {
      session: { id: 'session-1', agentGroupId: 'admin_agent' },
      items: [
        {
          kind: 'tool_call',
          timestamp: '2026-07-15T13:32:23Z',
          tool: {
            name: 'exec',
            callId: 'call-nested-phrase',
            arguments: 'run()',
            output: '{"message":"the child printed Script completed before it failed"}',
            outputValue: {
              message: 'the child printed Script completed before it failed',
              error: 'Error: child failed',
            },
          },
        },
      ],
      skipped: { encryptedReasoning: 0 },
      files: ['sample.jsonl'],
      hasMore: false,
      nextCursor: null,
      readErrors: [],
    };
    render(<TranscriptView data={data} />);
    expect(screen.getByText('没有结构化退出状态，无法确认外层进程是否成功。')).toBeInTheDocument();
    expect(screen.queryByText('外层脚本正常结束。')).toBeNull();
  });

  it('names what failed on each call row instead of blaming the outer process for every failure', () => {
    const data: SessionTranscriptData = {
      session: { id: 'session-1', agentGroupId: 'admin_agent' },
      items: [
        {
          kind: 'tool_call',
          timestamp: '2026-09-15T13:47:10Z',
          tool: {
            name: 'run_script',
            callId: 'call-outer',
            arguments: '{}',
            output: 'Process exited with code 1\nboom',
            outputValue: { exit_code: 1, output: 'Error: boom' },
          },
        },
        {
          kind: 'tool_call',
          timestamp: '2026-09-15T13:47:11Z',
          tool: {
            name: 'exec',
            callId: 'call-nested',
            arguments: 'run()',
            output: 'Script completed',
            outputValue: {
              child: { isError: true, content: [{ type: 'text', text: 'tool call error: nested broke' }] },
            },
          },
        },
        {
          kind: 'tool_call',
          timestamp: '2026-09-15T13:47:12Z',
          tool: {
            name: 'write_feed_score',
            callId: 'call-text',
            arguments: '{}',
            output: 'Error: SQLITE_BUSY: database is locked',
          },
        },
      ],
      skipped: { encryptedReasoning: 0 },
      files: ['sample.jsonl'],
      hasMore: false,
      nextCursor: null,
      readErrors: [],
    };
    const { container } = render(<TranscriptView data={data} />);
    const row = (id: string) => container.querySelector(`[data-trace-call-id="${id}"]`)!.closest('li');

    expect(row('call-outer')).toHaveTextContent('失败');
    expect(row('call-outer')).toHaveTextContent('外层进程执行失败。');

    expect(row('call-nested')).toHaveTextContent('失败');
    expect(row('call-nested')).toHaveTextContent('1 个内部调用失败');
    expect(row('call-nested')).not.toHaveTextContent('外层进程执行失败');

    expect(row('call-text')).toHaveTextContent('状态未知');
    expect(row('call-text')).toHaveTextContent('缺少结构化失败标记');
    expect(row('call-text')).not.toHaveTextContent('外层进程执行失败');
    expect(screen.getAllByText('Error: SQLITE_BUSY: database is locked').length).toBeGreaterThan(0);
  });

  it('names folded records by turn context and prompt section in the footer', () => {
    const data: SessionTranscriptData = {
      session: { id: 'session-1', agentGroupId: 'admin_agent' },
      items: [
        {
          kind: 'other',
          timestamp: '2026-09-15T13:44:50Z',
          semantic: {
            type: 'turn_context',
            turnId: 'turn-1',
            cwd: null,
            workspaceRoots: [],
            currentDate: null,
            timezone: null,
            approvalPolicy: null,
            sandboxPolicy: null,
            permissionProfile: null,
            model: null,
            reasoningEffort: null,
            collaborationMode: null,
            realtimeActive: null,
            summaryMode: null,
            data: {},
          },
        },
        {
          kind: 'other',
          timestamp: '2026-09-15T13:44:51Z',
          semantic: {
            type: 'prompt_context',
            role: 'developer',
            sections: [
              {
                kind: 'permissions',
                title: '运行权限',
                titleMessage: { key: 'sessions.reader.prompt.permissions', params: {} },
                text: 'sandbox: workspace-write',
              },
            ],
          },
        },
        {
          kind: 'other',
          timestamp: '2026-09-15T13:44:52Z',
          semantic: {
            type: 'prompt_context',
            role: 'user',
            sections: [
              {
                kind: 'agent_instructions',
                title: 'Agent 指令',
                titleMessage: { key: 'sessions.reader.prompt.agentInstructions', params: {} },
                text: 'Follow AGENTS.md',
              },
            ],
          },
        },
        {
          kind: 'tool_call',
          timestamp: '2026-09-15T13:44:58Z',
          tool: {
            name: 'read_feed_items',
            callId: 'call-read',
            arguments: '{"limit":40}',
            output: 'Process exited with code 0\n38 items',
          },
        },
      ],
      skipped: { encryptedReasoning: 0 },
      files: ['sample.jsonl'],
      hasMore: false,
      nextCursor: null,
      readErrors: [],
    };
    render(<TranscriptView data={data} />);
    expect(screen.getByText('另有 3 条：回合上下文、运行权限、Agent 指令')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '展开其余 3 条' })).toBeInTheDocument();
  });

  it('keeps unmapped prompt content reachable when no input_text section was normalized', async () => {
    const data: SessionTranscriptData = {
      session: { id: 'session-1', agentGroupId: 'admin_agent' },
      items: [
        {
          kind: 'other',
          timestamp: '2026-07-15T13:32:23Z',
          raw: '{"payload":{"type":"message","role":"system","content":[{"type":"output_text","text":"kept-output"}]}}',
          semantic: { type: 'prompt_context', role: 'system', sections: [] },
        },
      ],
      skipped: { encryptedReasoning: 0 },
      files: ['sample.jsonl'],
      hasMore: false,
      nextCursor: null,
      readErrors: [],
    };
    render(<TranscriptView data={data} />);
    await userEvent.click(screen.getByRole('button', { name: '展开其余 1 条' }));
    expect(screen.getByText('消息角色：system')).toBeInTheDocument();
    expect(screen.getByText('kept-output')).toBeInTheDocument();
  });
});

it('translates the parsed collaboration mode in place while leaving arbitrary provider data unchanged', async () => {
  const { default: i18next } = await import('i18next');
  const { I18nextProvider } = await import('react-i18next');
  const { sessionsResources } = await import('../../../../src/shared/i18n/sessions-copy');
  const { sessionReadingResources } = await import('../../../../src/shared/i18n/session-reading');
  const { semanticCopyResources } = await import('../../../../src/shared/i18n/semantic-copy');
  const engine = i18next.createInstance();
  await engine.init({
    lng: 'zh-CN',
    fallbackLng: false,
    resources: Object.fromEntries(
      Object.entries(sessionsResources).map(([locale, value]) => [
        locale,
        {
          translation: {
            ...value.translation,
            ...sessionReadingResources[locale as keyof typeof sessionReadingResources].translation,
            ...semanticCopyResources[locale as keyof typeof semanticCopyResources].translation,
          },
        },
      ]),
    ),
  });
  const raw = {
    type: 'task_started',
    collaboration_mode_kind: 'default',
    extra: { mode: 'default', approval_policy: 'never' },
  };
  const data: SessionTranscriptData = {
    session: { id: 'synthetic', agentGroupId: 'synthetic-group' },
    items: [
      {
        kind: 'other',
        timestamp: null,
        semantic: {
          type: 'turn_started',
          turnId: 'synthetic-turn',
          startedAt: null,
          modelContextWindow: null,
          collaborationMode: 'default',
          data: raw,
        },
      },
    ],
    files: [],
    hasMore: false,
    nextCursor: null,
    readErrors: [],
    skipped: { encryptedReasoning: 0 },
  };
  const { container } = render(
    <I18nextProvider i18n={engine}>
      <TranscriptView data={data} />
    </I18nextProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: '展开其余 1 条' }));
  const mounted = container.querySelector('article');
  for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN'] as const) {
    await act(() => engine.changeLanguage(locale));
    expect(screen.getByText(sessionsResources[locale].translation.sessions.enum.default)).toBeInTheDocument();
    expect(container.querySelector('article')).toBe(mounted);
    expect(raw.extra).toEqual({ mode: 'default', approval_policy: 'never' });
  }
});

describe('TranscriptView in the check drawer', () => {
  const data: SessionTranscriptData = {
    session: null,
    items: [
      {
        kind: 'other',
        timestamp: '2026-09-15T13:44:50Z',
        semantic: { type: 'unknown', recordType: 'system.api_request', data: {} },
      },
      {
        kind: 'other',
        timestamp: '2026-09-15T13:44:51Z',
        semantic: {
          type: 'token_usage',
          lastUsage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 },
          totalUsage: null,
          modelContextWindow: null,
          rateLimits: null,
          data: {},
        },
      },
      { kind: 'agent_message', timestamp: '2026-09-15T13:44:52Z', text: 'synthetic note' },
      {
        kind: 'tool_call',
        timestamp: '2026-09-15T13:44:53Z',
        tool: {
          name: 'chronicle_graph_expand_neighbourhood',
          callId: 'call-unexplained',
          arguments: '{}',
          output: 'connection reset',
          status: 'failure',
        },
      },
    ],
    skipped: { encryptedReasoning: 3 },
    files: [],
    hasMore: false,
    nextCursor: null,
    readErrors: [],
  };

  it('names the record kinds in full and keeps the whole tool name', () => {
    const { container } = render(<TranscriptView data={data} showAll drawer />);
    for (const label of ['API 请求', 'Token 用量', 'Agent 消息', '调用工具'])
      expect(within(container).getAllByText(label).length, label).toBeGreaterThan(0);
    expect(screen.getAllByText('chronicle_graph_expand_neighbourhood')[0]).not.toHaveClass('truncate');
    expect(container.querySelector('[data-conversation-trace]')).not.toHaveClass('border');
    expect(container.querySelector('[data-trace-footer]')).toBeNull();
    expect(container).not.toHaveTextContent('加密');
  });

  it('keeps a failed call error inside its opened row, with no count when none can be made', async () => {
    const { container } = render(<TranscriptView data={data} showAll drawer />);
    const row = container.querySelector('[data-trace-call-id="call-unexplained"]')!;
    expect(row).toHaveTextContent('失败');
    expect(row.closest('li')).not.toHaveTextContent('0 个内部调用失败');
    await userEvent.click(row.querySelector('summary')!);
    expect(row.querySelector('[data-call-failure]')).toHaveTextContent('调用失败，返回的错误');
    expect(row.querySelector('[data-call-failure]')).toHaveTextContent('connection reset');
    const folded = row.querySelector('details') as HTMLDetailsElement;
    expect(folded.open).toBe(false);
    expect(folded).toHaveTextContent('执行器');
    expect(row.querySelector('[data-call-failure]')!.closest('details')).toBe(row);
    await userEvent.click(within(row as HTMLElement).getByText('查看参数和原始结果'));
    expect(folded.open).toBe(true);
    expect(folded).toHaveTextContent('参数');
  });

  it('shows a completed call as 完成 and its arguments and result at once, the cards behind the link', async () => {
    const done: SessionTranscriptData = {
      ...data,
      items: [
        {
          kind: 'tool_call',
          timestamp: '2026-09-15T13:44:53Z',
          tool: {
            name: 'lookup_synthetic',
            callId: 'call-ok',
            arguments: '{"q":1}',
            output: 'found it',
            status: 'success',
          },
        },
      ],
    };
    const { container } = render(<TranscriptView data={done} showAll drawer />);
    const row = container.querySelector('[data-trace-call-id="call-ok"]')!;
    expect(row.querySelector('summary')).toHaveTextContent('完成');
    expect(row.querySelector('summary')).not.toHaveTextContent('已返回');
    await userEvent.click(row.querySelector('summary')!);
    const folded = row.querySelector('details') as HTMLDetailsElement;
    expect(folded.open).toBe(false);
    expect(folded).not.toHaveTextContent('found it');
    expect(row).toHaveTextContent('参数');
    expect(row).toHaveTextContent('found it');
    expect(folded).toHaveTextContent('查看参数和原始结果');
  });
});

describe('TranscriptView failed call without a countable cause', () => {
  it('says the error is what the call returned instead of counting zero internal failures', () => {
    const data: SessionTranscriptData = {
      session: null,
      items: [
        {
          kind: 'tool_call',
          timestamp: '2026-09-15T13:44:53Z',
          tool: { name: 'lookup', callId: 'call-1', arguments: '{}', output: 'connection reset', status: 'failure' },
        },
      ],
      skipped: { encryptedReasoning: 0 },
      files: [],
      hasMore: false,
      nextCursor: null,
      readErrors: [],
    };
    const { container } = render(<TranscriptView data={data} />);
    expect(container).toHaveTextContent('调用失败，返回的错误');
    expect(container).not.toHaveTextContent('0 个内部调用失败');
  });
});

describe('TranscriptView drawer row of a failed call whose command exited zero', () => {
  it('keeps the failure marked in the result column', () => {
    const data: SessionTranscriptData = {
      session: null,
      items: [
        {
          kind: 'tool_call',
          timestamp: '2026-09-15T13:44:53Z',
          tool: {
            name: 'exec_command',
            callId: 'call-zero',
            arguments: '{"cmd":"true"}',
            output: '{"exit_code":0,"isError":true,"output":"boom"}',
            status: 'failure',
          },
        },
      ],
      skipped: { encryptedReasoning: 0 },
      files: [],
      hasMore: false,
      nextCursor: null,
      readErrors: [],
    };
    const { container } = render(<TranscriptView data={data} showAll drawer />);
    const summary = container.querySelector('[data-trace-call-id="call-zero"] summary')!;
    expect(summary).toHaveTextContent('失败');
    expect(summary.querySelector('.text-danger-text')).not.toBeNull();
  });
});

describe('TranscriptView model request records', () => {
  it('names request, frame, message and retry records in words with a short summary', () => {
    const at = '2026-10-01T08:00:00Z';
    const data: SessionTranscriptData = {
      session: { id: 'session-1', agentGroupId: 'admin_agent' },
      items: [
        {
          kind: 'other',
          timestamp: at,
          semantic: {
            type: 'model_request_shape',
            shapeHash: 'h1',
            systemText: 'Synthetic system prompt',
            systemBytes: 2048,
            toolNames: ['Read', 'Bash', 'Grep'],
            data: {},
          },
        },
        {
          kind: 'other',
          timestamp: at,
          semantic: {
            type: 'model_request_message',
            hash: 'm1',
            role: 'user',
            text: '\nFirst line of the message\nSecond line',
            data: {},
          },
        },
        {
          kind: 'other',
          timestamp: at,
          semantic: {
            type: 'model_request',
            requestId: 'r1',
            model: 'synthetic-model',
            shapeHash: 'h1',
            messageHashes: ['m1'],
            messageCount: 4,
            keep: 2,
            data: {},
          },
        },
        {
          kind: 'other',
          timestamp: at,
          semantic: {
            type: 'model_retry',
            status: 429,
            message: null,
            attempt: 1,
            maxRetries: 10,
            retryInMs: 600,
            data: {},
          },
        },
      ],
      skipped: { encryptedReasoning: 0 },
      files: [],
      hasMore: false,
      nextCursor: null,
      readErrors: [],
    };
    const { container } = render(<TranscriptView data={data} drawer showAll />);
    const text = container.textContent ?? '';
    for (const expected of [
      '请求骨架',
      '系统提示词 2.0 KB，工具 3 个',
      '请求消息',
      'user First line of the message',
      '模型请求',
      'synthetic-model，4 条消息',
      '模型重试',
      '模型接口限流（429），0.6 秒后第 1 次重试，最多 10 次',
    ])
      expect(text).toContain(expected);
    const labels = [...container.querySelectorAll('[data-row-label]')].map((node) => node.textContent);
    expect(labels).toEqual(['请求骨架', '请求消息', '模型请求', '模型重试']);
  });
});
