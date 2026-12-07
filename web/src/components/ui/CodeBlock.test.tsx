import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ChartFrame, CodeBlock } from './CodeBlock';
import { Segment } from './Segment';

afterEach(() => vi.restoreAllMocks());

describe('CodeBlock', () => {
  it('is an inset block with 8px corners, 13/20 monospace and no border', () => {
    render(<CodeBlock label="工具调用结果">{'{\n  "status": "stopped"\n}'}</CodeBlock>);
    const pre = screen.getByText(/"status": "stopped"/);
    expect(pre.tagName).toBe('PRE');
    expect(pre).toHaveClass(
      'bg-inset',
      'shadow-[inset_0_0_0_1px_var(--inset-border)]',
      'rounded-sm',
      'font-mono',
      'text-[13px]',
      'leading-[20px]',
      'text-text-secondary',
    );
    expect(pre.className).not.toMatch(/(^|\s)border/);
    expect(screen.getByText('工具调用结果')).toHaveClass('text-text-muted');
  });

  it('scrolls after 24 lines', () => {
    render(<CodeBlock>x</CodeBlock>);
    expect(screen.getByText('x')).toHaveClass('max-h-[480px]', 'overflow-auto');
  });

  it('swaps to the soft red ground for error output', () => {
    render(
      <CodeBlock tone="error" label="错误输出">
        Error: ECONNRESET
      </CodeBlock>,
    );
    expect(screen.getByText('Error: ECONNRESET')).toHaveClass('bg-danger-soft', 'text-danger-text');
  });

  it('copies the text and says so for a moment', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    render(
      <CodeBlock copyLabel="复制" copiedLabel="已复制">
        pnpm test:web
      </CodeBlock>,
    );
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    expect(writeText).toHaveBeenCalledWith('pnpm test:web');
    expect(screen.getByRole('button', { name: '已复制' })).toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});

describe('ChartFrame', () => {
  it('lays out title, summary, range switch, legend, plot and footnote', () => {
    const { container } = render(
      <ChartFrame
        title="每日词元用量"
        summary="最近 7 天合计 1,240k"
        range={
          <Segment
            size="sm"
            value="7"
            onChange={() => undefined}
            options={[
              { value: '7', label: '7 天' },
              { value: '30', label: '30 天' },
            ]}
          />
        }
        legend={[
          { label: '输入', color: 'var(--chart-1)' },
          { label: '输出', color: 'var(--chart-2)' },
        ]}
        legendLabel="图例"
        footnote="数据来自用量快照"
      >
        <svg data-testid="plot" />
      </ChartFrame>,
    );
    expect(container.firstElementChild).toHaveClass('bg-surface', 'border', 'p-[20px]');
    expect(screen.getByText('每日词元用量')).toHaveClass('font-semibold');
    expect(screen.getByText('最近 7 天合计 1,240k')).toHaveClass('tabular-nums', 'text-text-muted');
    expect(screen.getByRole('button', { name: '30 天' })).toBeInTheDocument();
    expect(screen.getByTestId('plot')).toBeInTheDocument();
    const swatches = container.querySelectorAll('ul span[aria-hidden]');
    expect(swatches).toHaveLength(2);
    expect((swatches[0] as HTMLElement).style.backgroundColor).toBe('var(--chart-1)');
    expect(swatches[0]).toHaveClass('size-[8px]');
    expect(screen.getByRole('list', { name: '图例' })).toBeInTheDocument();
    expect(screen.getByText('数据来自用量快照')).toBeInTheDocument();
  });

  it('draws no legend for a single series', () => {
    const { container } = render(
      <ChartFrame title="天气">
        <div />
      </ChartFrame>,
    );
    expect(container.querySelector('ul')).toBeNull();
  });
});
