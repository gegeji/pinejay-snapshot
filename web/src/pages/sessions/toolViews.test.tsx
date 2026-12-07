import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { sessionReadingResources } from '../../../../src/shared/i18n/session-reading';
import { sessionsResources } from '../../../../src/shared/i18n/sessions-copy';
import { sessionTurnsResources } from '../../../../src/shared/i18n/session-turns-copy';
import type { SessionTranscriptData, TranscriptItemView } from '../../hooks/useSessionDetail';
import { webI18n } from '../../i18n';
import { TranscriptView, toolCallStatus } from './TranscriptView';
import { parsePatchText, toolView, withoutProtocol } from './toolCallView';
import { Disclosure } from './traceGrid';

afterEach(async () => {
  await webI18n.changeLanguage('zh-CN');
});

const PROTOCOL_WORDS = [
  'input_text',
  'fulfilled',
  'rejected',
  'chunk_id',
  'wall_time_seconds',
  'Chunk ID',
  'Script completed',
];

function transcript(items: TranscriptItemView[]): SessionTranscriptData {
  return {
    session: { id: 'session-synthetic', agentGroupId: 'demo_agent' },
    items,
    skipped: { encryptedReasoning: 0 },
    files: ['synthetic.jsonl'],
    hasMore: false,
    nextCursor: null,
    readErrors: [],
  };
}

function call(
  callId: string,
  name: string,
  argumentsValue: unknown,
  outputValue: unknown,
  extra: Partial<NonNullable<TranscriptItemView['tool']>> = {},
): TranscriptItemView {
  return {
    kind: 'tool_call',
    timestamp: '2026-10-17T13:44:19Z',
    tool: {
      name,
      callId,
      arguments: typeof argumentsValue === 'string' ? argumentsValue : JSON.stringify(argumentsValue),
      argumentsValue,
      output: typeof outputValue === 'string' ? outputValue : JSON.stringify(outputValue),
      outputValue,
      ...extra,
    },
  };
}

function row(container: HTMLElement, callId: string): HTMLElement {
  return container.querySelector(`[data-trace-call-id="${callId}"]`) as HTMLElement;
}

function expectNoProtocol(element: HTMLElement) {
  for (const word of PROTOCOL_WORDS) expect(element.textContent, word).not.toContain(word);
}

const SCRIPT = `const results = await Promise.allSettled([
  tools.exec_command({ cmd: "git -C data status --short" }),
  tools.mcp__chronicle__statement_get({ id: 4821 }),
  tools.exec_command({ cmd: "ls data/places/demo" }),
]);
return results;`;

