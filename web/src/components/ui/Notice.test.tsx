import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { InlineNotice } from './PageScaffold';
import { Button } from './Button';
import { EmptyState, ErrorState, Notice, Skeleton } from './Notice';
import { StatusGlyph } from './StatusGlyph';

describe('Notice', () => {
  it.each([
    ['info', 'bg-info-soft', 'info'],
    ['warn', 'bg-warning-soft', 'warn'],
    ['error', 'bg-danger-soft', 'error'],
    ['success', 'bg-positive-soft', 'success'],
  ] as const)('draws the %s tone as an icon on its soft ground with body-colour text', (tone, ground, glyph) => {
    const { container } = render(<Notice tone={tone}>已保存，重建容器后生效。</Notice>);
    const root = container.firstElementChild as HTMLElement;
    expect(root).toHaveClass(ground, 'rounded-md');
    expect(root.className).not.toMatch(/border/);
    expect(root.querySelector(`[data-glyph="${glyph}"]`)).not.toBeNull();
    expect(screen.getByText('已保存，重建容器后生效。')).toHaveClass('text-text');
  });

  it('is an alert only for errors', () => {
    render(
      <>
        <Notice tone="error">坏了</Notice>
        <Notice tone="info">提示</Notice>
      </>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('坏了');
    expect(screen.getByRole('status')).toHaveTextContent('提示');
  });

  it('becomes a banner with a title, a secondary sentence and one action', () => {
    const { container } = render(
      <Notice tone="warn" title="这个事项已暂停" action={<Button size="sm">解除暂停</Button>}>
        等待用户确认验收条件。
      </Notice>,
    );
    expect(container.firstElementChild).toHaveClass('px-[14px]', 'py-[12px]');
    expect(screen.getByText('这个事项已暂停')).toHaveClass('font-semibold');
    expect(screen.getByText('等待用户确认验收条件。')).toHaveClass('text-text-secondary');
    expect(screen.getByRole('button', { name: '解除暂停' })).toHaveClass('btn-sm');
  });

  it('keeps the plain neutral tone free of icons', () => {
    const { container } = render(<Notice tone="neutral">说明</Notice>);
    expect(container.querySelector('svg')).toBeNull();
    expect(container.firstElementChild).toHaveClass('bg-inset', 'shadow-[inset_0_0_0_1px_var(--inset-border)]');
  });

  it('is what InlineNotice renders, including the new tones', () => {
    const { container } = render(<InlineNotice tone="success">完成</InlineNotice>);
    expect(container.querySelector('[data-notice="success"]')).not.toBeNull();
  });
});

describe('EmptyState, ErrorState and Skeleton', () => {
  it('says why it is empty and offers a next step, with 40px of room', () => {
    const { container } = render(
      <EmptyState
        title="还没有待审批的方案"
        description="有新方案提交时会出现在这里。"
        action={<a href="/x">查看已处理</a>}
      />,
    );
    expect(container.firstElementChild).toHaveClass('py-[40px]', 'items-center');
    expect(screen.getByText('还没有待审批的方案')).toHaveClass('font-semibold');
    expect(screen.getByText('有新方案提交时会出现在这里。')).toHaveClass('text-text-muted');
    expect(screen.getByRole('link', { name: '查看已处理' })).toBeInTheDocument();
  });

  it('shows the error glyph, the reason and a retry', () => {
    const { container } = render(
      <ErrorState title="读取失败" description="连接被重置。" action={<Button size="sm">重试</Button>} />,
    );
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(container.querySelector('[data-glyph="error"]')).toHaveAttribute('width', '20');
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument();
  });

  it('draws skeleton pills of the given widths and names the region', () => {
    const { container } = render(<Skeleton label="加载中" groups={[[200, 120], [240]]} />);
    expect(screen.getByRole('status', { name: '加载中' })).toHaveAttribute('aria-busy', 'true');
    const lines = container.querySelectorAll('[data-skeleton-line]');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toHaveStyle({ width: '200px' });
    expect(lines[0]).toHaveClass(
      'h-[10px]',
      'rounded-pill',
      'bg-inset',
      'shadow-[inset_0_0_0_1px_var(--inset-border)]',
    );
  });
});

describe('StatusGlyph', () => {
  it('draws the solid disc for critical', () => {
    const { container } = render(<StatusGlyph level="critical" />);
    expect(container.querySelector('circle[r="10"]')).not.toBeNull();
  });
});
