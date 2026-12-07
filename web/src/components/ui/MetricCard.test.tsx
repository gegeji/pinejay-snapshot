import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MetricCard } from './PageScaffold';

describe('MetricCard (editorial metric row)', () => {
  it('renders the value as a 22px tabular number by default', () => {
    render(<MetricCard label="警告或错误" value={54} />);
    const value = screen.getByText('54');
    expect(value).not.toHaveClass('font-mono');
    expect(value).toHaveClass('text-[22px]');
    expect(value).toHaveClass('tabular-nums');
  });

  it('error tone colors the value without adding a decorative bar', () => {
    const { container } = render(<MetricCard label="失败" value={1} tone="error" />);
    expect(screen.getByText('1')).toHaveClass('text-danger-text');
    expect(container.querySelector('span[aria-hidden]')).not.toBeInTheDocument();
  });

  it('neutral tone keeps the conclusion in the primary text channel', () => {
    render(<MetricCard label="当前窗口" value={200} />);
    expect(screen.getByText('200')).toHaveClass('text-text');
  });

  it("valueSize='md' renders text values at the 17px section size, not the number size", () => {
    render(<MetricCard label="最近导入" value="06-14" valueSize="md" />);
    const value = screen.getByText('06-14');
    expect(value).toHaveClass('text-h2');
    expect(value).not.toHaveClass('font-mono');
  });

  it('detail uses the faint metadata channel', () => {
    render(<MetricCard label="严重" value={0} detail="需要优先处理" />);
    expect(screen.getByText('需要优先处理')).toHaveClass('text-text-muted');
  });
});
