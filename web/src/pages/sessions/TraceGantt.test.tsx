import { render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import type { TranscriptItemView } from '../../hooks/useSessionDetail';
import { buildAgentTrace } from './agentTrace';
import { TraceGantt, TraceSummaryText } from './TraceGantt';

const T0 = Date.parse('2026-11-05T12:00:00.000Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
let n = 0;
function tool(seconds: number, name: string, args: unknown, output: unknown = 'ok'): TranscriptItemView {
  n += 1;
  return {
    kind: 'tool_call',
    timestamp: at(seconds),
    tool: {
      name,
      callId: `g-${n}`,
      arguments: JSON.stringify(args),
      argumentsValue: args,
      output: typeof output === 'string' ? output : JSON.stringify(output),
      outputValue: output,
    },
  };
}
const turnStarted = {
  kind: 'other',
  timestamp: at(20),
  semantic: { type: 'turn_started', data: {} },
} as TranscriptItemView;
const items: TranscriptItemView[] = [
  turnStarted,
  tool(24, 'exec', { code: 'await Promise.all([tools.a(), tools.b()])' }, 'Script completed\nWall time 0.4 seconds'),
  tool(24.1, 'mcp__nanoclaw__chronicle_query', { op: 'query-fragment-batches', argv: ['8'] }),
  tool(24.1, 'mcp__nanoclaw__chronicle_query', { op: 'query-entity-summary-due', argv: ['3'] }),
  tool(
    30,
    'exec',
    { code: 'await tools.mcp__nanoclaw__chronicle_write({op:"set-entity-summary"})' },
    'Script completed\nWall time 0.2 seconds',
  ),
  tool(
    30.1,
    'mcp__nanoclaw__chronicle_write',
    { op: 'set-entity-summary', fields: { entity_id: 9001, summary: 'synthetic '.repeat(40) } },
    {
      content: [{ type: 'text', text: 'Error: chronicle write failed: SUMMARY_NOT_DUE (CHRONICLE_INVALID_INPUT)' }],
      isError: true,
    },
  ),
  { kind: 'agent_message', timestamp: at(34), text: 'synthetic reply' },
];
const trace = buildAgentTrace({ items, start: T0, trigger: 'schedule' });

describe('TraceGantt', () => {
  it('folds calls under their step, marks the failure while folded and lists the calls when opened', async () => {
    const { container } = render(<TraceGantt trace={trace} />);
    const steps = container.querySelectorAll<HTMLElement>('[data-trace-row="step"]');
    expect(steps).toHaveLength(2);
    expect(steps[0]).toHaveTextContent('query-fragment-batches等 2 次');
    expect(steps[0].querySelector('[data-trace-think]')).toHaveTextContent('4.0 秒');
    expect(steps[0].querySelector('[data-trace-tool]')).toHaveTextContent('不到 1 秒');
    expect(container.querySelector('[data-trace-row="call"]')).toBeNull();
    expect(steps[1].querySelector('[data-trace-tool]')).toHaveTextContent('失败');
    expect(steps[1].querySelector('[data-bar="failed"]')).not.toBeNull();
    expect(container.querySelector('[data-trace-row="gap-beforeSchedule"]')).toHaveTextContent(
      '到点后 20 秒才开始，这段没有记录',
    );
    expect(container.querySelector('[data-trace-row="final"]')).toHaveTextContent('写本轮总结');
    expect(container.querySelectorAll('[data-compressed-band]')).toHaveLength(1);

    await userEvent.click(steps[0]);
    const calls = container.querySelectorAll<HTMLElement>('[data-trace-row="call"]');
    for (const call of calls) {
      expect(call.querySelector('[data-trace-tool]')).toBeEmptyDOMElement();
      expect(call.querySelector('[data-bar="tool"]')).toBeNull();
    }
    expect([...calls].map((row) => row.textContent)).toEqual([
      expect.stringContaining('query-fragment-batches'),
      expect.stringContaining('query-entity-summary-due'),
    ]);
  });

  it('shows a duration only for timed waits and opens the input and output of either wait', async () => {
    const waits = [
      tool(21, 'write_stdin', { session_id: 31 }, 'Wall time: 0.4 seconds\nOutput:\nfirst result'),
      tool(22, 'write_stdin', { session_id: 32 }, 'second result'),
    ];
    const trace = buildAgentTrace({ items: [turnStarted, ...waits], start: T0, trigger: 'message' });
    const { container } = render(<TraceGantt trace={trace} />);
    const [timed, untimed] = container.querySelectorAll<HTMLElement>('[data-trace-row="step"]');
    expect(timed.querySelector('[data-trace-tool]')).toHaveTextContent('不到 1 秒');
    expect(timed.querySelector('[data-bar="tool"]')).not.toBeNull();
    expect(untimed.querySelector('[data-trace-tool]')).toBeEmptyDOMElement();
    expect(untimed.querySelector('[data-bar="tool"]')).toBeNull();
    await userEvent.click(timed);
    expect(container.querySelector('[data-trace-detail]')).toHaveTextContent('31');
    expect(container.querySelector('[data-trace-detail]')).toHaveTextContent('first result');
    await userEvent.click(untimed);
    expect(container.querySelector('[data-trace-detail]')).toHaveTextContent('32');
    expect(container.querySelector('[data-trace-detail]')).toHaveTextContent('second result');
  });

  it('opens a call into its tool, status, error and arguments, cut until asked', async () => {
    const { container } = render(<TraceGantt trace={trace} />);
    const failed = container.querySelectorAll<HTMLElement>('[data-trace-row="step"]')[1];
    await userEvent.click(failed);
    const detail = container.querySelector<HTMLElement>('[data-trace-detail]')!;
    expect(detail).toHaveTextContent('chronicle_write set-entity-summary');
    expect(detail).toHaveTextContent('失败');
    expect(detail).toHaveTextContent('Error: chronicle write failed: SUMMARY_NOT_DUE');
    expect(detail).toHaveTextContent('返回，脚本里执行 0.2 秒');
    expect(detail.querySelector('[data-after-failure]')).toHaveTextContent('模型没有再调用工具，接着写本轮总结');
    expect(detail).toHaveTextContent('tools.mcp__nanoclaw__chronicle_write');
    expect(detail).not.toHaveTextContent(
      'synthetic synthetic synthetic synthetic synthetic synthetic synthetic synthetic synthetic synthetic synthetic synthetic synthetic synthetic',
    );
    await userEvent.click(detail.querySelector('button')!);
    expect(detail).toHaveTextContent(
      'synthetic synthetic synthetic synthetic synthetic synthetic synthetic synthetic synthetic synthetic synthetic synthetic synthetic synthetic',
    );
  });

  it('sums the trace in one line, leaving out what is not known', () => {
    const { container } = render(<TraceSummaryText trace={trace} />);
    expect(container).toHaveTextContent('用时 34 秒，开始前 20 秒没有记录，2 步，调用工具 3 次，1 次失败');
    expect(container).not.toHaveTextContent('输入');
    expect(container).not.toHaveTextContent('费用');
    expect(container.querySelector('.text-danger-text')).toHaveTextContent('1 次失败');
  });

  it('writes an estimated cost with 约 and a billed one without', () => {
    const usage = { model: null, tokensIn: null, tokensOut: null, costUsd: 0.02 };
    const estimated = render(<TraceSummaryText trace={trace} usage={{ ...usage, costEstimated: true }} />);
    expect(estimated.container).toHaveTextContent('费用约 $0.02');
    const billed = render(<TraceSummaryText trace={trace} usage={{ ...usage, costEstimated: false }} />);
    expect(billed.container).toHaveTextContent('费用 $0.02');
    expect(billed.container).not.toHaveTextContent('约');
  });

  it('says how many calls have no recorded result', () => {
    const pending = tool(26, 'mcp__nanoclaw__chronicle_query', { op: 'query-sql' });
    pending.tool!.output = null;
    pending.tool!.outputValue = undefined;
    const unknownTrace = buildAgentTrace({
      items: [turnStarted, tool(24, 'mcp__nanoclaw__chronicle_query', { op: 'query-statements' }), pending],
      start: T0,
      trigger: 'schedule',
    });
    const { container } = render(<TraceSummaryText trace={unknownTrace} />);
    expect(container).toHaveTextContent('工具 2 次，1 次结果未知');
    expect(container).not.toHaveTextContent('调用工具 2 次');
  });
});
