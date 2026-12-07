import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { StatusPill } from './StatusPill';

describe('StatusPill', () => {
  it('renders the count in tabular figures ahead of the label', () => {
    const { container } = render(
      <StatusPill tone="alert" count={10}>
        心跳过期
      </StatusPill>,
    );
    expect(screen.getByText('心跳过期')).toBeInTheDocument();
    const count = screen.getByText('10');
    expect(count).not.toHaveClass('font-mono');
    expect(count).toHaveClass('tabular-nums');
    expect(container.querySelector('[data-status-tone="alert"]')).toHaveClass(
      'bg-danger-soft',
      'text-danger-text',
      'rounded-full',
    );
  });

  it('warn tone tints the ground and keeps the text neutral', () => {
    render(
      <StatusPill tone="warn" count={3}>
        即将到期
      </StatusPill>,
    );
    expect(screen.getByText('即将到期')).toHaveClass('bg-warning-soft', 'text-text');
  });

  it('current tone is the light purple of the present state', () => {
    render(<StatusPill tone="current">进行中</StatusPill>);
    expect(screen.getByText('进行中')).toHaveClass('bg-accent-soft', 'text-accent-text');
  });

  it('idle tone greys out and omits the count when undefined', () => {
    render(<StatusPill tone="idle">空闲</StatusPill>);
    const el = screen.getByText('空闲');
    expect(el).toHaveClass('bg-tag', 'text-text-secondary');
    expect(el.querySelector('.tabular-nums')).toBeNull();
  });
});
