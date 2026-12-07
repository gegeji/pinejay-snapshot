import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { StatusDot } from './StatusDot';

describe('StatusDot', () => {
  it.each([
    ['positive', 'text-positive'],
    ['warning', 'text-warning'],
    ['danger', 'text-danger'],
    ['info', 'text-info'],
    ['idle', 'text-idle'],
  ] as const)('draws a %s dot and keeps the words neutral', (tone, dotClass) => {
    const { container } = render(<StatusDot tone={tone}>状态</StatusDot>);
    const root = container.firstElementChild as HTMLElement;
    expect(root).toHaveAttribute('data-status-dot', tone);
    expect(root).toHaveClass('text-text-secondary');
    const dot = root.querySelector('[aria-hidden]') as HTMLElement;
    expect(dot).toHaveClass(dotClass, 'rounded-full');
    expect(screen.getByText('状态')).not.toHaveClass(dotClass);
  });

  it('draws the idle state as a hollow ring and the rest solid', () => {
    const { container } = render(
      <>
        <StatusDot tone="idle">已停止</StatusDot>
        <StatusDot tone="positive">运行中</StatusDot>
      </>,
    );
    const dots = container.querySelectorAll('[data-dot]');
    expect(dots[0]).toHaveAttribute('data-dot', 'hollow');
    expect(dots[1]).toHaveAttribute('data-dot', 'solid');
  });

  it('passes data attributes through and renders no label element when empty', () => {
    const { container } = render(<StatusDot tone="danger" data-host-status="down" />);
    expect(container.firstElementChild).toHaveAttribute('data-host-status', 'down');
    expect(container.firstElementChild?.children).toHaveLength(1);
  });
});