describe('trace tool renderers', () => {
  it('renders a Codex exec_command as the command, exit code and output without the unified-exec header', async () => {
    const { container } = render(
      <TranscriptView
        data={transcript([
          call(
            'cmd-text',
            'exec_command',
            { cmd: 'demo fragment show 2026-09-27-a --context 2', yield_time_ms: 1000 },
            'Chunk ID: 7f3a\nWall time: 1.2 seconds\nProcess exited with code 0\nOriginal token count: 40\nOutput:\n14  第一行\n15  第二行\n',
          ),
          call(
            'cmd-json',
            'exec_command',
            { cmd: 'false' },
            {
              chunk_id: 'b2',
              wall_time_seconds: 0.05,
              exit_code: 1,
              original_token_count: 0,
              output: 'demo: failed to open',
            },
          ),
        ])}
      />,
    );
    const text = row(container, 'cmd-text');
    const summary = text.querySelector('summary')!;
    expect(summary).toHaveTextContent('运行命令');
    expect(summary).toHaveTextContent('demo fragment show 2026-09-27-a --context 2');
    expect(summary).toHaveTextContent('退出 0');
    expect(summary).toHaveTextContent('1.2 秒');
    expect(within(summary).getByRole('img', { name: '成功' })).toBeInTheDocument();
    await userEvent.click(summary);
    expect(text.querySelector('pre')).toBeVisible();
    expect(text.querySelector('pre')!.textContent).toBe('14  第一行\n15  第二行');
    expectNoProtocol(text);
    expect(text).not.toHaveTextContent('Original token count');

    const json = row(container, 'cmd-json');
    expect(json.querySelector('summary')).toHaveTextContent('退出 1');
    expect(within(json.querySelector('summary')!).getByText('退出 1')).toHaveClass('text-danger-text');
    expect(json).toHaveTextContent('demo: failed to open');
    expectNoProtocol(json);
    expect(json).not.toHaveTextContent('original_token_count');
  });

  it('clamps long command output and expands it on request', async () => {
    const output = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\n');
    const { container } = render(
      <TranscriptView data={transcript([call('long', 'exec_command', { cmd: 'seq 20' }, { exit_code: 0, output })])} />,
    );
    const element = row(container, 'long');
    expect(element).toHaveTextContent('line 6');
    expect(element).not.toHaveTextContent('line 7');
    await userEvent.click(within(element).getByRole('button', { name: '显示全部 20 行' }));
    expect(element).toHaveTextContent('line 20');
    expect(within(element).getByRole('button', { name: '收起' })).toBeInTheDocument();
  });

  it('splits a code-mode Promise.allSettled script into one line per sub-call', () => {
    const { container } = render(
      <TranscriptView
        data={transcript([
          call('script', 'exec', SCRIPT, [
            { type: 'input_text', text: 'Script completed\nWall time 0.8 seconds\nOutput:\n' },
            {
              type: 'input_text',
              text: [
                {
                  status: 'fulfilled',
                  value: { chunk_id: 'c1', wall_time_seconds: 0.3, exit_code: 0, output: '' },
                },
                { status: 'fulfilled', value: { content: [{ type: 'text', text: '陈述 4821：地点为乙地' }] } },
                {
                  status: 'rejected',
                  reason: { message: 'ls: data/places/demo: No such file or directory' },
                },
              ],
            },
          ]),
        ])}
      />,
    );
    const element = row(container, 'script');
    const summary = element.querySelector('summary')!;
    expect(summary).toHaveTextContent('脚本');
    expect(summary).toHaveTextContent('并行 3 个子调用');
    expect(summary).toHaveTextContent('1 个失败');
    const subcalls = element.querySelectorAll('[data-script-subcall]');
    expect(subcalls).toHaveLength(3);
    expect(subcalls[0]).toHaveTextContent('运行命令');
    expect(subcalls[0]).toHaveTextContent('git -C data status --short');
    expect(subcalls[0]).toHaveTextContent('退出 0，无输出');
    expect(subcalls[1]).toHaveTextContent('读取');
    expect(subcalls[1]).toHaveTextContent('statement_get');
    expect(subcalls[1]).not.toHaveTextContent('mcp__');
    expect(subcalls[0]).toHaveTextContent('0.3 秒');
    expect(subcalls[1]).toHaveTextContent('4821');
    expect(subcalls[1]).toHaveTextContent('陈述 4821：地点为乙地');
    expect(subcalls[2]).toHaveTextContent('ls data/places/demo');
    expect(subcalls[2]).toHaveTextContent('失败');
    expect(subcalls[2]).toHaveTextContent('No such file or directory');
    expectNoProtocol(element);
    expect(within(summary).getByRole('img', { name: '失败' })).toBeInTheDocument();
    expect(within(summary).queryByRole('img', { name: '成功' })).toBeNull();
    expect(element.closest('li')).toHaveTextContent('1 个内部调用失败');
    expect(element).not.toHaveTextContent('外层脚本正常结束');
  });

  it('counts a script with a failed sub-call as failed for the turn summary', () => {
    const tool = {
      name: 'exec',
      callId: 's',
      arguments: 'await Promise.allSettled([tools.exec_command({ cmd: "false" })]);',
      output: 'Script completed',
      outputValue: [
        { type: 'input_text', text: 'Script completed\nOutput:\n' },
        { type: 'input_text', text: [{ status: 'rejected', reason: 'boom' }] },
      ],
    };
    expect(toolCallStatus(tool)).toBe('failure');
  });

  it('shows an apply_patch call as the file, line counts and a diff', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: notes/demo.md',
      '@@',
      ' 时间：下午',
      '-地点：甲地',
      '+地点：乙地',
      '+来源：片段 a',
      '*** End Patch',
    ].join('\n');
    const { container } = render(
      <TranscriptView
        data={transcript([
          call('patch', 'apply_patch', patch, {
            output: 'Success. Updated the following files:\nM notes/demo.md\n',
            metadata: { exit_code: 0, duration_seconds: 0.1 },
          }),
        ])}
      />,
    );
    const element = row(container, 'patch');
    const summary = element.querySelector('summary')!;
    expect(summary).toHaveTextContent('修改文件');
    expect(summary).toHaveTextContent('notes/demo.md');
    expect(summary).toHaveTextContent('+2');
    expect(summary).toHaveTextContent('−1');
    expect(summary).toHaveTextContent('已应用');
    expect(within(element).getByText(/地点：甲地/)).toHaveClass('text-danger-text');
    expect(within(element).getByText(/来源：片段 a/)).toHaveClass('text-text');
    expect(element).not.toHaveTextContent('Begin Patch');
    expect(element).not.toHaveTextContent('metadata');
  });

  it('names a Claude MCP tool and its server and shows the result text without content blocks', () => {
    const { container } = render(
      <TranscriptView
        data={transcript([
          call('mcp', 'mcp__chronicle__search', { query: '9 月 27 日 采访' }, [
            { type: 'text', text: '找到 3 条片段' },
          ]),
        ])}
      />,
    );
    const element = row(container, 'mcp');
    const summary = element.querySelector('summary')!;
    expect(summary).toHaveTextContent('调用 MCP');
    expect(summary).toHaveTextContent('search');
    expect(summary).toHaveTextContent('chronicle');
    expect(element).toHaveTextContent('找到 3 条片段');
    expect(element).toHaveTextContent('"query": "9 月 27 日 采访"');
    expect(element).not.toHaveTextContent('"type"');
  });

  it('renders a Claude Bash call through the command renderer', () => {
    const { container } = render(
      <TranscriptView
        data={transcript([
          call('bash', 'Bash', { command: 'git status --short', description: 'List changes' }, 'M demo.ts', {
            status: 'success',
          }),
        ])}
      />,
    );
    const element = row(container, 'bash');
    expect(element.querySelector('summary')).toHaveTextContent('运行命令git status --short');
    expect(element).toHaveTextContent('M demo.ts');
    expect(element).not.toHaveTextContent('description');
  });

  it('shows an unknown tool as indented JSON and keeps the raw toggle', async () => {
    const args = { statement: 4821, flag: 'place-corrected', tags: ['a', 'b'] };
    const { container } = render(
      <TranscriptView data={transcript([call('unknown', 'set_review_flag', args, { ok: true, flag_id: 'rf_1' })])} />,
    );
    const element = row(container, 'unknown');
    expect(element.querySelector('summary')).toHaveTextContent('未识别的工具，按原结构显示');
    const blocks = element.querySelectorAll('pre');
    expect(blocks[0].textContent).toBe(JSON.stringify(args, null, 2));
    expect(blocks[1].textContent).toBe(JSON.stringify({ ok: true, flag_id: 'rf_1' }, null, 2));
    expect(element.querySelector('.border-l')).toBeNull();
    expect(element).not.toHaveTextContent('flag id');
    await userEvent.click(within(element).getByRole('button', { name: '原始' }));
    expect(within(element).getByText('调用参数')).toBeInTheDocument();
    expect(element).toHaveTextContent('"flag_id": "rf_1"');
  });
});

