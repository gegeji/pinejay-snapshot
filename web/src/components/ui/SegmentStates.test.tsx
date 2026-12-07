import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Segment } from './Segment';

const options = [
  { value: 'day', label: '按天' },
  { value: 'week', label: '按周' },
  { value: 'month', label: '按月', disabled: true },
];

describe('Segment states', () => {
  it('draws the selected block on the inset-selected ground with an edge on an inset track', () => {
    const { container } = render(<Segment value="day" options={options} onChange={() => undefined} />);
    expect(container.firstChild).toHaveClass('bg-inset', 'shadow-[inset_0_0_0_1px_var(--inset-border)]', 'rounded-sm');
    expect(screen.getByRole('button', { name: '按天' })).toHaveClass(
      'bg-inset-selected',
      'font-semibold',
      'shadow-[inset_0_0_0_1px_var(--border-strong)]',
      'dark:shadow-none',
    );
    expect(screen.getByRole('button', { name: '按周' })).not.toHaveClass('bg-inset-selected');
  });

  it('does not emit a change for a disabled option', async () => {
    const onChange = vi.fn();
    render(<Segment value="day" options={options} onChange={onChange} />);
    await userEvent.setup().click(screen.getByRole('button', { name: '按月' }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '按月' })).toHaveClass('text-text-disabled');
  });

  it('has a compact size', () => {
    render(<Segment value="day" size="sm" options={options} onChange={() => undefined} />);
    expect(screen.getByRole('button', { name: '按周' })).toHaveClass('text-[12px]');
  });
});