describe('tool call model', () => {
  it('counts patch lines per file and reads moves', () => {
    const files = parsePatchText(
      '*** Begin Patch\n*** Add File: a.txt\n+one\n+two\n*** Update File: b.txt\n*** Move to: c.txt\n@@\n-x\n+y\n*** End Patch',
    );
    expect(files.map((file) => [file.path, file.op, file.added, file.removed, file.moveTo])).toEqual([
      ['a.txt', 'add', 2, 0, null],
      ['b.txt', 'update', 1, 1, 'c.txt'],
    ]);
  });

  it('removes transport wrappers from unknown tool values', () => {
    expect(
      withoutProtocol([
        { status: 'fulfilled', value: { chunk_id: 'x', wall_time_seconds: 1, output: 'ok' } },
        [{ type: 'input_text', text: '{"a":1}' }],
      ]),
    ).toEqual([{ output: 'ok' }, { a: 1 }]);
  });

  it('keeps exec with a structured command on the command renderer', () => {
    expect(
      toolView({
        name: 'exec',
        arguments: { cmd: 'pwd' },
        result: 'Process exited with code 0\n/tmp',
        status: 'success',
        durationMs: null,
      }).kind,
    ).toBe('command');
  });
});

const GLYPHS = /[≈×↑↓→←·]/;

function leaves(value: unknown, path: string, out: Array<[string, string]>): Array<[string, string]> {
  if (typeof value === 'string') out.push([path, value]);
  else if (value && typeof value === 'object')
    for (const [key, child] of Object.entries(value)) leaves(child, `${path}.${key}`, out);
  return out;
}

describe('Disclosure', () => {
  it('replaces the browser marker with a chevron that follows the open state', async () => {
    const { container } = render(
      <Disclosure summary="Provider fields">
        <p>body</p>
      </Disclosure>,
    );
    const summary = container.querySelector('summary')!;
    expect(summary.querySelector('svg.lucide-chevron-right')).not.toBeNull();
    await userEvent.click(summary);
    expect(container.querySelector('details')!.open).toBe(true);
    expect(summary.querySelector('svg.lucide-chevron-down')).not.toBeNull();
    expect(summary.querySelector('svg.lucide-chevron-right')).toBeNull();
  });
});

describe('session copy', () => {
  it('uses no arrow, multiplication, approximation or dot glyphs in any locale', () => {
    for (const resources of [sessionReadingResources, sessionsResources, sessionTurnsResources]) {
      for (const [locale, resource] of Object.entries(resources)) {
        for (const [path, text] of leaves(resource.translation, locale, [])) {
          expect(text, path).not.toMatch(GLYPHS);
        }
      }
    }
  });
});
